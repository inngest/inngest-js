import { z } from "zod/v3";
import {
  defaultMaxRetries,
  ExecutionVersion,
  envKeys,
  forwardedHeaders,
  headerKeys,
  internalEvents,
  logPrefix,
  probe as probeEnum,
  queryKeys,
  syncKind,
} from "../helpers/consts.ts";
import { enumFromValue } from "../helpers/enum.ts";
import {
  checkModeConfiguration,
  type Env,
  getPlatformName,
  getProcessEnv,
  inngestHeaders,
  parseAsBoolean,
  protectEnv,
} from "../helpers/env.ts";
import { rethrowError, serializeError } from "../helpers/errors.ts";
import {
  createVersionSchema,
  type FnData,
  fetchAllFnData,
  parseFnData,
  undefinedToNull,
} from "../helpers/functions.ts";
import { warnOnce } from "../helpers/log.ts";
import { isDeferredFunction } from "../helpers/marker.ts";
import { fetchWithAuthFallback, signDataWithKey } from "../helpers/net.ts";
import { runAsPromise } from "../helpers/promises.ts";
import { ServerTiming } from "../helpers/ServerTiming.ts";
import { createStream } from "../helpers/stream.ts";
import {
  hashEventKey,
  hashSigningKey,
  removeSigningKeyPrefix,
  stringify,
  timingSafeEqual,
} from "../helpers/strings.ts";
import { isRecord, type MaybePromise } from "../helpers/types.ts";
import type { Logger } from "../middleware/logger.ts";
import {
  type APIStepPayload,
  AsyncResponseType,
  type AsyncResponseValue,
  type AuthenticatedIntrospection,
  DefaultMaxRuntime,
  type EventPayload,
  type FunctionConfig,
  functionConfigSchema,
  type InBandRegisterRequest,
  inBandSyncRequestBodySchema,
  type OutgoingOp,
  type RegisterOptions,
  type RegisterRequest,
  StepMode,
  StepOpCode,
  type UnauthenticatedIntrospection,
} from "../types.ts";
import { version } from "../version.ts";
import { getAsyncCtx } from "./execution/als.ts";
import { _internals } from "./execution/engine.ts";
import {
  type ExecutionResult,
  type ExecutionResultHandler,
  type ExecutionResultHandlers,
  type InngestExecutionOptions,
  PREFERRED_ASYNC_EXECUTION_VERSION,
} from "./execution/InngestExecution.ts";
import { type Inngest, internalLoggerSymbol, runSyncHooks } from "./Inngest.ts";
import {
  type CreateExecutionOptions,
  InngestFunction,
} from "./InngestFunction.ts";
import { buildWrapRequestChain, type Middleware } from "./middleware/index.ts";
import { sdkFeatureObservations } from "./sdkFeatureObservations.ts";

/**
 * An entry in the function registry, tracking which config ID maps to which
 * function and what kind of handler it is (main, failure, or defer).
 */
interface FnRegistryEntry {
  fn: InngestFunction.Any;
  handlerKind: "main" | "failure" | "defer";
}

// A response object for when an internal server error occurs. When that
// happens, we don't to leak any internal details to the client.
const internalServerErrorResponse = {
  body: stringify({ code: "internal_server_error" }),
  headers: { "Content-Type": "application/json" },
  status: 500,
  version: undefined,
} as const;

/**
 * A set of options that can be passed to a serve handler, intended to be used
 * by internal and custom serve handlers to provide a consistent interface.
 *
 * @public
 */
export interface ServeHandlerOptions extends RegisterOptions {
  /**
   * The `Inngest` instance used to declare all functions.
   */
  client: Inngest.Like;

  /**
   * An array of the functions to serve and register with Inngest.
   */
  functions: readonly InngestFunction.Like[];
}

/**
 * Parameters passed to the asyncRedirectUrl function.
 */
export interface AsyncRedirectUrlParams {
  /**
   * The unique identifier for this run.
   */
  runId: string;

  /**
   * The token used to authenticate the request to fetch run output.
   */
  token: string;
}

export interface SyncHandlerOptions extends RegisterOptions {
  /**
   * The `Inngest` instance used to declare all functions.
   */
  client: Inngest.Like;

  /**
   * The type of response you wish to return to an API endpoint when using steps
   * within it and we must transition to {@link StepMode.Async}.
   *
   * In most cases, this defaults to {@link AsyncResponseType.Redirect}.
   */
  asyncResponse?: AsyncResponseValue;

  /**
   * Custom URL to redirect to when switching from sync to async mode.
   *
   * Can be:
   * - A string path (e.g., "/api/inngest/poll") - resolved relative to request origin
   * - A function that receives `{ runId, token }` and returns a full URL
   *
   * When a string path is provided, `runId` and `token` query parameters are
   * automatically appended.
   *
   * @example
   * ```ts
   * // String path - resolved relative to request origin
   * asyncRedirectUrl: "/api/inngest/poll"
   *
   * // Function - full control over URL construction
   * asyncRedirectUrl: ({ runId, token }) =>
   *   `https://my-app.com/poll?run=${runId}&t=${token}`
   * ```
   */
  asyncRedirectUrl?:
    | string
    | ((params: AsyncRedirectUrlParams) => string | Promise<string>);

  /**
   * If defined, this sets the function ID that represents this endpoint.
   * Without this set, it defaults to using the detected method and path of the
   * request, for example: `GET /api/my-endpoint`.
   */
  functionId?: string;

  /**
   * Specifies the maximum number of retries for all steps.
   *
   * Can be a number from `0` to `20`. Defaults to `3`.
   */
  retries?:
    | 0
    | 1
    | 2
    | 3
    | 4
    | 5
    | 6
    | 7
    | 8
    | 9
    | 10
    | 11
    | 12
    | 13
    | 14
    | 15
    | 16
    | 17
    | 18
    | 19
    | 20;
}

export type SyncAdapterOptions = Omit<SyncHandlerOptions, "client">;

export interface InternalServeHandlerOptions extends ServeHandlerOptions {
  /**
   * Can be used to override the framework name given to a particular serve
   * handler.
   */
  frameworkName?: string;

  /**
   * Can be used to force the handler to always execute functions regardless of
   * the request method or other factors.
   *
   * This is primarily intended for use with Inngest in APIs, where requests may
   * not have the usual shape of an Inngest payload, but we want to pull data
   * and execute.
   */
  // forceExecution?: boolean;
}

interface InngestCommHandlerOptions<
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Input extends any[] = any[],
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Output = any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  StreamOutput = any,
> extends RegisterOptions {
  /**
   * The name of the framework this handler is designed for. Should be
   * lowercase, alphanumeric characters inclusive of `-` and `/`.
   *
   * This should never be defined by the user; a {@link ServeHandler} should
   * abstract this.
   */
  frameworkName: string;

  /**
   * The name of this serve handler, e.g. `"My App"`. It's recommended that this
   * value represents the overarching app/service that this set of functions is
   * being served from.
   *
   * This can also be an `Inngest` client, in which case the name given when
   * instantiating the client is used. This is useful if you're sending and
   * receiving events from the same service, as you can reuse a single
   * definition of Inngest.
   */
  client: Inngest.Like;

  /**
   * An array of the functions to serve and register with Inngest.
   */
  functions?: readonly InngestFunction.Like[];

  /**
   * The `handler` is the function that will be called with your framework's
   * request arguments and returns a set of functions that the SDK will use to
   * access various parts of the request, such as the body, headers, and query
   * string parameters.
   *
   * It also defines how to transform a response from the SDK into a response
   * that your framework can understand, ensuring headers, status codes, and
   * body are all set correctly.
   *
   * @example
   * ```ts
   * function handler (req: Request, res: Response) {
   *   return {
   *     method: () => req.method,
   *     body: () => req.json(),
   *     headers: (key) => req.headers.get(key),
   *     url: () => req.url,
   *     transformResponse: ({ body, headers, status }) => {
   *       return new Response(body, { status, headers });
   *     },
   *   };
   * };
   * ```
   *
   * See any existing handler for a full example.
   */
  handler: Handler<Input, Output, StreamOutput>;

  skipSignatureValidation?: boolean;

  /**
   * The default `maxRuntime` in milliseconds to use for checkpointing when the
   * user hasn't explicitly configured one at the function or client level.
   *
   * Defaults to {@link DefaultMaxRuntime.serve} (10 seconds).
   */
  defaultMaxRuntime?: DefaultMaxRuntime;

  /**
   * Options for when this comm handler executes a synchronous (API) function.
   */
  syncOptions?: SyncHandlerOptions;
}

/**
 * A schema for the response from Inngest when registering.
 */
const registerResSchema = z.object({
  status: z.number().default(200),
  skipped: z.boolean().optional().default(false),
  modified: z.boolean().optional().default(false),
  error: z.string().default("Successfully registered"),
});

/**
 * EXPERIMENTAL: `fns` plus the functions the client's middleware provides
 * through its static `functions` hook, such as the sandbox cleanup, unless
 * `fns` already has them. A client without middleware that provides any gets
 * `fns` back unchanged.
 *
 * @experimental
 */
export const withMiddlewareFunctions = (
  client: Inngest.Any,
  fns: readonly InngestFunction.Any[],
): InngestFunction.Any[] => {
  const ids = new Set(fns.map((fn) => fn.id(client.id)));
  const added = client.middleware.flatMap((mw) => {
    return mw.functions?.({ client }) ?? [];
  });

  return [
    ...fns,
    ...added.filter((fn) => {
      const id = fn.id(client.id);

      return !ids.has(id) && ids.add(id);
    }),
  ];
};

/**
 * `InngestCommHandler` is a class for handling incoming requests from Inngest (or
 * Inngest's tooling such as the dev server or CLI) and taking appropriate
 * action for any served functions.
 *
 * All handlers (Next.js, RedwoodJS, Remix, Deno Fresh, etc.) are created using
 * this class; the exposed `serve` function will - most commonly - create an
 * instance of `InngestCommHandler` and then return `instance.createHandler()`.
 *
 * See individual parameter details for more information, or see the
 * source code for an existing handler, e.g.
 * {@link https://github.com/inngest/inngest-js/blob/main/src/next.ts}
 *
 * @example
 * ```
 * // my-custom-handler.ts
 * import {
 *   InngestCommHandler,
 *   type ServeHandlerOptions,
 * } from "./components/InngestCommHandler";
 *
 * export const serve = (options: ServeHandlerOptions) => {
 *   const handler = new InngestCommHandler({
 *     frameworkName: "my-custom-handler",
 *     ...options,
 *     handler: (req: Request) => {
 *       return {
 *         body: () => req.json(),
 *         headers: (key) => req.headers.get(key),
 *         method: () => req.method,
 *         url: () => new URL(req.url, `https://${req.headers.get("host") || ""}`),
 *         transformResponse: ({ body, status, headers }) => {
 *           return new Response(body, { status, headers });
 *         },
 *       };
 *     },
 *   });
 *
 *   return handler.createHandler();
 * };
 * ```
 *
 * @public
 */
export class InngestCommHandler<
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Input extends any[] = any[],
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Output = any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  StreamOutput = any,
> {
  /**
   * The handler specified during instantiation of the class.
   */
  public readonly handler: Handler;

  /**
   * The URL of the Inngest function registration endpoint.
   */
  private readonly inngestRegisterUrl: URL;

  /**
   * The name of the framework this handler is designed for. Should be
   * lowercase, alphanumeric characters inclusive of `-` and `/`.
   */
  protected readonly frameworkName: string;

  /**
   * The origin used to access the Inngest serve endpoint, e.g.:
   *
   *     "https://myapp.com" or "https://myapp.com:1234"
   *
   * By default, the library will try to infer this using request details such
   * as the "Host" header and request path, but sometimes this isn't possible
   * (e.g. when running in a more controlled environments such as AWS Lambda or
   * when dealing with proxies/redirects).
   *
   * Provide the custom origin here to ensure that the path is reported
   * correctly when registering functions with Inngest.
   *
   * To also provide a custom path, use `servePath`.
   */
  private readonly _serveOrigin: string | undefined;

  /**
   * The path to the Inngest serve endpoint. e.g.:
   *
   *     "/some/long/path/to/inngest/endpoint"
   *
   * By default, the library will try to infer this using request details such
   * as the "Host" header and request path, but sometimes this isn't possible
   * (e.g. when running in a more controlled environments such as AWS Lambda or
   * when dealing with proxies/redirects).
   *
   * Provide the custom path (excluding the hostname) here to ensure that the
   * path is reported correctly when registering functions with Inngest.
   *
   * To also provide a custom hostname, use `serveOrigin`.
   */
  private readonly _servePath: string | undefined;

  protected readonly streaming: RegisterOptions["streaming"];

  /**
   * Whether unauthenticated `PUT` (sync) requests are accepted. Set via the
   * `enableUnauthedSync` serve option or `INNGEST_ENABLE_UNAUTHED_SYNC` env
   * var; serve option wins. Only applies in cloud mode.
   *
   * `undefined` here means "unset" — the env var is consulted at request
   * time so it picks up dynamic values in edge environments.
   */
  protected readonly enableUnauthedSync: boolean | undefined;

  /**
   * A private collection of just Inngest functions, as they have been passed
   * when instantiating the class.
   */
  private readonly rawFns: InngestFunction.Any[];

  private readonly client: Inngest.Any;

  /**
   * A private collection of functions that are being served. This map is used
   * to find and register functions when interacting with Inngest Cloud.
   */
  private readonly fns: Record<string, FnRegistryEntry> = {};

  private env: Env = getProcessEnv();

  private allowExpiredSignatures: boolean;

  private readonly _options: InngestCommHandlerOptions<
    Input,
    Output,
    StreamOutput
  >;

  private readonly skipSignatureValidation: boolean;

  private readonly defaultMaxRuntime: DefaultMaxRuntime;

  constructor(options: InngestCommHandlerOptions<Input, Output, StreamOutput>) {
    // Set input options directly so we can reference them later
    this._options = options;

    /**
     * v2 -> v3 migration error.
     * TODO: do we need to handle people going from v2->v4?
     *
     * If a serve handler is passed a client as the first argument, it'll be
     * spread in to these options. We should be able to detect this by picking
     * up a unique property on the object.
     */
    if (Object.hasOwn(options, "eventKey")) {
      throw new Error(
        `${logPrefix} You've passed an Inngest client as the first argument to your serve handler. This is no longer supported in v3; please pass the Inngest client as the \`client\` property of an options object instead. See https://www.inngest.com/docs/sdk/migration`,
      );
    }

    this.frameworkName = options.frameworkName;
    this.client = options.client as Inngest.Any;
    this.defaultMaxRuntime =
      options.defaultMaxRuntime ?? DefaultMaxRuntime.serve;

    this.handler = options.handler as Handler;

    /**
     * Provide a hidden option to allow expired signatures to be accepted during
     * testing.
     */
    this.allowExpiredSignatures = Boolean(
      // biome-ignore lint/complexity/noArguments: intentional
      arguments["0"]?.__testingAllowExpiredSignatures,
    );

    // Ensure we filter any undefined functions in case of missing imports.
    const servedFns = (options.functions?.filter(Boolean) ??
      []) as InngestFunction.Any[];
    this.rawFns = withMiddlewareFunctions(this.client, servedFns);

    if (servedFns.length !== (options.functions ?? []).length) {
      this.client[internalLoggerSymbol].warn(
        `Some functions passed to serve() are undefined and misconfigured.  Please check your imports.`,
      );
    }

    // Build the id -> entry registry. Each main fn contributes either a
    // single `main` entry or, when it has `onFailure`, a `main` + `failure`
    // pair; each `DeferredFunction` (created via `createDefer`) contributes
    // a single `defer` entry.
    const entries: Record<string, FnRegistryEntry> = {};
    for (const fn of this.rawFns) {
      const isDefer = isDeferredFunction(fn);
      const mainId = fn.id(this.client.id);
      const failureId = `${mainId}${InngestFunction.failureSuffix}`;

      const configs = fn["getConfig"]({
        baseUrl: new URL("https://example.com"),
        appPrefix: this.client.id,
      });

      for (const { id } of configs) {
        if (entries[id]) {
          throw new Error(
            `Duplicate function ID "${id}"; please change a function's name or provide an explicit ID to avoid conflicts.`,
          );
        }

        let handlerKind: FnRegistryEntry["handlerKind"];
        if (isDefer) {
          handlerKind = "defer";
        } else if (id === failureId) {
          handlerKind = "failure";
        } else {
          handlerKind = "main";
        }

        entries[id] = { fn, handlerKind };
      }
    }
    this.fns = entries;

    this.inngestRegisterUrl = new URL("/fn/register", this.client.apiBaseUrl);

    this._serveOrigin =
      options.serveOrigin || this.env[envKeys.InngestServeOrigin];
    this._servePath = options.servePath || this.env[envKeys.InngestServePath];

    this.skipSignatureValidation = options.skipSignatureValidation || false;

    const defaultStreamingOption: typeof this.streaming = false;
    this.streaming = z
      .boolean()
      .default(defaultStreamingOption)
      .catch((ctx) => {
        this.client[internalLoggerSymbol].warn(
          { input: ctx.input, default: defaultStreamingOption },
          "Unknown streaming option; using default",
        );

        return defaultStreamingOption;
      })
      .parse(
        options.streaming || parseAsBoolean(this.env[envKeys.InngestStreaming]),
      );

    this.enableUnauthedSync = options.enableUnauthedSync;

    // Early validation for environments where process.env is available (Node.js).
    // Edge environments will skip this and validate at request time instead.
    this.client.setEnvVars(this.env);
  }

  /**
   * The origin used to access the Inngest serve endpoint, e.g.:
   *
   *     "https://myapp.com"
   *
   * By default, the library will try to infer this using request details such
   * as the "Host" header and request path, but sometimes this isn't possible
   * (e.g. when running in a more controlled environments such as AWS Lambda or
   * when dealing with proxies/redirects).
   *
   * Provide the custom origin here to ensure that the path is reported
   * correctly when registering functions with Inngest.
   *
   * To also provide a custom path, use `servePath`.
   */
  protected get serveOrigin(): string | undefined {
    if (this._serveOrigin) {
      return this._serveOrigin;
    }

    const envOrigin = this.env[envKeys.InngestServeOrigin];
    if (envOrigin) {
      return envOrigin;
    }

    const envHost = this.env[envKeys.InngestServeHost];
    if (envHost) {
      warnOnce(
        this.client[internalLoggerSymbol],
        "serve-host-deprecated",
        "INNGEST_SERVE_HOST is deprecated; use INNGEST_SERVE_ORIGIN instead",
      );
      return envHost;
    }

    return undefined;
  }

  /**
   * The path to the Inngest serve endpoint. e.g.:
   *
   *     "/some/long/path/to/inngest/endpoint"
   *
   * By default, the library will try to infer this using request details such
   * as the "Host" header and request path, but sometimes this isn't possible
   * (e.g. when running in a more controlled environments such as AWS Lambda or
   * when dealing with proxies/redirects).
   *
   * Provide the custom path (excluding the hostname) here to ensure that the
   * path is reported correctly when registering functions with Inngest.
   *
   * To also provide a custom hostname, use `serveOrigin`.
   *
   * This is a getter to encourage checking the environment for the serve path
   * each time it's accessed, as it may change during execution.
   */
  protected get servePath(): string | undefined {
    return this._servePath || this.env[envKeys.InngestServePath];
  }

  private get hashedEventKey(): string | undefined {
    if (!this.client.eventKey) {
      return undefined;
    }
    return hashEventKey(this.client.eventKey);
  }

  // hashedSigningKey creates a sha256 checksum of the signing key with the
  // same signing key prefix.
  private get hashedSigningKey(): string | undefined {
    if (!this.client.signingKey) {
      return undefined;
    }
    return hashSigningKey(this.client.signingKey);
  }

  private get hashedSigningKeyFallback(): string | undefined {
    if (!this.client.signingKeyFallback) {
      return undefined;
    }
    return hashSigningKey(this.client.signingKeyFallback);
  }

  /**
   * Returns a `boolean` representing whether this handler will stream responses
   * or not. Takes into account the user's preference and the platform's
   * capabilities.
   */
  private async shouldStream(
    actions: HandlerResponseWithErrors,
  ): Promise<boolean> {
    const rawProbe = await actions.queryStringWithDefaults(
      "testing for probe",
      queryKeys.Probe,
    );
    if (rawProbe !== undefined) {
      return false;
    }

    const envStreaming = this.env[envKeys.InngestStreaming];
    if (envStreaming === "allow" || envStreaming === "force") {
      warnOnce(
        this.client[internalLoggerSymbol],
        "streaming-allow-force-deprecated",
        { value: envStreaming },
        `INNGEST_STREAMING="${envStreaming}" is deprecated; set INNGEST_STREAMING=true instead`,
      );
    }

    const streamingRequested =
      this.streaming === true ||
      parseAsBoolean(this.env[envKeys.InngestStreaming]) === true ||
      envStreaming === "allow" ||
      envStreaming === "force";

    // We must be able to stream responses to continue.
    if (!actions.transformStreamingResponse) {
      if (streamingRequested) {
        throw new Error(
          `${logPrefix} Streaming has been forced but the serve handler does not support streaming. Please either remove the streaming option or use a serve handler that supports streaming.`,
        );
      }
      return false;
    }

    return streamingRequested;
  }

  private async isInngestReq(
    actions: HandlerResponseWithErrors,
  ): Promise<boolean> {
    const reqMessage = `checking if this is an Inngest request`;

    const [runId, signature] = await Promise.all([
      actions.headers(reqMessage, headerKeys.InngestRunId),
      actions.headers(reqMessage, headerKeys.Signature),
    ]);

    // Note that the signature just has to be present; in Dev it'll be empty,
    // but still set to `""`.
    return Boolean(runId && typeof signature === "string");
  }

  /**
   * Start handling a request, setting up environments, modes, and returning
   * some helpers.
   */
  private async initRequest(...args: Input): Promise<{
    timer: ServerTiming;
    actions: HandlerResponseWithErrors;
    getHeaders: () => Promise<Record<string, string>>;
  }> {
    const timer = new ServerTiming(this.client[internalLoggerSymbol]);
    const actions = await this.getActions(timer, ...args);

    const [env, expectedServerKind] = await Promise.all([
      actions.env?.("starting to handle request"),
      actions.headers(
        "checking expected server kind",
        headerKeys.InngestServerKind,
      ),
    ]);

    // Always make sure to merge whatever env we've been given with
    // `process.env`; some platforms may not provide all the necessary
    // environment variables or may use two sources.
    // Update both handler's env and client's env to ensure consistency.
    this.env = protectEnv({ ...getProcessEnv(), ...env });
    this.client.setEnvVars(this.env);

    const headerPromises = forwardedHeaders.map(async (header) => {
      const value = await actions.headers(
        `fetching ${header} for forwarding`,
        header,
      );

      return { header, value };
    });

    const headersToForwardP = Promise.all(headerPromises).then(
      (fetchedHeaders) => {
        return fetchedHeaders.reduce<Record<string, string>>(
          (acc, { header, value }) => {
            if (value) {
              acc[header] = value;
            }

            return acc;
          },
          {},
        );
      },
    );

    const getHeaders = async (): Promise<Record<string, string>> => ({
      ...inngestHeaders({
        env: this.env,
        framework: this.frameworkName,
        client: this.client,
        expectedServerKind: expectedServerKind || undefined,
        extras: {
          "Server-Timing": timer.getHeader(),
        },
      }),
      ...(await headersToForwardP),
    });

    return {
      timer,
      actions,
      getHeaders,
    };
  }

  /**
   * `createSyncHandler` should be used to return a type-equivalent version of
   * the `handler` specified during instantiation.
   */
  public createSyncHandler<
    THandler extends (...args: Input) => Promise<Awaited<Output>>,
  >(): (handler: THandler) => THandler {
    // Return a function that can be used to wrap endpoints
    return (handler) => {
      return this.wrapHandler((async (...args) => {
        const reqInit = await this.initRequest(...args);

        const fn = new InngestFunction(
          this.client,
          {
            id: this._options.syncOptions?.functionId ?? "",
            retries: this._options.syncOptions?.retries ?? defaultMaxRetries,
          },
          () => handler(...args),
        );

        // Decide if this request looks like an Inngest request. If it does,
        // we'll just use the regular `serve()` handler for this request, as
        // it's async.
        if (await this.isInngestReq(reqInit.actions)) {
          // If we have a run ID, we can just use the normal serve path
          // return this.createHandler()(...args);
          return this.handleAsyncRequest({
            ...reqInit,
            forceExecution: true,
            args,
            fns: [fn],
          });
        }

        // Otherwise, we know this is a sync request, so we can proceed with
        // creating a sync request to Inngest.
        return this.handleSyncRequest({
          ...reqInit,
          args,
          asyncMode:
            this._options.syncOptions?.asyncResponse ??
            AsyncResponseType.Redirect,
          asyncRedirectUrl: this._options.syncOptions?.asyncRedirectUrl,
          fn,
        });
      }) as THandler);
    };
  }

  /**
   * `createHandler` should be used to return a type-equivalent version of the
   * `handler` specified during instantiation.
   *
   * @example
   * ```
   * // my-custom-handler.ts
   * import {
   *   InngestCommHandler,
   *   type ServeHandlerOptions,
   * } from "./components/InngestCommHandler";
   *
   * export const serve = (options: ServeHandlerOptions) => {
   *   const handler = new InngestCommHandler({
   *     frameworkName: "my-custom-handler",
   *     ...options,
   *     handler: (req: Request) => {
   *       return {
   *         body: () => req.json(),
   *         headers: (key) => req.headers.get(key),
   *         method: () => req.method,
   *         url: () => new URL(req.url, `https://${req.headers.get("host") || ""}`),
   *         transformResponse: ({ body, status, headers }) => {
   *           return new Response(body, { status, headers });
   *         },
   *       };
   *     },
   *   });
   *
   *   return handler.createHandler();
   * };
   * ```
   */
  public createHandler<
    THandler extends (...args: Input) => Promise<Awaited<Output>>,
  >(): THandler {
    return this.wrapHandler((async (...args) => {
      return this.handleAsyncRequest({
        ...(await this.initRequest(...args)),
        args,
      });
    }) as THandler);
  }

  /**
   * Given a set of actions that let us access the incoming request, create an
   * event that repesents a run starting from an HTTP request.
   */
  private async createHttpEvent(
    actions: HandlerResponseWithErrors,
    fn: InngestFunction.Any,
  ): Promise<APIStepPayload> {
    const reason = "creating sync event";

    const contentTypePromise = actions
      .headers(reason, headerKeys.ContentType)
      .then((v) => v ?? "");

    const ipPromise = actions
      .headers(reason, headerKeys.ForwardedFor)
      .then((v) => {
        if (v) return v;

        return actions.headers(reason, headerKeys.RealIp).then((v) => v ?? "");
      });

    const methodPromise = actions.method(reason);

    const urlPromise = actions.url(reason).then((v) => this.reqUrl(v));

    const domainPromise = urlPromise.then(
      (url) => `${url.protocol}//${url.host}`,
    );

    const pathPromise = urlPromise.then((url) => url.pathname);

    const queryParamsPromise = urlPromise.then((url) =>
      url.searchParams.toString(),
    );

    const bodyPromise = actions.body(reason).then((body) => {
      return typeof body === "string" ? body : stringify(body);
    });

    const [contentType, domain, ip, method, path, queryParams, body] =
      await Promise.all([
        contentTypePromise,
        domainPromise,
        ipPromise,
        methodPromise,
        pathPromise,
        queryParamsPromise,
        bodyPromise,
      ]);

    return {
      name: internalEvents.HttpRequest,
      data: {
        content_type: contentType,
        domain,
        ip,
        method,
        path,
        query_params: queryParams,
        body,
        fn: fn.id(),
      },
    };
  }

  private async handleSyncRequest({
    timer,
    actions,
    fn,
    asyncMode,
    asyncRedirectUrl,
    args,
  }: {
    timer: ServerTiming;
    actions: HandlerResponseWithErrors;
    fn: InngestFunction.Any;
    asyncMode: AsyncResponseValue;
    asyncRedirectUrl: SyncHandlerOptions["asyncRedirectUrl"];
    args: unknown[];
  }): Promise<Awaited<Output>> {
    // Do we have actions for handling sync requests? We must!
    if (!actions.experimentalTransformSyncResponse) {
      throw new Error(
        "This platform does not support synchronous Inngest function executions.",
      );
    }

    // Check we're not in a context already...
    const ctx = await getAsyncCtx();
    if (ctx) {
      throw new Error(
        "We already seem to be in the context of an Inngest execution, but didn't expect to be. Did you already wrap this handler?",
      );
    }

    // We create a new run ID here in the SDK.
    const { ulid } = await import("ulid"); // lazy loading for edge envs
    const runId = ulid();
    const event = await this.createHttpEvent(actions, fn);

    const acceptHeader = await actions.headers(
      "checking accept header",
      "Accept",
    );
    const acceptsSse = acceptHeader?.includes("text/event-stream") ?? false;

    const exeVersion = ExecutionVersion.V2;

    const exe = fn["createExecution"]({
      partialOptions: {
        client: this.client,
        data: {
          runId,
          event,
          attempt: 0,
          events: [event],
          maxAttempts: fn.opts.retries ?? defaultMaxRetries,
        },
        isDurableEndpoint: true,
        runId,
        headers: {},
        reqArgs: args,
        stepCompletionOrder: [],
        stepState: {},
        disableImmediateExecution: false,
        handlerKind: "main",
        acceptsSse,
        timer,
        createResponse: (data: unknown) =>
          actions.experimentalTransformSyncResponse!(
            "creating sync execution",
            data,
          ).then((res) => ({
            ...res,
            version: exeVersion,
          })),
        stepMode: StepMode.Sync,
      },
    });

    const result = await exe.start();

    const resultHandlers: ExecutionResultHandlers<unknown> = {
      "step-not-found": () => {
        throw new Error(
          "We should not get the result 'step-not-found' when checkpointing. This is a bug in the `inngest` SDK",
        );
      },
      "steps-found": () => {
        throw new Error(
          "We should not get the result 'steps-found' when checkpointing. This is a bug in the `inngest` SDK",
        );
      },
      "step-ran": () => {
        throw new Error(
          "We should not get the result 'step-ran' when checkpointing. This is a bug in the `inngest` SDK",
        );
      },
      "function-rejected": (result) => {
        return actions.transformResponse("creating sync error response", {
          status: result.retriable ? 500 : 400,
          headers: {
            "Content-Type": "application/json",
            [headerKeys.NoRetry]: result.retriable ? "false" : "true",
            ...(typeof result.retriable === "string"
              ? { [headerKeys.RetryAfter]: result.retriable }
              : {}),
          },
          version: exeVersion,
          body: stringify(undefinedToNull(result.error)),
        });
      },
      "function-resolved": ({ data }) => {
        // If the execution returned a Response (SSE streaming from the
        // engine, or a user-constructed Response in a durable endpoint),
        // pass it through directly — the headers and body are already set.
        if (data instanceof Response) {
          return data;
        }

        // Non-streaming path: plain return values from the function are
        // JSON-serialized and wrapped in a framework response.
        return actions.transformResponse("creating sync success response", {
          status: 200,
          headers: {
            "Content-Type": "application/json",
          },
          version: exeVersion,
          body: stringify(undefinedToNull(data)),
        });
      },
      "change-mode": async ({ token }) => {
        switch (asyncMode) {
          case AsyncResponseType.Redirect: {
            let redirectUrl: string;

            if (asyncRedirectUrl) {
              if (typeof asyncRedirectUrl === "function") {
                // Full control: user provides complete URL
                redirectUrl = await asyncRedirectUrl({ runId, token });
              } else {
                // String path: resolve relative to request origin
                // new URL("/api/poll", "https://example.com") → "https://example.com/api/poll"
                // new URL("https://other.com/poll", "https://example.com") → "https://other.com/poll"
                const baseUrl = await actions.url("getting request origin");
                const url = new URL(asyncRedirectUrl, baseUrl.origin);
                url.searchParams.set("runId", runId);
                url.searchParams.set("token", token);
                redirectUrl = url.toString();
              }
            } else {
              // Default: redirect to Inngest API
              redirectUrl = await this.client["inngestApi"]
                ["getTargetUrl"](`/v1/http/runs/${runId}/output?token=${token}`)
                .then((url) => url.toString());
            }

            return actions.transformResponse(
              "creating sync->async redirect response",
              {
                status: 302,
                headers: {
                  [headerKeys.Location]: redirectUrl,
                },
                version: exeVersion,
                body: "",
              },
            );
          }

          case AsyncResponseType.Token: {
            return actions.transformResponse(
              "creating sync->async token response",
              {
                status: 200,
                headers: {},
                version: exeVersion,
                body: stringify({ run_id: runId, token }),
              },
            );
          }

          default: {
            // TODO user-provided hook mate, incl. req args
            break;
          }
        }

        throw new Error("Not implemented: change-mode");
      },
    };

    const resultHandler = resultHandlers[
      result.type
    ] as ExecutionResultHandler<unknown>;
    if (!resultHandler) {
      throw new Error(
        `No handler for execution result type: ${result.type}. This is a bug in the \`inngest\` SDK`,
      );
    }

    return resultHandler(result) as Awaited<Output>;
  }

  private async handleAsyncRequest({
    timer,
    actions,
    args,
    getHeaders,
    forceExecution,
    fns,
  }: {
    timer: ServerTiming;
    actions: HandlerResponseWithErrors;
    args: Input;
    getHeaders: () => Promise<Record<string, string>>;
    forceExecution?: boolean;
    fns?: InngestFunction.Any[];
  }): Promise<Awaited<Output>> {
    if (forceExecution && !actions.experimentalTransformSyncResponse) {
      throw new Error(
        "This platform does not support async executions in Inngest for APIs.",
      );
    }

    const methodP = actions.method("starting to handle request");

    // Detect whether this looks like an inbound Inngest request (a run ID and a
    // signature header are both present). Self-hosted servers send step-execution
    // requests as `GET` with a JSON body; knowing this lets us read and verify
    // the body for those requests too (inngest/inngest-js#1543).
    const isInngestRequest = await this.isInngestReq(actions);

    const [signature, method, body] = await Promise.all([
      actions
        .headers("checking signature for request", headerKeys.Signature)
        .then((headerSignature) => {
          return headerSignature ?? undefined;
        }),
      methodP,
      methodP.then(async (method) => {
        if (method === "POST" || method === "PUT") {
          const body = await actions.body(
            `checking body for request signing as method is ${method}`,
          );
          if (!body) {
            // Empty body can happen with PUT requests
            return "";
          }
          // Some adapters return strings (req.text()), others return
          // pre-parsed objects (req.body). Handle both cases.
          if (typeof body === "string") {
            return JSON.parse(body);
          }
          return body;
        }

        // Self-hosted Inngest servers send signed step-execution requests as
        // `GET` with a JSON body (inngest/inngest-js#1543). Read and verify the
        // body for these requests so signature validation succeeds and the step
        // is executed, instead of always signing an empty body and failing the
        // check.
        if (method === "GET" && isInngestRequest) {
          const getBody = await actions.body(
            `checking body for request signing as method is ${method}`,
          );
          if (!getBody) {
            return "";
          }
          if (typeof getBody === "string") {
            return JSON.parse(getBody);
          }
          return getBody;
        }

        return "";
      }),
    ]);

    const signatureValidation = this.validateSignature(signature, body);

    // Create middleware instances once; shared by wrapRequest and execution hooks.
    // Starts with client-level middleware; function-level middleware is appended
    // for POST requests once the target function is known.
    const mwInstances = this.client.middleware.map(
      (Cls) => new Cls({ client: this.client }),
    );

    /**
     * Prepares an action response by merging returned data to provide
     * trailing information such as `Server-Timing` headers.
     *
     * It should always prioritize the headers returned by the action, as they
     * may contain important information such as `Content-Type`.
     */
    const prepareActionRes = async (
      res: ActionResponse,
    ): Promise<ActionResponse> => {
      const headers: Record<string, string> = {
        ...(await getHeaders()),
        ...res.headers,
        ...(res.version === null
          ? {}
          : {
              [headerKeys.RequestVersion]: (
                res.version ?? PREFERRED_ASYNC_EXECUTION_VERSION
              ).toString(),
            }),
      };

      let signature: string | undefined;

      try {
        signature = await signatureValidation.then(async (result) => {
          if (!result.success || !result.keyUsed) {
            return undefined;
          }

          return await this.getResponseSignature(result.keyUsed, res.body);
        });
      } catch (err) {
        // If we fail to sign, retun a 500 with the error.
        return {
          ...res,
          headers,
          body: stringify(serializeError(err)),
          status: 500,
        };
      }

      if (signature) {
        headers[headerKeys.Signature] = signature;
      }

      return {
        ...res,
        headers,
      };
    };

    // Build the inner handler that wraps handleAction + prepareActionRes.
    // We capture `version` via closure so it can be passed to transformResponse.
    let actionResponseVersion: ExecutionVersion | null | undefined;

    const handleAndPrepare = async (): Promise<ActionResponse> => {
      const rawRes = await timer.wrap("action", () =>
        this.handleAction({
          actions,
          timer,
          getHeaders,
          reqArgs: args,
          signatureValidation,
          body,
          method,
          isInngestRequest,
          forceExecution: Boolean(forceExecution),
          fns,
          mwInstances,
        }),
      );
      actionResponseVersion = rawRes.version;
      const prepared = await prepareActionRes(rawRes);

      // Unauthenticated responses must not leak SDK identification headers,
      // so we strip every `x-inngest-*` header except `x-inngest-sdk-handled`
      // (which the Inngest backend uses to know that the SDK produced the
      // response, useful for troubleshooting). `User-Agent` is also stripped
      // since it advertises the SDK and version. In dev mode, signature
      // validation short-circuits to success so this branch is a no-op.
      const validation = await signatureValidation;
      if (!validation.success) {
        const filteredHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(prepared.headers)) {
          const lower = k.toLowerCase();
          if (lower === "user-agent") {
            // User-Agent contains the SDK version
            continue;
          }
          if (
            lower.startsWith("x-inngest-") &&
            lower !== headerKeys.SdkHandled.toLowerCase()
          ) {
            continue;
          }
          filteredHeaders[k] = v;
        }

        return { ...prepared, headers: filteredHeaders };
      }

      return prepared;
    };

    // Only wrap POST requests with the wrapRequest middleware chain.
    // GET/PUT (introspection, registration) bypass the middleware.
    let chainResult: Promise<Middleware.Response>;
    if (method === "POST") {
      const url = await actions.url("building requestInfo for middleware");

      // Append function-level middleware so it is scoped to this function only.
      const fnId = await actions.queryStringWithDefaults(
        "building requestInfo for middleware",
        queryKeys.FnId,
      );
      const matchedFn = fnId ? this.fns[fnId] : undefined;
      const fnMw = matchedFn?.fn?.opts?.middleware ?? [];
      mwInstances.push(
        ...fnMw.map((Cls) => {
          return new Cls({ client: this.client });
        }),
      );

      const fn = matchedFn?.fn ?? null;

      const requestInfo: Middleware.Request = {
        headers: Object.freeze({ ...(await getHeaders()) }),
        method,
        url,
        body: () => Promise.resolve(body),
      };

      let runId = "";
      if (
        isRecord(body) &&
        isRecord(body.ctx) &&
        body.ctx.run_id &&
        typeof body.ctx.run_id === "string"
      ) {
        runId = body.ctx.run_id;
      }

      const innerHandler = async (): Promise<Middleware.Response> => {
        const prepared = await handleAndPrepare();
        return {
          status: prepared.status,
          headers: prepared.headers,
          body: prepared.body,
        };
      };

      const wrappedHandler = buildWrapRequestChain({
        fn,
        handler: innerHandler,
        middleware: mwInstances,
        requestArgs: args,
        requestInfo,
        runId,
      });

      // Start eagerly (matches prior behavior where handleAction starts before
      // the shouldStream check).
      chainResult = wrappedHandler();
    } else {
      chainResult = handleAndPrepare().then((prepared) => ({
        status: prepared.status,
        headers: prepared.headers,
        body: prepared.body,
      }));
    }

    // Attach error handling: if wrapRequest middleware throws, convert to 500.
    const safeChainResult = chainResult.catch(
      (err): Middleware.Response => ({
        status: 500,
        headers: { "Content-Type": "application/json" },
        body: stringify({
          type: "internal",
          ...serializeError(err as Error),
        }),
      }),
    );

    let shouldStream: boolean;
    try {
      shouldStream = await this.shouldStream(actions);
    } catch (err) {
      return actions.transformResponse("sending back response", {
        status: 500,
        headers: {
          ...(await getHeaders()),
          "Content-Type": "application/json",
        },
        body: stringify(serializeError(err)),
        version: undefined,
      });
    }

    if (shouldStream) {
      const method = await actions.method("starting streaming response");

      if (method === "POST") {
        const { stream, finalize } = await createStream({
          logger: this.client[internalLoggerSymbol],
        });

        /**
         * Errors are handled by `handleAction` here to ensure that an
         * appropriate response is always given.
         */
        void safeChainResult.then((res) => {
          return finalize(
            Promise.resolve({
              ...res,
              version: actionResponseVersion,
            }),
          );
        });

        return timer.wrap("res", async () => {
          return actions.transformStreamingResponse?.(
            "starting streaming response",
            {
              status: 201,
              headers: await getHeaders(),
              body: stream,
              version: null,
            },
          );
        });
      }
    }

    return timer.wrap("res", async () => {
      return safeChainResult.then((res) => {
        return actions.transformResponse("sending back response", {
          ...res,
          version: actionResponseVersion,
        });
      });
    });
  }

  private async getActions(
    timer: ServerTiming,
    ...args: Input
  ): Promise<HandlerResponseWithErrors> {
    /**
     * Used for testing, allow setting action overrides externally when
     * calling the handler. Always search the final argument.
     */
    const lastArg = args[args.length - 1] as unknown;
    const actionOverrides =
      typeof lastArg === "object" &&
      lastArg !== null &&
      "actionOverrides" in lastArg &&
      typeof lastArg["actionOverrides"] === "object" &&
      lastArg["actionOverrides"] !== null
        ? lastArg["actionOverrides"]
        : {};

    /**
     * We purposefully `await` the handler, as it could be either sync or
     * async.
     */
    const rawActions = {
      ...(await timer
        .wrap("handler", () => this.handler(...args))
        .catch(rethrowError("Serve handler failed to run"))),
      ...actionOverrides,
    };

    /**
     * Map over every `action` in `rawActions` and create a new `actions`
     * object where each function is safely promisified with each access
     * requiring a reason.
     *
     * This helps us provide high quality errors about what's going wrong for
     * each access without having to wrap every access in a try/catch.
     */
    const promisifiedActions: ActionHandlerResponseWithErrors = Object.entries(
      rawActions,
    ).reduce((acc, [key, value]) => {
      if (typeof value !== "function") {
        return acc;
      }

      return {
        ...acc,
        [key]: (reason: string, ...args: unknown[]) => {
          const errMessage = [
            `Failed calling \`${key}\` from serve handler`,
            reason,
          ]
            .filter(Boolean)
            .join(" when ");

          const fn = () => (value as (...args: unknown[]) => unknown)(...args);

          return runAsPromise(fn)
            .catch(rethrowError(errMessage))
            .catch((err) => {
              this.client[internalLoggerSymbol].error({ err }, errMessage);
              throw err;
            });
        },
      };
    }, {} as ActionHandlerResponseWithErrors);

    /**
     * Mapped promisified handlers from userland `serve()` function mixed in
     * with some helpers.
     */
    const actions: HandlerResponseWithErrors = {
      ...promisifiedActions,
      queryStringWithDefaults: async (
        reason: string,
        key: string,
      ): Promise<string | undefined> => {
        const url = await actions.url(reason);

        const ret =
          (await actions.queryString?.(reason, key, url)) ||
          url.searchParams.get(key) ||
          undefined;

        return ret;
      },
      ...actionOverrides,
    };

    return actions;
  }

  // biome-ignore lint/suspicious/noExplicitAny: any fn
  private wrapHandler<THandler extends (...args: any[]) => any>(
    handler: THandler,
  ): THandler {
    /**
     * Some platforms check (at runtime) the length of the function being used
     * to handle an endpoint. If this is a variadic function, it will fail that
     * check.
     *
     * Therefore, we expect the arguments accepted to be the same length as the
     * `handler` function passed internally.
     *
     * We also set a name to avoid a common useless name in tracing such as
     * `"anonymous"` or `"bound function"`.
     *
     * https://github.com/getsentry/sentry-javascript/issues/3284
     */
    Object.defineProperties(handler, {
      name: {
        value: "InngestHandler",
      },
      length: {
        value: this.handler.length,
      },
    });

    return handler;
  }

  /**
   * Given a set of functions to check if an action is available from the
   * instance's handler, enact any action that is found.
   *
   * This method can fetch varying payloads of data, but ultimately is the place
   * where _decisions_ are made regarding functionality.
   *
   * For example, if we find that we should be viewing the UI, this function
   * will decide whether the UI should be visible based on the payload it has
   * found (e.g. env vars, options, etc).
   */
  private async handleAction({
    actions,
    timer,
    getHeaders,
    reqArgs,
    signatureValidation,
    body: rawBody,
    method,
    isInngestRequest,
    forceExecution,
    fns,
    mwInstances,
  }: {
    actions: HandlerResponseWithErrors;
    timer: ServerTiming;
    getHeaders: () => Promise<Record<string, string>>;
    reqArgs: unknown[];
    signatureValidation: ReturnType<InngestCommHandler["validateSignature"]>;
    body: unknown;
    method: string;
    isInngestRequest: boolean;
    forceExecution: boolean;
    fns?: InngestFunction.Any[];
    mwInstances?: Middleware.BaseMiddleware[];
  }): Promise<ActionResponse> {
    if (!this.checkModeConfiguration()) {
      return internalServerErrorResponse;
    }

    // This is when the request body is completely missing. This commonly
    // happens when the HTTP framework doesn't have body parsing middleware,
    // or for PUT requests that don't require a body.
    const isMissingBody = !rawBody;
    let body = rawBody;

    try {
      let url = await actions.url("starting to handle request");

      // PUT (sync) is the only request method the SDK accepts without a valid
      // signature. Opting out via `enableUnauthedSync: false` (or the
      // `INNGEST_ENABLE_UNAUTHED_SYNC` env var) closes that gap by requiring a
      // signature on every request in cloud mode. Serve option wins over env;
      // both default to enabled.
      //
      // We'll eventually remove this, always authing all requests in cloud
      // mode.
      const enableUnauthedSync =
        this.enableUnauthedSync ??
        parseAsBoolean(this.env[envKeys.InngestEnableUnauthedSync]) ??
        true;

      if (this.client.mode === "cloud" && !enableUnauthedSync) {
        const sigCheck = await signatureValidation;
        if (!sigCheck.success) {
          this.client[internalLoggerSymbol].error(
            {
              err: sigCheck.err,
              method,
            },
            "Signature validation failed",
          );

          // Response shape matches existing in-band PUT signature failures
          // so opted-out callers can't be fingerprinted.
          return unauthorizedResponse;
        }
      }

      if (
        method === "POST" ||
        forceExecution ||
        (method === "GET" && isInngestRequest)
      ) {
        if (!forceExecution && isMissingBody) {
          this.client[internalLoggerSymbol].error(
            "Missing body when executing, possibly due to missing request body middleware",
          );

          return unauthorizedResponse;
        }

        const validationResult = await signatureValidation;
        if (!validationResult.success) {
          this.client[internalLoggerSymbol].error(
            {
              err: validationResult.err,
              method,
            },
            "Signature validation failed",
          );

          return unauthorizedResponse;
        }

        let fn: FnRegistryEntry | undefined;
        let fnId: string | undefined;

        if (forceExecution) {
          fn =
            fns?.length && fns[0]
              ? {
                  fn: fns[0],
                  handlerKind: "main" as const,
                }
              : Object.values(this.fns)[0];
          fnId = fn?.fn.id();

          // Grab "force step plan" flag from headers
          let die = false;
          const dieHeader = await actions.headers(
            "getting step plan force control for forced execution",
            headerKeys.InngestForceStepPlan,
          );
          if (dieHeader) {
            const parsed = parseAsBoolean(dieHeader);
            if (typeof parsed === "boolean") {
              die = parsed;
            } else {
              this.client[internalLoggerSymbol].warn(
                { header: headerKeys.InngestForceStepPlan, value: dieHeader },
                "Invalid boolean header value; defaulting to false",
              );
            }
          }

          body = {
            event: {},
            events: [],
            steps: {},
            version: PREFERRED_ASYNC_EXECUTION_VERSION,
            sdkDecided: true,
            ctx: {
              attempt: 0,
              disable_immediate_execution: die,
              use_api: true,
              // This execution path doesn't control max attempts; it's already
              // been reported and Inngest is now in control of when to stop, so
              // we remove this restriction.
              max_attempts: Infinity,
              run_id: await actions.headers(
                "getting run ID for forced execution",
                headerKeys.InngestRunId,
              ),
              // TODO We need this to be given to us or the API to return it
              stack: { stack: [], current: 0 },
            },
          } as Extract<
            FnData,
            { version: typeof PREFERRED_ASYNC_EXECUTION_VERSION }
          >;
        } else {
          const rawProbe = await actions.queryStringWithDefaults(
            "testing for probe",
            queryKeys.Probe,
          );
          if (rawProbe) {
            const probe = enumFromValue(probeEnum, rawProbe);
            if (!probe) {
              // If we're here, we've received a probe that we don't recognize.
              // Fail.
              return {
                status: 400,
                headers: {
                  "Content-Type": "application/json",
                },
                body: stringify(
                  serializeError(new Error(`Unknown probe "${rawProbe}"`)),
                ),
                version: undefined,
              };
            }

            // Provide actions for every probe available.
            const probeActions: Record<
              probeEnum,
              () => MaybePromise<ActionResponse>
            > = {
              [probeEnum.Trust]: () => ({
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                },
                body: "",
                version: undefined,
              }),
            };

            return probeActions[probe]();
          }

          fnId = await actions.queryStringWithDefaults(
            "processing run request",
            queryKeys.FnId,
          );
          if (!fnId) {
            throw new Error("No function ID found in async request");
          }

          fn = this.fns[fnId];
        }

        if (typeof fnId === "undefined") {
          throw new Error("No function ID found in request");
        } else if (!fn) {
          throw new Error(
            `Function "${fnId}" was not found in this app; is the app synced correctly?`,
          );
        }

        // Always try and grab the step ID; in regular async flows this will be
        // in the querystring, and in sync modes it'll be in the headers.
        const stepId =
          (await actions.queryStringWithDefaults(
            "processing run request",
            queryKeys.StepId,
          )) ||
          (await actions.headers(
            "processing run request",
            headerKeys.InngestStepId,
          )) ||
          null;

        // Try get the request version from headers for sync executions.
        let headerReqVersion: ExecutionVersion | undefined;

        try {
          const rawVersionHeader = await actions.headers(
            "processing run request",
            headerKeys.RequestVersion,
          );

          // We only obey the request version header if it's actually a number,
          // even though the underlying schema allows more values; that schema
          // is intended to _always_ find a valid version and made for request
          // bodies.
          //
          // Note that the header will be a `string` at this point.
          if (rawVersionHeader && Number.isFinite(Number(rawVersionHeader))) {
            const res = createVersionSchema(
              this.client[internalLoggerSymbol],
            ).parse(Number(rawVersionHeader));

            if (!res.sdkDecided) {
              headerReqVersion = res.version;
            }
          }
        } catch {
          // no-op
        }

        const resolvedHeaders = await getHeaders();
        const { version, result } = this.runStep({
          functionId: fnId,
          data: body,
          stepId,
          timer,
          reqArgs,
          headers: resolvedHeaders,
          fn,
          forceExecution,
          actions,
          headerReqVersion,
          requestInfo: {
            headers: Object.freeze({ ...resolvedHeaders }),
            method,
            url,
            body: () => Promise.resolve(body),
          },
          mwInstances,
        });
        const stepOutput = await result;

        /**
         * Functions can return `undefined`, but we'll always convert this to
         * `null`, as this is appropriately serializable by JSON.
         */
        const opDataUndefinedToNull = (op: OutgoingOp) => {
          op.data = undefinedToNull(op.data);
          return op;
        };

        const resultHandlers: ExecutionResultHandlers<ActionResponse> = {
          "function-rejected": (result) => {
            return {
              status: result.retriable ? 500 : 400,
              headers: {
                "Content-Type": "application/json",
                [headerKeys.NoRetry]: result.retriable ? "false" : "true",
                ...(typeof result.retriable === "string"
                  ? { [headerKeys.RetryAfter]: result.retriable }
                  : {}),
              },
              body: stringify(undefinedToNull(result.error)),
              version,
            };
          },
          "function-resolved": (result) => {
            if (forceExecution) {
              const runCompleteOp: OutgoingOp = {
                id: _internals.hashId("complete"),
                op: StepOpCode.RunComplete,
                data: undefinedToNull(result.data),
              };

              return {
                status: 206,
                headers: {
                  "Content-Type": "application/json",
                },
                body: stringify(runCompleteOp),
                version,
              };
            }

            return {
              status: 200,
              headers: {
                "Content-Type": "application/json",
              },
              body: stringify(undefinedToNull(result.data)),
              version,
            };
          },
          "step-not-found": (result) => {
            // we want to show the names and IDs of any steps that were found during the
            // run process
            const missingStepId = result.step.displayName || result.step.id;

            let error = `Could not find step "${missingStepId}" to run; timed out.`;

            if (result.foundSteps.length > 0) {
              const foundStepsSummary = result.foundSteps
                .map((step) => {
                  const name = step.displayName || step.id;
                  return `${name} (${step.id})`;
                })
                .join("\n");
              error = `${error} Found new steps: \n${foundStepsSummary}.`;
            }

            if (result.totalFoundSteps > result.foundSteps.length) {
              error = `${error} (showing ${result.foundSteps.length} of ${result.totalFoundSteps})`;
            }

            return {
              status: 500,
              headers: {
                "Content-Type": "application/json",
                [headerKeys.NoRetry]: "false",
              },
              body: stringify({
                error,
                requestedStep: result.step.id,
                foundSteps: result.foundSteps,
                totalFoundSteps: result.totalFoundSteps,
              }),
              version,
            };
          },
          "step-ran": (result) => {
            const step = opDataUndefinedToNull(result.step);

            return {
              status: 206,
              headers: {
                "Content-Type": "application/json",
                ...(typeof result.retriable !== "undefined"
                  ? {
                      [headerKeys.NoRetry]: result.retriable ? "false" : "true",
                      ...(typeof result.retriable === "string"
                        ? { [headerKeys.RetryAfter]: result.retriable }
                        : {}),
                    }
                  : {}),
              },
              body: stringify([step]),
              version,
            };
          },
          "steps-found": (result) => {
            const steps = result.steps.map(opDataUndefinedToNull);

            return {
              status: 206,
              headers: {
                "Content-Type": "application/json",
              },
              body: stringify(steps),
              version,
            };
          },
          "change-mode": (result) => {
            return {
              status: 500,
              headers: {
                "Content-Type": "application/json",
                [headerKeys.NoRetry]: "true",
              },
              body: stringify({
                error: `We wanted to change mode to "${result.to}", but this is not supported within the InngestCommHandler. This is a bug in the Inngest SDK.`,
              }),
              version,
            };
          },
        };

        const handler = resultHandlers[
          stepOutput.type
        ] as ExecutionResultHandler<ActionResponse>;

        try {
          return await handler(stepOutput);
        } catch (err) {
          this.client[internalLoggerSymbol].error(
            { err },
            "Error handling execution result",
          );
          throw err;
        }
      }

      // TODO: This feels hacky, so we should probably make it not hacky.
      const env = (await getHeaders())[headerKeys.Environment] ?? null;

      if (method === "GET") {
        // In cloud mode, introspection requires a valid signature. We don't
        // serve an unauthenticated introspection body to anonymous callers
        // because it leaks deployment fingerprint (mode, function count,
        // event/signing key presence).
        if (this.client.mode === "cloud") {
          const validationResult = await signatureValidation;
          if (!validationResult.success) {
            this.client[internalLoggerSymbol].error(
              {
                err: validationResult.err,
                method,
              },
              "Signature validation failed",
            );

            return unauthorizedResponse;
          }
        }

        return {
          status: 200,
          body: stringify(
            await this.introspectionBody({
              actions,
              env,
              signatureValidation,
              url,
            }),
          ),
          headers: {
            "Content-Type": "application/json",
          },
          version: undefined,
        };
      }

      if (method === "PUT") {
        const [deployId, inBandSyncRequested] = await Promise.all([
          actions
            .queryStringWithDefaults(
              "processing deployment request",
              queryKeys.DeployId,
            )
            .then((deployId) => {
              return deployId === "undefined" ? undefined : deployId;
            }),

          Promise.resolve(
            parseAsBoolean(this.env[envKeys.InngestAllowInBandSync]),
          )
            .then((allowInBandSync) => {
              if (allowInBandSync !== undefined && !allowInBandSync) {
                return syncKind.OutOfBand;
              }

              return actions.headers(
                "processing deployment request",
                headerKeys.InngestSyncKind,
              );
            })
            .then((kind) => {
              return kind === syncKind.InBand;
            }),
        ]);

        if (inBandSyncRequested) {
          if (isMissingBody) {
            this.client[internalLoggerSymbol].error(
              "Missing body when syncing, possibly due to missing request body middleware",
            );

            return {
              status: 500,
              headers: {
                "Content-Type": "application/json",
              },
              body: stringify(
                serializeError(
                  new Error(
                    "Missing request body when syncing, possibly due to missing request body middleware",
                  ),
                ),
              ),
              version: undefined,
            };
          }

          // Validation can be successful if we're in dev mode and did not
          // actually validate a key. In this case, also check that we did indeed
          // use a particular key to validate.
          const sigCheck = await signatureValidation;

          if (!sigCheck.success) {
            this.client[internalLoggerSymbol].error(
              {
                err: sigCheck.err,
                method,
              },
              "Signature validation failed",
            );

            return unauthorizedResponse;
          }

          const res = inBandSyncRequestBodySchema.safeParse(body);
          if (!res.success) {
            return {
              status: 400,
              body: stringify({
                code: "invalid_request",
                message: res.error.message,
              }),
              headers: {
                "Content-Type": "application/json",
              },
              version: undefined,
            };
          }

          // We can trust the URL here because it's coming from
          // signature-verified request.
          url = this.reqUrl(new URL(res.data.url));

          // This should be an in-band sync
          const respBody = await this.inBandRegisterBody({
            actions,
            deployId,
            env,
            signatureValidation,
            url,
          });

          await runSyncHooks(this.client);

          return {
            status: 200,
            body: stringify(respBody),
            headers: {
              "Content-Type": "application/json",
              [headerKeys.InngestSyncKind]: syncKind.InBand,
            },
            version: undefined,
          };
        }

        // If we're here, this is a legacy out-of-band sync
        const { status, message, modified } = await this.register(
          this.reqUrl(url),
          deployId,
          getHeaders,
        );

        if (status >= 200 && status < 300) {
          await runSyncHooks(this.client);
        }

        return {
          status,
          body: stringify({ message, modified }),
          headers: {
            "Content-Type": "application/json",
            [headerKeys.InngestSyncKind]: syncKind.OutOfBand,
          },
          version: undefined,
        };
      }
    } catch (err) {
      return {
        status: 500,
        body: stringify({
          type: "internal",
          ...serializeError(err as Error),
        }),
        headers: {
          "Content-Type": "application/json",
        },
        version: undefined,
      };
    }

    this.client[internalLoggerSymbol].error(
      { method },
      "Received unhandled HTTP method; expected POST, PUT, or GET",
    );

    return {
      status: 405,
      body: JSON.stringify({ message: "Method not allowed" }),
      headers: {
        "Content-Type": "application/json",
      },
      version: undefined,
    };
  }

  protected runStep({
    actions,
    functionId,
    stepId,
    data,
    timer,
    reqArgs,
    headers,
    fn,
    forceExecution,
    headerReqVersion,
    requestInfo,
    mwInstances,
  }: {
    actions: HandlerResponseWithErrors;
    functionId: string;
    stepId: string | null;
    data: unknown;
    timer: ServerTiming;
    reqArgs: unknown[];
    headers: Record<string, string>;
    fn: FnRegistryEntry;
    forceExecution: boolean;
    headerReqVersion?: ExecutionVersion;
    requestInfo?: InngestExecutionOptions["requestInfo"];
    mwInstances?: Middleware.BaseMiddleware[];
  }): { version: ExecutionVersion; result: Promise<ExecutionResult> } {
    const requestStartedAt = Date.now();

    if (!fn) {
      throw new Error(`Could not find function with ID "${functionId}"`);
    }

    // Try to get the request version from headers before falling back to
    // parsing it from the body.
    const immediateFnData = parseFnData(
      data,
      headerReqVersion,
      this.client[internalLoggerSymbol],
    );
    let version = ExecutionVersion.V2;

    // Handle opting out of optimized parallelism
    if (fn.fn["shouldOptimizeParallelism"]?.() === false) {
      version = ExecutionVersion.V1;
    }

    const result = runAsPromise(async () => {
      const anyFnData = await fetchAllFnData({
        data: immediateFnData,
        api: this.client["inngestApi"],
        logger: this.client[internalLoggerSymbol],
      });

      if (!anyFnData.ok) {
        throw new Error(anyFnData.error);
      }

      const createResponse =
        forceExecution && actions.experimentalTransformSyncResponse
          ? (data: unknown) =>
              actions.experimentalTransformSyncResponse!(
                "created sync->async response",
                data,
              ).then((res) => ({
                ...res,
                version,
              }))
          : undefined;

      const { defers, event, events, object, steps, ctx } = anyFnData.value;
      const requestId = await actions.headers(
        "getting request ID for execution",
        headerKeys.RequestId,
      );

      const rawGenerationId = await actions.headers(
        "getting generation ID for execution",
        headerKeys.GenerationId,
      );
      const parsedGenerationId = Number(rawGenerationId);
      const generationId =
        rawGenerationId && Number.isInteger(parsedGenerationId)
          ? parsedGenerationId
          : undefined;

      const jobId = await actions.headers(
        "getting job ID for execution",
        headerKeys.InngestJobId,
      );

      const stepState = Object.entries(steps ?? {}).reduce<
        InngestExecutionOptions["stepState"]
      >((acc, [id, result]) => {
        return {
          ...acc,
          [id]:
            result.type === "data"
              ? { id, data: result.data }
              : result.type === "input"
                ? { id, input: result.input }
                : { id, error: result.error },
        };
      }, {});

      const requestedRunStep =
        stepId === "step" ? undefined : stepId || undefined;

      const checkpointingConfig = fn.fn["shouldAsyncCheckpoint"](
        requestedRunStep,
        ctx?.fn_id,
        Boolean(ctx?.disable_immediate_execution),
        this.defaultMaxRuntime,
      );

      const executionOptions: CreateExecutionOptions = {
        partialOptions: {
          client: this.client,
          runId: ctx?.run_id || "",
          stepMode: checkpointingConfig
            ? StepMode.AsyncCheckpointing
            : StepMode.Async,
          checkpointingConfig,
          data: {
            event: event as EventPayload,
            events: events as [EventPayload, ...EventPayload[]],
            runId: ctx?.run_id || "",
            attempt: ctx?.attempt ?? 0,
            maxAttempts: ctx?.max_attempts,
            requestId: requestId ?? undefined,
            jobId: jobId ?? undefined,
          },
          internalFnId: ctx?.fn_id,

          // Rely on `forceExecution` to know if this is a Durable Endpoint in
          // async mode.
          isDurableEndpoint: forceExecution,

          queueItemId: ctx?.qi_id,
          requestId: requestId ?? undefined,
          generationId: generationId ?? undefined,
          requestStartedAt,
          stepState,
          priorDefers: defers,
          object: object ?? undefined,
          requestedRunStep,
          timer,
          handlerKind: fn.handlerKind,
          disableImmediateExecution: ctx?.disable_immediate_execution,
          executorCapabilities: ctx ? (ctx.capabilities ?? []) : undefined,
          stepCompletionOrder: ctx?.stack?.stack ?? [],
          reqArgs,
          headers,
          createResponse,
          requestInfo,
          middlewareInstances: mwInstances,
        },
      };

      return fn.fn["createExecution"](executionOptions).start();
    });

    return { version, result };
  }

  protected configs(url: URL): FunctionConfig[] {
    const configs = this.rawFns.reduce<FunctionConfig[]>(
      (acc, fn) => [
        ...acc,
        ...fn["getConfig"]({ baseUrl: url, appPrefix: this.client.id }),
      ],
      [],
    );

    for (const config of configs) {
      const check = functionConfigSchema.safeParse(config);
      if (!check.success) {
        const errors = check.error.errors.map((err) => err.message).join("; ");

        this.client[internalLoggerSymbol].warn(
          { functionId: config.id, errors },
          "Invalid function config",
        );
      }
    }

    return configs;
  }

  /**
   * Return an Inngest serve endpoint URL given a potential `path` and `host`.
   *
   * Will automatically use the `serveOrigin` and `servePath` if they have been
   * set when registering.
   */
  protected reqUrl(url: URL): URL {
    let ret = new URL(url);

    const servePath = this.servePath || this.env[envKeys.InngestServePath];

    if (servePath) {
      ret.pathname = servePath;
    }

    if (this.serveOrigin) {
      ret = new URL(ret.pathname + ret.search, this.serveOrigin);
    }

    return ret;
  }

  protected registerBody({
    url,
    deployId,
  }: {
    url: URL;

    /**
     * Non-optional to ensure we always consider if we have a deploy ID
     * available to us to use.
     */
    deployId: string | undefined | null;
  }): RegisterRequest {
    const body: RegisterRequest = {
      url: url.href,
      deployType: "ping",
      framework: this.frameworkName,
      appName: this.client.id,
      functions: this.configs(url),
      sdk: `js:v${version}`,
      v: "0.1",
      deployId: deployId || undefined,
      capabilities: {
        trust_probe: "v1",
        connect: "v1",
        object: "v1",
      },
      appVersion: this.client.appVersion,
      featureObservations: sdkFeatureObservations.getJson(this.client),
    };

    return body;
  }

  protected async inBandRegisterBody({
    actions,
    deployId,
    env,
    signatureValidation,
    url,
  }: {
    actions: HandlerResponseWithErrors;

    /**
     * Non-optional to ensure we always consider if we have a deploy ID
     * available to us to use.
     */
    deployId: string | undefined | null;

    env: string | null;
    signatureValidation: ReturnType<InngestCommHandler["validateSignature"]>;

    url: URL;
  }): Promise<InBandRegisterRequest> {
    const registerBody = this.registerBody({ deployId, url });
    const introspectionBody = await this.introspectionBody({
      actions,
      env,
      signatureValidation,
      url,
    });

    const body: InBandRegisterRequest = {
      app_id: this.client.id,
      appVersion: this.client.appVersion,
      capabilities: registerBody.capabilities,
      env,
      framework: registerBody.framework,
      functions: registerBody.functions,
      featureObservations: registerBody.featureObservations,
      inspection: introspectionBody,
      platform: getPlatformName({
        ...getProcessEnv(),
        ...this.env,
      }),
      sdk_author: "inngest",
      sdk_language: "",
      sdk_version: "",
      sdk: registerBody.sdk,
      url: registerBody.url,
    };

    if (
      "authentication_succeeded" in introspectionBody &&
      introspectionBody.authentication_succeeded
    ) {
      body.sdk_language = introspectionBody.sdk_language;
      body.sdk_version = introspectionBody.sdk_version;
    }

    return body;
  }

  protected async introspectionBody({
    actions,
    env,
    signatureValidation,
    url,
  }: {
    actions: HandlerResponseWithErrors;
    env: string | null;
    signatureValidation: ReturnType<InngestCommHandler["validateSignature"]>;
    url: URL;
  }): Promise<UnauthenticatedIntrospection | AuthenticatedIntrospection> {
    const functionCount = this.configs(this.reqUrl(url)).length;

    if (!this.client.mode) {
      throw new Error("No mode set; cannot introspect without mode");
    }

    let introspection:
      | UnauthenticatedIntrospection
      | AuthenticatedIntrospection = {
      extra: {
        native_crypto: globalThis.crypto?.subtle ? true : false,
      },
      has_event_key: this.client["eventKeySet"](),
      has_signing_key: Boolean(this.client.signingKey),
      function_count: functionCount,
      mode: this.client.mode,
      schema_version: "2024-05-24",
    } satisfies UnauthenticatedIntrospection;

    // Only allow authenticated introspection in Cloud mode, since Dev mode skips
    // signature validation
    if (this.client.mode === "cloud") {
      try {
        const validationResult = await signatureValidation;
        if (!validationResult.success) {
          throw new Error("Signature validation failed");
        }

        // For the signing keys, only send the first 12 characters of the hash.
        // It's technically safe to send the full hash since the request was
        // authenticated, but we'll play it safe and only send the first 12
        // characters. 12 characters is enough to uniquely identify the key
        // without revealing the full hash.
        let signingKeyHash: string | null = null;
        if (this.hashedSigningKey) {
          signingKeyHash = removeSigningKeyPrefix(this.hashedSigningKey).slice(
            0,
            12,
          );
        }
        let signingKeyFallbackHash: string | null = null;
        if (this.hashedSigningKeyFallback) {
          signingKeyFallbackHash = removeSigningKeyPrefix(
            this.hashedSigningKeyFallback,
          ).slice(0, 12);
        }

        introspection = {
          ...introspection,
          authentication_succeeded: true,
          api_origin: this.client.apiBaseUrl,
          app_id: this.client.id,
          capabilities: {
            trust_probe: "v1",
            connect: "v1",
            object: "v1",
          },
          env,
          event_api_origin: this.client.eventBaseUrl,
          event_key_hash: this.hashedEventKey ?? null,
          extra: {
            ...introspection.extra,
            is_streaming: await this.shouldStream(actions),
            native_crypto: globalThis.crypto?.subtle ? true : false,
          },
          framework: this.frameworkName,
          sdk_language: "js",
          sdk_version: version,
          serve_origin: this.serveOrigin ?? null,
          serve_path: this.servePath ?? null,
          signing_key_fallback_hash: signingKeyFallbackHash,
          signing_key_hash: signingKeyHash,
        } satisfies AuthenticatedIntrospection;
      } catch {
        // Swallow signature validation error since we'll just return the
        // unauthenticated introspection
        introspection = {
          ...introspection,
        } satisfies UnauthenticatedIntrospection;
      }
    }

    return introspection;
  }

  protected async register(
    url: URL,
    deployId: string | undefined | null,
    getHeaders: () => Promise<Record<string, string>>,
  ): Promise<{ status: number; message: string; modified: boolean }> {
    const body = this.registerBody({ url, deployId });

    let res: globalThis.Response;

    // Clone the URL object to avoid mutating the property between requests.
    const registerUrl = new URL(this.inngestRegisterUrl.href);

    if (deployId) {
      registerUrl.searchParams.set(queryKeys.DeployId, deployId);
    }

    try {
      res = await fetchWithAuthFallback({
        authToken: this.hashedSigningKey,
        authTokenFallback: this.hashedSigningKeyFallback,
        fetch: this.client.fetch,
        url: registerUrl.href,
        options: {
          method: "POST",
          body: stringify(body),
          headers: {
            ...(await getHeaders()),
            [headerKeys.InngestSyncKind]: syncKind.OutOfBand,
          },
          redirect: "follow",
        },
      });
    } catch (err: unknown) {
      this.client[internalLoggerSymbol].error({ err }, "Failed to register");

      return {
        status: 500,
        message: `Failed to register${
          err instanceof Error ? `; ${err.message}` : ""
        }`,
        modified: false,
      };
    }

    const raw = await res.text();

    let data: z.input<typeof registerResSchema> = {};

    try {
      data = JSON.parse(raw);
    } catch (err) {
      this.client[internalLoggerSymbol].warn(
        { err },
        "Couldn't unpack register response",
      );

      let message = "Failed to register";
      if (err instanceof Error) {
        message += `; ${err.message}`;
      }
      message += `; status code: ${res.status}`;

      return {
        status: 500,
        message,
        modified: false,
      };
    }

    let status: number;
    let error: string;
    let skipped: boolean;
    let modified: boolean;
    try {
      ({ status, error, skipped, modified } = registerResSchema.parse(data));
    } catch (err) {
      this.client[internalLoggerSymbol].warn(
        { err },
        "Invalid register response schema",
      );

      let message = "Failed to register";
      if (err instanceof Error) {
        message += `; ${err.message}`;
      }
      message += `; status code: ${res.status}`;

      return {
        status: 500,
        message,
        modified: false,
      };
    }

    // The dev server polls this endpoint to register functions every few
    // seconds, but we only want to log that we've registered functions if
    // the function definitions change.  Therefore, we compare the body sent
    // during registration with the body of the current functions and refuse
    // to register if the functions are the same.
    if (!skipped) {
      this.client[internalLoggerSymbol].debug("Registered inngest functions");
    }

    return { status, message: error, modified };
  }

  /**
   * Check that the current mode has the configuration it requires.
   * Returns `true` if valid, `false` if not.
   */
  checkModeConfiguration(): boolean {
    this.client.setEnvVars(this.env);

    return checkModeConfiguration({
      mode: this.client.mode,
      signingKey: this.client.signingKey,
      internalLogger: this.client[internalLoggerSymbol],
    });
  }

  /**
   * Validate the signature of a request and return the signing key used to
   * validate it.
   */

  protected async validateSignature(
    sig: string | undefined,
    body: unknown,
  ): Promise<
    { success: true; keyUsed: string } | { success: false; err: Error }
  > {
    try {
      // Skip signature validation if requested (used by connect)
      if (this.skipSignatureValidation) {
        return { success: true, keyUsed: "" };
      }

      // Never validate signatures outside of prod. Make sure to check the mode
      // exists here instead of using nullish coalescing to confirm that the check
      // has been completed.
      if (this.client.mode !== "cloud") {
        return { success: true, keyUsed: "" };
      }

      // If we're here, we're in production; lack of a signing key is an error.
      if (!this.client.signingKey) {
        throw new Error(
          `No signing key found in client options or ${envKeys.InngestSigningKey} env var. Find your keys at https://app.inngest.com/env/production/manage/signing-key`,
        );
      }

      // If we're here, we're in production; lack of a req signature is an error.
      if (!sig) {
        throw new Error(`No ${headerKeys.Signature} provided`);
      }

      // Validate the signature
      return {
        success: true,
        keyUsed: await new RequestSignature(sig).verifySignature({
          body,
          allowExpiredSignatures: this.allowExpiredSignatures,
          signingKey: this.client.signingKey,
          signingKeyFallback: this.client.signingKeyFallback,
          logger: this.client[internalLoggerSymbol],
        }),
      };
    } catch (err) {
      return { success: false, err: err as Error };
    }
  }

  protected async getResponseSignature(
    key: string,
    body: string,
  ): Promise<string> {
    const now = Math.round(Date.now() / 1000);
    const mac = await signDataWithKey(
      body,
      key,
      now.toString(),
      this.client[internalLoggerSymbol],
    );

    return `t=${now}&s=${mac}`;
  }
}

/**
 * @internal Exported for testing; not part of the public API.
 */
export class RequestSignature {
  public timestamp: string;
  public signature: string;

  constructor(sig: string) {
    const params = new URLSearchParams(sig);
    this.timestamp = params.get("t") || "";
    this.signature = params.get("s") || "";

    if (!this.timestamp || !this.signature) {
      throw new Error(`Invalid ${headerKeys.Signature} provided`);
    }
  }

  private hasExpired(allowExpiredSignatures?: boolean) {
    if (allowExpiredSignatures) {
      return false;
    }

    const ts = Number.parseInt(this.timestamp, 10);
    if (!Number.isFinite(ts)) {
      return true;
    }

    const delta = Date.now() - ts * 1000;
    // Clamp both ends: negative delta (future-skewed `t`) would otherwise give
    // captured requests an unbounded replay
    return Math.abs(delta) > 1000 * 60 * 5;
  }

  async #verifySignature({
    body,
    signingKey,
    allowExpiredSignatures,
    logger,
  }: {
    body: unknown;
    signingKey: string;
    allowExpiredSignatures: boolean;
    logger: Logger;
  }): Promise<void> {
    if (this.hasExpired(allowExpiredSignatures)) {
      throw new Error("Signature has expired");
    }

    const mac = await signDataWithKey(body, signingKey, this.timestamp, logger);
    if (!timingSafeEqual(mac, this.signature)) {
      throw new Error("Invalid signature");
    }
  }

  public async verifySignature({
    body,
    signingKey,
    signingKeyFallback,
    allowExpiredSignatures,
    logger,
  }: {
    body: unknown;
    signingKey: string;
    signingKeyFallback: string | undefined;
    allowExpiredSignatures: boolean;
    logger: Logger;
  }): Promise<string> {
    try {
      await this.#verifySignature({
        body,
        signingKey,
        allowExpiredSignatures,
        logger,
      });

      return signingKey;
    } catch (err) {
      if (!signingKeyFallback) {
        throw err;
      }

      await this.#verifySignature({
        body,
        signingKey: signingKeyFallback,
        allowExpiredSignatures,
        logger,
      });

      return signingKeyFallback;
    }
  }
}

/**
 * The broad definition of a handler passed when instantiating an
 * {@link InngestCommHandler} instance.
 */
export type Handler<
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Input extends any[] = any[],
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  Output = any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  StreamOutput = any,
> = (...args: Input) => HandlerResponse<Output, StreamOutput>;

// biome-ignore lint/suspicious/noExplicitAny: intentional
export type HandlerResponse<Output = any, StreamOutput = any> = {
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  body: () => MaybePromise<any>;
  env?: () => MaybePromise<Env | undefined>;
  headers: (key: string) => MaybePromise<string | null | undefined>;

  method: () => MaybePromise<string>;
  queryString?: (
    key: string,
    url: URL,
  ) => MaybePromise<string | null | undefined>;
  url: () => MaybePromise<URL>;

  /**
   * The `transformResponse` function receives the output of the Inngest SDK and
   * can decide how to package up that information to appropriately return the
   * information to Inngest.
   *
   * Mostly, this is taking the given parameters and returning a new `Response`.
   *
   * The function is passed an {@link ActionResponse}, an object containing a
   * `status` code, a `headers` object, and a stringified `body`. This ensures
   * you can appropriately handle the response, including use of any required
   * parameters such as `res` in Express-/Connect-like frameworks.
   */
  transformResponse: (res: ActionResponse<string>) => Output;

  /**
   * The `transformStreamingResponse` function, if defined, declares that this
   * handler supports streaming responses back to Inngest. This is useful for
   * functions that are expected to take a long time, as edge streaming can
   * often circumvent restrictive request timeouts and other limitations.
   *
   * If your handler does not support streaming, do not define this function.
   *
   * It receives the output of the Inngest SDK and can decide how to package
   * up that information to appropriately return the information in a stream
   * to Inngest.
   *
   * Mostly, this is taking the given parameters and returning a new `Response`.
   *
   * The function is passed an {@link ActionResponse}, an object containing a
   * `status` code, a `headers` object, and `body`, a `ReadableStream`. This
   * ensures you can appropriately handle the response, including use of any
   * required parameters such as `res` in Express-/Connect-like frameworks.
   */
  transformStreamingResponse?: (
    res: ActionResponse<ReadableStream>,
  ) => StreamOutput;

  /**
   * TODO Needed to give folks a chance to wrap arguments if they need to in
   * order to extract the request body so that it can be sent back to Inngest
   * during either sync or async calls.
   *
   * This is because usually they do not interact directly with e.g. the
   * `Response` object, but with sync mode they do, so we need to provide hooks
   * to let us access the body.
   */
  experimentalTransformSyncRequest?: (
    ...args: unknown[]
  ) => MaybePromise<unknown>;

  /**
   * TODO Needed to give folks a chance to transform the response from their own
   * code to an Inngestish response. This is only needed so that sync mode can
   * checkpoint the response if we've gone through the entire run with no
   * interruptions.
   *
   * Because of its location when being specified, we have scoped access to the
   * `reqArgs` (e.g. `req` and `res`), so we don't need to pass them here.
   */
  experimentalTransformSyncResponse?: (
    data: unknown,
  ) => MaybePromise<Omit<ActionResponse, "version">>;
};

/**
 * The response from the Inngest SDK before it is transformed in to a
 * framework-compatible response by an {@link InngestCommHandler} instance.
 */
export interface ActionResponse<
  TBody extends string | ReadableStream = string,
> {
  /**
   * The HTTP status code to return.
   */
  status: number;

  /**
   * The headers to return in the response.
   */
  headers: Record<string, string>;

  /**
   * A stringified body to return.
   */
  body: TBody;

  /**
   * The version of the execution engine that was used to run this action.
   *
   * If the action didn't use the execution engine (for example, a GET request
   * as a health check) or would have but errored before reaching it, this will
   * be `undefined`.
   *
   * If the version should be entirely omitted from the response (for example,
   * when sending preliminary headers when streaming), this will be `null`.
   */
  version: ExecutionVersion | null | undefined;
}

/**
 * A version of {@link HandlerResponse} where each function is safely
 * promisified and requires a reason for each access.
 *
 * This enables us to provide accurate errors for each access without having to
 * wrap every access in a try/catch.
 */
export type ActionHandlerResponseWithErrors = {
  [K in keyof HandlerResponse]: NonNullable<HandlerResponse[K]> extends (
    ...args: infer Args
  ) => infer R
    ? R extends MaybePromise<infer PR>
      ? (errMessage: string, ...args: Args) => Promise<PR>
      : (errMessage: string, ...args: Args) => Promise<R>
    : HandlerResponse[K];
};

/**
 * A version of {@link ActionHandlerResponseWithErrors} that includes helper
 * functions that provide sensible defaults on top of the direct access given
 * from the bare response.
 */
export interface HandlerResponseWithErrors
  extends ActionHandlerResponseWithErrors {
  /**
   * Fetch a query string value from the request. If no `querystring` action has
   * been provided by the `serve()` handler, this will fall back to using the
   * provided URL present in the request to parse the query string from instead.
   */
  queryStringWithDefaults: (
    reason: string,
    key: string,
  ) => Promise<string | undefined>;
}

const unauthorizedResponse = {
  status: 401,
  headers: {
    "Content-Type": "application/json",
  },
  body: stringify({ message: "Unauthorized" }),
  version: undefined,
} as const satisfies ActionResponse;
