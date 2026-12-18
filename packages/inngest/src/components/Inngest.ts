import { InngestApi } from "../api/api.ts";
import {
  defaultDevServerHost,
  defaultInngestApiBaseUrl,
  defaultInngestEventBaseUrl,
  dummyEventKey,
  envKeys,
  headerKeys,
} from "../helpers/consts.ts";
import { createEntropy } from "../helpers/crypto.ts";
import {
  type Env,
  getFetch,
  getProcessEnv,
  inngestHeaders,
  type Mode,
  normalizeUrl,
  parseAsBoolean,
  protectEnv,
} from "../helpers/env.ts";
import { type ErrCode, fixEventKeyMissingSteps } from "../helpers/errors.ts";
import type { Jsonify } from "../helpers/jsonify.ts";
import {
  formatLogMessage,
  type StructuredLogMessage,
  warnOnce,
} from "../helpers/log.ts";
import { retryWithBackoff } from "../helpers/promises.ts";
import {
  normalizeEventMeta,
  stampPropagatedSessionsOnEvent,
} from "../helpers/sessions.ts";
import { hashSigningKey, stringify } from "../helpers/strings.ts";
import type {
  AsArray,
  IsNever,
  SendEventPayload,
  SimplifyDeep,
  SingleOrArray,
} from "../helpers/types.ts";
import {
  ConsoleLogger,
  type Logger,
  ProxyLogger,
} from "../middleware/logger.ts";
import type { FeatureObservations } from "../proto/src/components/sdkFeatureObservations/protobuf/feature_observations.ts";
import {
  type ApplyAllMiddlewareCtxExtensions,
  type ApplyAllMiddlewareGroupExtensions,
  type ApplyAllMiddlewareStepExtensions,
  type ApplyAllMiddlewareTransforms,
  type BaseContext,
  type CancelledEventArgs,
  type ClientOptions,
  type EventPayload,
  type FailureEventArgs,
  type Handler,
  type InvokeTargetFunctionDefinition,
  type MetadataTarget,
  type SendEventOutput,
  type SendEventResponse,
  type SendSignalResponse,
  sendEventResponseSchema,
} from "../types.ts";
import { getAsyncCtx } from "./execution/als.ts";
import { metadataSpanProcessor } from "./execution/otel/metadataProcessor.ts";
import { InngestFunction } from "./InngestFunction.ts";
import type { InngestFunctionReference } from "./InngestFunctionReference.ts";
import type { GroupTools } from "./InngestGroupTools.ts";
import {
  type MetadataBuilder,
  UnscopedMetadataBuilder,
  warningMetadataKind,
} from "./InngestMetadata.ts";
import {
  type ClientScore,
  type ScoreExperimentOptions,
  type ScoreOptions,
  sendScore,
  sendScoreExperiment,
} from "./InngestScore.ts";
import type { createStepTools } from "./InngestStepTools.ts";
import { group, step } from "./InngestStepTools.ts";
import { buildWrapSendEventChain, Middleware } from "./middleware/index.ts";
import {
  getSubscriptionToken as realtimeGetSubscriptionToken,
  subscribe as realtimeSubscribe,
} from "./realtime/subscribe/index.ts";
import type { Realtime } from "./realtime/types";
import { createSandboxClient } from "./sandbox/client.ts";
import type { SandboxClient } from "./sandbox/types.ts";
import {
  collectFeatureObservations,
  type FeatureObservationState,
  featureObservationStateSymbol,
  featureObservationsSymbol,
  sdkFeatureObservations,
} from "./sdkFeatureObservations.ts";
import {
  type HandlerWithTriggers,
  isValidatable,
} from "./triggers/typeHelpers.ts";

type ChannelTopicNames<InputChannel extends Realtime.ChannelInput> = Extract<
  keyof Realtime.Channel.InferTopics<InputChannel>,
  string
>;

type ChannelTopicsInput<InputChannel extends Realtime.ChannelInput> = [
  ChannelTopicNames<InputChannel>,
] extends [never]
  ? string[]
  : string extends ChannelTopicNames<InputChannel>
    ? string[]
    : ChannelTopicNames<InputChannel>[];

/**
 * Capturing the global type of fetch so that we can reliably access it below.
 */
type FetchT = typeof fetch;

/**
 * A client used to interact with the Inngest API by sending or reacting to
 * events.
 *
 * ```ts
 * const inngest = new Inngest({ id: "my-app" });
 * ```
 *
 * @public
 */

/**
 * Symbol for accessing the SDK's internal logger. Not part of the public API.
 * @internal
 */
export const internalLoggerSymbol = Symbol.for("inngest.internalLogger");

/**
 * Symbol for accessing the IDs of functions re-created on this client. Not
 * part of the public API.
 * @internal
 */
export const replacedFnIdsSymbol = Symbol.for("inngest.replacedFnIds");

/**
 * Symbol for accessing the hooks that run after this client's app is synced
 * with Inngest. Not part of the public API.
 * @internal
 */
export const syncHooksSymbol = Symbol.for("inngest.syncHooks");

/**
 * How long a sync waits for one hook. A hook is best effort, so one that
 * stalls must not hold up the sync it follows.
 */
const syncHookTimeoutMs = 5_000;

/**
 * Runs the hooks a client registered for "the app was synced". A hook that
 * throws or outlasts `timeoutMs` is logged and never fails the sync. A client
 * from an SDK version without hooks has none.
 * @internal
 */
export const runSyncHooks = async (
  client: Inngest.Like,
  timeoutMs = syncHookTimeoutMs,
): Promise<void> => {
  const { [syncHooksSymbol]: hooks, [internalLoggerSymbol]: logger } =
    client as Partial<Pick<Inngest.Any, typeof syncHooksSymbol>> &
      Partial<Pick<Inngest.Any, typeof internalLoggerSymbol>>;

  for (const hook of hooks ?? []) {
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        hook(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`A sync hook took longer than ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } catch (err) {
      logger?.warn({ err }, "A sync hook failed");
    } finally {
      clearTimeout(timer);
    }
  }
};

/**
 * Symbol for accessing whether session propagation is enabled on this client.
 * @internal
 */
export const sessionPropagationSymbol = Symbol.for(
  "inngest.sessionPropagation",
);

const SESSION_PROPAGATION_DEFAULT_ENABLED = true;

export class Inngest<const TClientOpts extends ClientOptions = ClientOptions>
  implements Inngest.Like
{
  get [Symbol.toStringTag](): typeof Inngest.Tag {
    return Inngest.Tag;
  }

  /**
   * The ID of this instance, most commonly a reference to the application it
   * resides in.
   *
   * The ID of your client should remain the same for its lifetime; if you'd
   * like to change the name of your client as it appears in the Inngest UI,
   * change the `name` property instead.
   */
  public readonly id: string;

  /**
   * EXPERIMENTAL: This API is not yet stable and may change in the future
   * without a major version bump.
   *
   * Direct, non-durable access to sandbox REST APIs.
   *
   * Use `step.sandbox` inside an Inngest function to run the operation as a
   * durable step.
   */
  public readonly sandboxes: SandboxClient;

  /**
   * Stores the options so we can remember explicit settings the user has
   * provided.
   */
  private readonly options: TClientOpts;

  private readonly inngestApi: InngestApi;

  private readonly _userProvidedFetch?: FetchT;
  private _cachedFetch?: FetchT;

  private readonly _logger: Logger;

  /**
   * Whether this client should collect AI metadata from OpenTelemetry spans.
   *
   * @internal
   */
  readonly aiMetadataEnabled: boolean;

  /**
   * Logger for SDK internal messages. Falls back to the user's `logger` if
   * `internalLogger` is not provided in client options.
   *
   * @internal
   */
  readonly [internalLoggerSymbol]: Logger;

  /**
   * Latest feature observations collected by SDK setup paths.
   *
   * @internal
   */
  readonly [featureObservationStateSymbol]: FeatureObservationState;

  /**
   * Fully-qualified IDs of functions that replaced an earlier definition with
   * the same ID.
   *
   * @internal
   */
  readonly [replacedFnIdsSymbol] = new Set<string>();

  /**
   * Functions run after the app is synced with Inngest (a `PUT` to the serve
   * handler that succeeded). A hook that throws is logged and ignored.
   *
   * @internal
   */
  readonly [syncHooksSymbol] = new Set<() => void | Promise<void>>();

  private localFns: InngestFunction.Any[] = [];

  /**
   * IDs passed to `createFunction()`, so only re-created IDs scan `localFns`.
   */
  private createdFnIds = new Set<string>();

  /**
   * Middleware instances that provide simpler hooks.
   */
  readonly middleware: Middleware.Class[];

  private _env: Env = {};

  /**
   * The instance ID that `connect()` sends to the gateway.  It takes
   * precedence over `INNGEST_CONNECT_INSTANCE_ID` in checkpoint requests.
   */
  private _connectInstanceId: string | undefined;

  private _appVersion: string | undefined;

  /**
   * @internal
   * Flag set by metadataMiddleware to enable step.metadata()
   */
  protected experimentalMetadataEnabled = false;

  /**
   * @internal
   * Flag set by scoreMiddleware to enable step.score().
   */
  protected experimentalScoreEnabled = false;

  /**
   * A dummy Inngest function used in Durable Endpoints. This is necessary
   * because the vast majority of middleware hooks require the Inngest function.
   * But for Durable Endpoints, there is no Inngest function. So we need some
   * placeholder.
   */
  private dummyDurableEndpointFunction: InngestFunction.Any | null = null;
  private getDummyDurableEndpointFunction(): InngestFunction.Any {
    if (this.dummyDurableEndpointFunction) {
      return this.dummyDurableEndpointFunction;
    }
    this.dummyDurableEndpointFunction = new InngestFunction(
      this,
      { id: "__proxy__", triggers: [] },
      async () => {},
    );
    return this.dummyDurableEndpointFunction;
  }

  /**
   * Try to parse the `INNGEST_DEV` environment variable as a URL.
   * Returns the URL if valid, otherwise `undefined`.
   */
  get explicitDevUrl(): URL | undefined {
    const devEnvValue = this._env[envKeys.InngestDevMode];
    if (typeof devEnvValue !== "string" || !devEnvValue) {
      return undefined;
    }

    if (parseAsBoolean(devEnvValue) !== undefined) {
      return undefined;
    }

    try {
      return new URL(normalizeUrl(devEnvValue));
    } catch {
      return undefined;
    }
  }

  /**
   * Given a default cloud URL, return the appropriate URL based on the
   * current mode and environment variables.
   *
   * If `INNGEST_DEV` is set to a URL, that URL is used. Otherwise, we use
   * the default cloud URL in cloud mode or the default dev server host in
   * dev mode.
   */
  private resolveDefaultUrl(cloudUrl: string): string {
    const explicitDevUrl = this.explicitDevUrl;
    if (explicitDevUrl) {
      return explicitDevUrl.href;
    }

    return this.mode === "cloud" ? cloudUrl : defaultDevServerHost;
  }

  get apiBaseUrl(): string {
    return (
      this.options.baseUrl ||
      this._env[envKeys.InngestApiBaseUrl] ||
      this._env[envKeys.InngestBaseUrl] ||
      this.resolveDefaultUrl(defaultInngestApiBaseUrl)
    );
  }

  get eventBaseUrl(): string {
    return (
      this.options.baseUrl ||
      this._env[envKeys.InngestEventApiBaseUrl] ||
      this._env[envKeys.InngestBaseUrl] ||
      this.resolveDefaultUrl(defaultInngestEventBaseUrl)
    );
  }

  get eventKey(): string | undefined {
    return (
      this.options.eventKey || this._env[envKeys.InngestEventKey] || undefined
    );
  }

  private hasEventApiOriginOverride(): boolean {
    return Boolean(
      this.options.baseUrl ||
        this._env[envKeys.InngestEventApiBaseUrl] ||
        this._env[envKeys.InngestBaseUrl],
    );
  }

  [featureObservationsSymbol](): FeatureObservations {
    return collectFeatureObservations({
      state: this[featureObservationStateSymbol],
      mode: this.mode,
      eventKeyConfigured: this.eventKeySet(),
      eventApiOriginOverrideConfigured: this.hasEventApiOriginOverride(),
    });
  }

  // defer fetch resolution until first use, but cache for reference stability
  get fetch(): FetchT {
    if (!this._cachedFetch) {
      this._cachedFetch = this._userProvidedFetch
        ? getFetch(this[internalLoggerSymbol], this._userProvidedFetch)
        : getFetch(this[internalLoggerSymbol], globalThis.fetch);
    }
    return this._cachedFetch;
  }

  get signingKey(): string | undefined {
    return this.options.signingKey || this._env[envKeys.InngestSigningKey];
  }

  get signingKeyFallback(): string | undefined {
    return (
      this.options.signingKeyFallback ||
      this._env[envKeys.InngestSigningKeyFallback]
    );
  }

  get headers(): Record<string, string> {
    return inngestHeaders({
      inngestEnv: this.options.env,
      env: this._env,
    });
  }

  /**
   * The base logger for this client. Passed to user functions as `ctx.logger`.
   */
  get logger(): Logger {
    return this._logger;
  }

  get env(): string | null {
    return this.headers[headerKeys.Environment] ?? null;
  }

  get appVersion(): string | undefined {
    return this._appVersion;
  }

  /**
   * Access the metadata builder for updating run and step metadata.
   *
   * @example
   * ```ts
   * // Set metadata for the current run
   * await inngest.metadata.set({ status: "processing" });
   *
   * // Set metadata for a different run
   * await inngest.metadata.run(otherRunId).set({ key: "val" });
   *
   * ```
   */
  get metadata(): MetadataBuilder {
    if (!this.experimentalMetadataEnabled) {
      throw new Error(
        'inngest.metadata is experimental. Enable it by adding metadataMiddleware() from "inngest/experimental" to your client middleware.',
      );
    }
    return new UnscopedMetadataBuilder(this);
  }

  /**
   * Write scores. Call directly to write a live score for a run or step; use
   * `inngest.score.experiment(...)` to attach a score to a `group.experiment()`
   * variant.
   *
   * For standalone durable score writes, prefer `step.score()`.
   */
  get score(): ClientScore {
    return Object.assign((options: ScoreOptions) => sendScore(this, options), {
      experiment: (options: ScoreExperimentOptions) =>
        sendScoreExperiment(this, options),
    });
  }

  /**
   * A client used to interact with the Inngest API by sending or reacting to
   * events.
   *
   * ```ts
   * const inngest = new Inngest({ id: "my-app" });
   * ```
   */
  constructor(options: TClientOpts) {
    this.options = options;

    const { id, logger, middleware, appVersion } = this.options;

    if (!id) {
      throw new Error("An `id` must be passed to create an Inngest instance.");
    }

    this.id = id;
    this.aiMetadataEnabled = this.options.aiMetadata !== false;
    this[featureObservationStateSymbol] = sdkFeatureObservations.createState({
      aiMetadataEnabled: this.aiMetadataEnabled,
    });
    this._env = protectEnv({ ...getProcessEnv() });
    this._userProvidedFetch = options.fetch;

    this.inngestApi = new InngestApi({
      baseUrl: () => this.apiBaseUrl,
      signingKey: () => this.signingKey,
      signingKeyFallback: () => this.signingKeyFallback,
      environment: () => this.env,
      fetch: () => this.fetch,
      instanceId: () =>
        this._connectInstanceId ||
        this._env[envKeys.InngestConnectInstanceId] ||
        undefined,
    });

    this._logger = logger ?? new ConsoleLogger();
    this[internalLoggerSymbol] = this.options.internalLogger ?? this._logger;
    this.sandboxes = createSandboxClient({
      baseUrl: () => this.apiBaseUrl,
      apiKey: () => hashSigningKey(this.signingKey),
      isDev: () => this.mode === "dev",
      headers: () => this.headers,
      fetch: () => this.fetch,
    });

    // Warned here rather than per-function so internal SDK functions
    // inheriting this setting don't each warn.
    if (this.options.optimizeParallelism === false) {
      warnOnce(
        this[internalLoggerSymbol],
        `optimize-parallelism-deprecated:${this.id}`,
        '`optimizeParallelism: false` is deprecated; use `group.parallel({ mode: "race" }, ...)` for race semantics instead',
      );
    }

    this.middleware = [
      ...builtInMiddleware(this._logger),
      ...(middleware ?? []),
    ];

    for (const mw of this.middleware) {
      mw.onRegister?.({ client: this, fn: null });
    }

    // Attach the read-only AI metadata span processor to whatever global OTel
    // provider already exists. Idempotent across clients; only attaches once.
    if (this.aiMetadataEnabled) {
      sdkFeatureObservations.aiMetadata.replaceSetup(
        this,
        metadataSpanProcessor.attach(),
      );
    }

    this._appVersion = appVersion;
  }

  /**
   * Returns a `Promise` that resolves when the app is ready and all middleware
   * has been initialized.
   */
  public get ready(): Promise<void> {
    // Previously this was used to ensure that we could wait for middleware
    // to be instantiated, but we now no longer have a set-up function
    // that we await, so middleware is always ready to go.
    return Promise.resolve();
  }

  /**
   * Set the environment variables for this client. This is useful if you are
   * passed environment variables at runtime instead of as globals and need to
   * update the client with those values as requests come in.
   */
  public setEnvVars(
    env: Record<string, string | undefined> = getProcessEnv(),
  ): this {
    this._env = protectEnv({ ...this._env, ...env });

    return this;
  }

  /**
   * Whether session propagation is enabled for this client. Resolved with the
   * precedence explicit `sessionPropagation` option > `INNGEST_SESSION_PROPAGATION`
   * env var > {@link SESSION_PROPAGATION_DEFAULT_ENABLED}, mirroring how
   * {@link mode} resolves the `isDev` option ahead of the env var.
   *
   * Resolved lazily on every access (mirroring {@link mode}) so that env vars
   * populated after construction via {@link setEnvVars} — as happens in
   * edge/serverless runtimes like Cloudflare Workers — are honored.
   *
   * @internal
   */
  get [sessionPropagationSymbol](): boolean {
    // An explicit boolean option wins outright (like `isDev` in `mode`).
    if (typeof this.options.sessionPropagation === "boolean") {
      return this.options.sessionPropagation;
    }

    // Otherwise fall back to the env var, then the default.
    const sessionPropagationEnv = parseAsBoolean(
      this._env[envKeys.InngestSessionPropagation],
    );
    if (sessionPropagationEnv !== undefined) {
      return sessionPropagationEnv;
    }

    return SESSION_PROPAGATION_DEFAULT_ENABLED;
  }

  get mode(): Mode {
    if (typeof this.options.isDev === "boolean") {
      return this.options.isDev ? "dev" : "cloud";
    }

    const envIsDev = parseAsBoolean(this._env[envKeys.InngestDevMode]);
    if (typeof envIsDev === "boolean") {
      return envIsDev ? "dev" : "cloud";
    }

    if (this.explicitDevUrl) {
      return "dev";
    }

    return "cloud";
  }

  /**
   * Given a response from Inngest, relay the error to the caller.
   */
  private async getResponseError(
    response: globalThis.Response,
    rawBody: unknown,
    foundErr = "Unknown error",
  ): Promise<Error> {
    let errorMessage = foundErr;

    if (errorMessage === "Unknown error") {
      switch (response.status) {
        case 401:
          errorMessage = "Event key Not Found";
          break;
        case 400:
          errorMessage = "Cannot process event payload";
          break;
        case 403:
          errorMessage = "Forbidden";
          break;
        case 404:
          errorMessage = "Event key not found";
          break;
        case 406:
          errorMessage = `${JSON.stringify(await rawBody)}`;
          break;
        case 409:
        case 412:
          errorMessage = "Event transformation failed";
          break;
        case 413:
          errorMessage = "Event payload too large";
          break;
        case 500:
          errorMessage = "Internal server error";
          break;
        default:
          try {
            errorMessage = await response.text();
          } catch (_err) {
            errorMessage = `${JSON.stringify(await rawBody)}`;
          }
          break;
      }
    }

    return new Error(`Inngest API Error: ${response.status} ${errorMessage}`);
  }

  private eventKeySet(): boolean {
    return this.eventKey !== undefined;
  }

  /**
   * EXPERIMENTAL: This API is not yet stable and may change in the future
   * without a major version bump.
   *
   * Send a Signal to Inngest.
   */
  public async sendSignal({
    signal,
    data,
    env,
  }: {
    /**
     * The signal to send.
     */
    signal: string;

    /**
     * The data to send with the signal.
     */
    data?: unknown;

    /**
     * The Inngest environment to send the signal to. Defaults to whichever
     * environment this client's key is associated with.
     *
     * It's like you never need to change this unless you're trying to sync
     * multiple systems together using branch names.
     */
    env?: string;
  }): Promise<SendSignalResponse> {
    const headers: Record<string, string> = {
      ...(env ? { [headerKeys.Environment]: env } : {}),
    };

    return this._sendSignal({ signal, data, headers });
  }

  /**
   * EXPERIMENTAL: Runs an Insights SQL query. Rows come back as lists of values
   * in the order of `columns`.
   * @param sql The Insights query.
   */
  public queryInsights(
    sql: string,
  ): Promise<{ columns: string[]; rows: unknown[][] }> {
    return this.inngestApi.queryInsights(sql);
  }

  /**
   * EXPERIMENTAL: Lists events by name, newest first. Agent discovery uses
   * it to read the `agents/registered` events.
   * @param options The event name, page size and cursor.
   */
  public listEvents(options: {
    name: string;
    limit?: number;
    cursor?: string;
  }) {
    return this.inngestApi.listEvents(options);
  }

  private async _sendSignal({
    signal,
    data,
    headers,
  }: {
    signal: string;
    data?: unknown;
    headers?: Record<string, string>;
  }): Promise<SendSignalResponse> {
    const res = await this.inngestApi.sendSignal(
      { signal, data },
      { ...this.headers, ...headers },
    );
    if (res.ok) {
      return res.value;
    }

    throw new Error(
      `Failed to send signal: ${res.error?.error || "Unknown error"}`,
    );
  }

  private async updateMetadata({
    target,
    metadata,
    headers,
  }: {
    target: MetadataTarget;
    metadata: Array<{
      kind: string;
      op: string;
      values: Record<string, unknown>;
    }>;
    headers?: Record<string, string>;
  }): Promise<void> {
    const res = await this.inngestApi.updateMetadata(
      {
        target,
        metadata,
      },
      { headers },
    );
    if (res.ok) {
      return res.value;
    }

    throw new Error(
      `Failed to update metadata: ${res.error?.error || "Unknown error"}`,
    );
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: used in the SDK
  private async warnMetadata(
    target: MetadataTarget,
    kind: ErrCode,
    log: StructuredLogMessage,
  ) {
    const fields: Record<string, unknown> = {};
    if (log.code) {
      fields.code = log.code;
    }
    if (log.explanation) {
      fields.explanation = log.explanation;
    }
    if (log.action) {
      fields.action = log.action;
    }
    if (log.docs) {
      fields.docs = log.docs;
    }

    if (Object.keys(fields).length > 0) {
      this[internalLoggerSymbol].warn(fields, log.message);
    } else {
      this[internalLoggerSymbol].warn(log.message);
    }

    if (!this.experimentalMetadataEnabled) {
      return;
    }

    const code = `sdk.${kind}`;
    // Callers don't await this, so a failed write (IE an older server that
    // rejects per-name warning kinds) must not become an unhandled rejection.
    // The warning has already been logged above.
    try {
      await this.updateMetadata({
        target: target,
        metadata: [
          {
            kind: warningMetadataKind(code),
            op: "set",
            values: {
              [code]: formatLogMessage(log),
            },
          },
        ],
      });
    } catch (err) {
      this[internalLoggerSymbol].debug(
        { err },
        "Failed to write warning metadata",
      );
    }
  }

  /**
   * Realtime-related functionality for this Inngest client.
   */
  public realtime: {
    /**
     * Publish data to a realtime channel topic.
     *
     * This is a non-durable publish, it executes immediately and is not
     * memoized. If called inside an Inngest function, it will automatically
     * include the current run ID. For durable publishing inside functions, use
     * `step.realtime.publish()`.
     *
     * ```ts
     * await inngest.realtime.publish(ch.status, { message: "Processing..." });
     * ```
     */
    publish: Realtime.TypedPublishFn;

    /**
     * Subscribe to realtime messages on a channel, returning a readable stream.
     */
    subscribe: {
      <
        const InputChannel extends Realtime.ChannelInput,
        const InputTopics extends ChannelTopicsInput<InputChannel>,
        const TToken extends Realtime.Subscribe.Token<
          InputChannel,
          InputTopics
        >,
      >(opts: {
        channel: InputChannel;
        topics: InputTopics;
        validate?: boolean;
        onMessage: Realtime.Subscribe.Callback<TToken>;
        onError?: (err: unknown) => void;
      }): Promise<Realtime.Subscribe.CallbackSubscription>;
      <
        const InputChannel extends Realtime.ChannelInput,
        const InputTopics extends ChannelTopicsInput<InputChannel>,
        const TToken extends Realtime.Subscribe.Token<
          InputChannel,
          InputTopics
        >,
      >(opts: {
        channel: InputChannel;
        topics: InputTopics;
        validate?: boolean;
      }): Promise<Realtime.Subscribe.StreamSubscription<TToken>>;
    };

    /**
     * Generate a subscription token for subscribing to realtime messages.
     */
    token: <
      const InputChannel extends Realtime.ChannelInput,
      const InputTopics extends ChannelTopicsInput<InputChannel>,
      const TToken extends Realtime.Subscribe.Token<InputChannel, InputTopics>,
    >(opts: {
      channel: InputChannel;
      topics: InputTopics;
    }) => Promise<TToken>;
  } = {
    publish: async (topicRef, data) => {
      const topicConfig = topicRef.config;
      if (topicConfig && "schema" in topicConfig && topicConfig.schema) {
        const result = await topicConfig.schema["~standard"].validate(data);
        if (result.issues) {
          throw new Error(
            `Schema validation failed for topic "${topicRef.topic}"`,
          );
        }
      }

      const ctx = await getAsyncCtx();
      const runId = ctx?.execution?.ctx.runId;

      const res = await this.inngestApi.publish(
        {
          channel: topicRef.channel,
          topics: [topicRef.topic],
          runId,
        },
        data,
      );

      if (!res.ok) {
        throw new Error(
          `Failed to publish to realtime: ${
            res.error?.error || "Unknown error"
          }`,
        );
      }
    },

    subscribe: async (opts) => {
      // biome-ignore lint/suspicious/noExplicitAny: sacrifice for clean generics
      return realtimeSubscribe({ ...opts, app: this } as any) as any;
    },

    token: async (opts) => {
      // biome-ignore lint/suspicious/noExplicitAny: sacrifice for clean generics
      return realtimeGetSubscriptionToken(this, opts as any) as any;
    },
  };

  public endpoint<THandler extends Inngest.EndpointHandler<this>>(
    handler: THandler,
  ): THandler {
    if (!this.options.endpointAdapter) {
      throw new Error(
        "No endpoint adapter configured for this Inngest client.",
      );
    }

    return this.options.endpointAdapter({ client: this })(handler);
  }

  /**
   * Creates a proxy handler that polls Inngest for durable endpoint results.
   *
   * The proxy:
   * - Extracts `runId` and `token` from query params
   * - Fetches the result from Inngest API
   * - Runs the response through middleware (e.g., decryption)
   * - Adds CORS headers
   *
   * Use this in combination with the `asyncRedirectUrl` option on your
   * endpoint adapter to redirect users to your own proxy endpoint instead
   * of directly to Inngest.
   *
   * @example
   * ```ts
   * import { Inngest } from "inngest";
   * import { endpointAdapter } from "inngest/edge";
   *
   * const inngest = new Inngest({
   *   id: "my-app",
   *   endpointAdapter: endpointAdapter.withOptions({
   *     asyncRedirectUrl: "/api/inngest/poll",
   *   }),
   * });
   *
   * // Durable endpoint
   * export const GET = inngest.endpoint(async (req) => {
   *   const result = await step.run("work", () => "done");
   *   return new Response(result);
   * });
   *
   * // Proxy endpoint at /api/inngest/poll
   * export const GET = inngest.endpointProxy();
   * ```
   */
  public endpointProxy(): Inngest.ProxyHandler<this> {
    if (!this.options.endpointAdapter) {
      throw new Error(
        "No endpoint adapter configured for this Inngest client.",
      );
    }

    if (!this.options.endpointAdapter.createProxyHandler) {
      throw new Error(
        "The configured endpoint adapter does not support proxy handlers.",
      );
    }

    return this.options.endpointAdapter.createProxyHandler({ client: this });
  }

  /**
   * Decrypt a proxy response using the client's middleware stack.
   *
   * Runs `transformFunctionInput` on each middleware instance to decrypt
   * step data (used by encryption middleware).
   *
   * Uses type assertions because we're creating a minimal "fake" execution
   * context just to run the decryption middleware hooks - not a full execution.
   *
   * @internal
   */
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: accessed via bracket notation by InngestProxyHandler
  private async decryptProxyResult<T extends { data?: unknown }>(
    result: T,
  ): Promise<T> {
    if (!result.data) {
      return result;
    }

    const mwInstances = this.middleware.map((Cls) => {
      return new Cls({ client: this });
    });

    const dummyEvent = { name: "__proxy__", data: {} };
    const dummyCtx = {
      event: dummyEvent,
      events: [dummyEvent],
      runId: "__proxy__",
      attempt: 0,
      step,
    } as unknown as BaseContext<Inngest.Any>;

    let transformArgs: Middleware.TransformFunctionInputArgs = {
      ctx: dummyCtx,
      fn: this.getDummyDurableEndpointFunction(),
      steps: {
        __result__: { type: "data" as const, data: result.data },
      },
    };

    for (const mw of mwInstances) {
      if (mw.transformFunctionInput) {
        transformArgs = await mw.transformFunctionInput(transformArgs);
      }
    }

    const decryptedStep = transformArgs.steps?.__result__;
    let decryptedData = result.data;
    if (decryptedStep && "data" in decryptedStep) {
      decryptedData = decryptedStep.data as typeof decryptedData;
    }

    return { ...result, data: decryptedData };
  }

  /**
   * Send one or many events to Inngest. Takes an entire payload (including
   * name) as each input.
   *
   * ```ts
   * await inngest.send({ name: "app/user.created", data: { id: 123 } });
   * ```
   *
   * Returns a promise that will resolve if the event(s) were sent successfully,
   * else throws with an error explaining what went wrong.
   */
  public async send(
    payload: SendEventPayload,
    options?: {
      /**
       * The Inngest environment to send events to. Defaults to whichever
       * environment this client's event key is associated with.
       *
       * It's likely you never need to change this unless you're trying to sync
       * multiple systems together using branch names.
       */
      env?: string;
    },
  ): Promise<SendEventOutput<TClientOpts>> {
    const headers: Record<string, string> = {
      ...(options?.env ? { [headerKeys.Environment]: options.env } : {}),
    };

    return this._send({
      payload,
      headers,
      fnMiddleware: [],
      fn: null,
    });
  }

  /**
   * Internal method for sending an event, used to allow Inngest internals to
   * further customize the request sent to an Inngest Server.
   */
  private async _send({
    payload,
    headers,
    fn,
    fnMiddleware,
  }: {
    payload: SendEventPayload;
    headers?: Record<string, string>;
    fn: InngestFunction.Any | null;
    fnMiddleware: Middleware.Class[];
  }): Promise<SendEventOutput<TClientOpts>> {
    const nowMillis = new Date().getTime();

    let maxAttempts = 5;

    // Attempt to set the event ID seed header. If it fails then disable retries
    // (but we still want to send the event).
    try {
      const entropy = createEntropy(10);
      const entropyBase64 = Buffer.from(entropy).toString("base64");
      headers = {
        ...headers,
        [headerKeys.EventIdSeed]: `${nowMillis},${entropyBase64}`,
      };
    } catch (err) {
      this[internalLoggerSymbol].debug(
        { err },
        "Event-sending retries disabled",
      );

      // Disable retries.
      maxAttempts = 1;
    }

    let payloads: EventPayload[] = Array.isArray(payload)
      ? (payload as EventPayload[])
      : payload
        ? ([payload] as [EventPayload])
        : [];

    // Best-effort session propagation for bare `inngest.send()` calls made
    // *inside* a run. Unlike `step.sendEvent`/`step.invoke` (which stamp
    // synchronously from their direct `ctx`), a bare send has no `ctx`, so we
    // read the ambient run context from AsyncLocalStorage.
    //
    // This is best-effort by construction: on runtimes without
    // `node:async_hooks` the ALS store is empty and propagation silently no-ops.
    //
    // Outside a run there is no execution context, so nothing is stamped.
    if (this[sessionPropagationSymbol]) {
      const asyncCtx = await getAsyncCtx();

      // Client-identity guard: only inherit when *this* client owns the
      // ambient run. A bare send through a different client (possibly a
      // different environment) must never pick up this run's sessions.
      if (asyncCtx?.app === this) {
        const sessions = asyncCtx.execution?.ctx.sessions;
        if (sessions && Object.keys(sessions).length > 0) {
          // `onlyIfAbsent` leaves payloads already stamped upstream by
          // `step.sendEvent` authoritative; it stamps from its direct `ctx`
          // before reaching `_send`.
          payloads = payloads.map((p) =>
            stampPropagatedSessionsOnEvent(p, sessions, { onlyIfAbsent: true }),
          );
        }
      }
    }

    // Instantiate fresh middleware per send() call.
    const mwInstances = [...this.middleware, ...fnMiddleware].map(
      (Cls) => new Cls({ client: this }),
    );
    for (const mw of mwInstances) {
      if (mw?.transformSendEvent) {
        const transformed = await mw.transformSendEvent({
          events: payloads,
          fn: fn ?? null,
        });
        if (transformed !== undefined) {
          payloads = transformed.events;
        }
      }
    }

    // Validate payloads that have a validate method (from `EventType.create()`)
    for (const payload of payloads) {
      if (isValidatable(payload)) {
        await payload.validate();
      }
    }

    // Ensure that we always add "ts" and "data" fields to events. "ts" is auto-
    // filled by the event server so is safe, and adding here fixes Next.js
    // server action cache issues.
    payloads = payloads.map((p) => {
      const {
        sessions: _sessions,
        ctx: _ctx,
        ...rest
      } = p as typeof p & {
        sessions?: unknown;
        ctx?: unknown;
      };

      return {
        ...rest,
        // Always generate an idempotency ID for an event for retries
        id: p.id,
        ts: p.ts || nowMillis,
        data: p.data || {},
        meta: normalizeEventMeta(p.meta),
      };
    });

    /**
     * It can be valid for a user to send an empty list of events; if this
     * happens, show a warning that this may not be intended, but don't throw.
     */
    if (!payloads.length) {
      this[internalLoggerSymbol].warn(
        "inngest.send() called with no events; the returned promise will resolve, but no events have been sent",
      );

      return { ids: [] } as SendEventOutput<TClientOpts>;
    }

    /**
     * If in prod mode and key is not present, fail now.
     */
    if (this.mode === "cloud" && !this.eventKeySet()) {
      throw new Error(
        formatLogMessage({
          message: "Failed to send event",
          explanation:
            "Your event or events were not sent to Inngest. We couldn't find an event key to use to send events to Inngest.",
          action: fixEventKeyMissingSteps.join("; "),
        }),
      );
    }

    const innerHandler = async () => {
      const body = await retryWithBackoff(
        async () => {
          let rawBody: unknown;
          let body: SendEventResponse | undefined;

          // We don't need to do fallback auth here because this uses event keys and
          // not signing keys
          const url = new URL(
            `e/${this.eventKey ?? dummyEventKey}`,
            this.eventBaseUrl,
          );
          const response = await this.fetch(url.href, {
            method: "POST",
            body: stringify(payloads),
            headers: { ...this.headers, ...headers },
          });

          try {
            rawBody = await response.json();
            body = await sendEventResponseSchema.parseAsync(rawBody);
          } catch (_err) {
            throw await this.getResponseError(response, rawBody);
          }

          if (body.status !== 200 || body.error) {
            throw await this.getResponseError(response, rawBody, body.error);
          }

          return body;
        },
        {
          maxAttempts,
          baseDelay: 100,
        },
      );

      return { ids: body.ids } as SendEventOutput<TClientOpts>;
    };

    const wrappedHandler = buildWrapSendEventChain(
      mwInstances,
      innerHandler,
      payloads,
      fn,
    );

    return (await wrappedHandler()) as SendEventOutput<TClientOpts>;
  }

  /**
   * EXPERIMENTAL: This API is not yet stable and may change in the future
   * without a major version bump.
   *
   * The global `step` and `group` tools, typed with this client's middleware,
   * so helpers can use them without being passed `step` or `group`.
   *
   * They find the tools of the function run they're called in, so
   * middleware-added tools like `step.sandbox` and `group.sandbox` work, and
   * they reject with an error when called outside a function run.
   *
   * @example
   * ```ts
   * // inngest.ts
   * export const inngest = new Inngest({ id: "app", middleware: [sandboxMiddleware()] });
   * export const { step, group } = inngest.globals();
   *
   * // helper.ts
   * import { step } from "./inngest";
   *
   * export const build = () => step.sandbox.create("box");
   * ```
   *
   * @experimental
   */
  public globals(): GlobalTools<this> {
    return { step, group } as unknown as GlobalTools<this>;
  }

  public createFunction: Inngest.CreateFunction<this> = (
    rawOptions,
    handler,
  ) => {
    const fn = this._createFunction(rawOptions, handler);

    for (const mw of fn.opts.middleware ?? []) {
      mw.onRegister?.({ client: this, fn });
    }

    const idx = this.createdFnIds.has(fn.id())
      ? this.localFns.findIndex((f) => f.id() === fn.id())
      : -1;
    this.createdFnIds.add(fn.id());
    if (idx === -1) {
      this.localFns.push(fn);
    } else {
      this.localFns[idx] = fn;
      this[replacedFnIdsSymbol].add(fn.id(this.id));
    }

    return fn;
  };

  public get funcs() {
    return this.localFns;
  }

  private _createFunction: Inngest.CreateFunction<this> = (
    rawOptions,
    handler,
  ) => {
    if (typeof handler !== "function") {
      throw new Error(
        `"createFunction" expected a handler function as the second argument. Triggers belong in the first argument: createFunction({ id, triggers: { event: "..." } }, handler)`,
      );
    }

    const options = {
      ...rawOptions,
      triggers: this.sanitizeTriggers(rawOptions.triggers),
    };

    return new InngestFunction(this, options, handler);
  };

  /**
   * Runtime-only validation.
   */
  private sanitizeTriggers<
    T extends SingleOrArray<InngestFunction.Trigger<string>> | undefined,
  >(
    triggers: T | undefined,
  ): T extends undefined ? [] : AsArray<NonNullable<T>> {
    type Result = T extends undefined ? [] : AsArray<NonNullable<T>>;

    if (triggers === undefined) {
      return [] as Result;
    }

    if (!Array.isArray(triggers)) {
      return [triggers] as Result;
    }

    return triggers as Result;
  }
}

/**
 * Default middleware that is included in every client, placed before the user's
 * middleware. Returns new-style `Middleware.Class` constructors. Uses a closure
 * so the no-arg constructors can capture the base logger.
 */
export function builtInMiddleware(baseLogger: Logger) {
  return [
    class LoggerMiddleware extends Middleware.BaseMiddleware {
      readonly id = "inngest:logger";
      proxyLogger = new ProxyLogger(baseLogger);

      override transformFunctionInput(
        arg: Middleware.TransformFunctionInputArgs,
      ) {
        let logger: Logger = baseLogger;

        // Create a child logger with run metadata if supported
        if ("child" in logger) {
          try {
            const childMetadata: Record<string, unknown> = {
              runID: arg.ctx.runId,
              eventName: arg.ctx.event.name,
            };
            if (typeof arg.ctx.requestId !== "undefined") {
              childMetadata.requestId = arg.ctx.requestId;
            }
            if (typeof arg.ctx.jobId !== "undefined") {
              childMetadata.jobId = arg.ctx.jobId;
            }
            logger = (
              logger.child as (meta: Record<string, unknown>) => Logger
            )(childMetadata);
          } catch (err) {
            logger.error({ err }, 'failed to create "childLogger" with error');
          }
        }

        this.proxyLogger = new ProxyLogger(logger);

        return {
          ...arg,
          ctx: Object.assign({}, arg.ctx, {
            logger: this.proxyLogger as Logger,
          }),
        };
      }

      override onMemoizationEnd() {
        this.proxyLogger.enable();
      }

      override onStepError(arg: Middleware.OnStepErrorArgs) {
        this.proxyLogger.error({ err: arg.error }, "Inngest step error");
      }

      override wrapFunctionHandler({
        next,
      }: Middleware.WrapFunctionHandlerArgs) {
        return next().catch((err: unknown) => {
          this.proxyLogger.error({ err }, "Inngest function error");
          throw err;
        });
      }

      override wrapRequest({ next }: Middleware.WrapRequestArgs) {
        return next().finally(() => this.proxyLogger.flush());
      }
    },
  ] as const;
}

/**
 * A client used to interact with the Inngest API by sending or reacting to
 * events.
 *
 * ```ts
 * const inngest = new Inngest({ id: "my-app" });
 * ```
 *
 * @public
 */
export namespace Inngest {
  export const Tag = "Inngest.App" as const;

  /**
   * Represents any `Inngest` instance, regardless of generics and inference.
   *
   * Prefer use of `Inngest.Like` where possible to ensure compatibility with
   * multiple versions.
   */
  export type Any = Inngest;

  /**
   * References any `Inngest` instance across library versions, useful for use
   * in public APIs to ensure compatibility with multiple versions.
   *
   * Prefer use of `Inngest.Any` internally and `Inngest.Like` for public APIs.
   */
  export interface Like {
    readonly [Symbol.toStringTag]: typeof Inngest.Tag;
  }

  export type EndpointHandler<TClient extends Inngest.Any> = ReturnType<
    NonNullable<ClientOptionsFromInngest<TClient>["endpointAdapter"]>
  >;

  type ResolveTriggers<T> = T extends undefined ? [] : AsArray<NonNullable<T>>;

  /**
   * Input type for createFunction that accepts raw trigger input (single,
   * array, or undefined) while keeping all other fields from
   * InngestFunction.Options.
   */
  export type CreateFunctionInput<
    TFnMiddleware extends Middleware.Class[] | undefined,
    TTriggers extends
      | SingleOrArray<InngestFunction.Trigger<string>>
      | undefined,
    TFailureHandler extends Handler.Any,
    TCancelHandler extends Handler.Any = Handler.Any,
  > = Omit<
    InngestFunction.Options<
      InngestFunction.Trigger<string>[],
      TFailureHandler,
      TCancelHandler
    >,
    "triggers"
  > & {
    triggers?: TTriggers;
    middleware?: TFnMiddleware;
  };

  /**
   * The type of the proxy handler returned by `endpointProxy()`.
   *
   * This type is inferred from the `createProxyHandler` function of the
   * endpoint adapter configured on the client.
   */
  export type ProxyHandler<TClient extends Inngest.Any> = ReturnType<
    NonNullable<
      NonNullable<
        ClientOptionsFromInngest<TClient>["endpointAdapter"]
      >["createProxyHandler"]
    >
  >;

  export type CreateFunction<TClient extends Inngest.Any> = <
    const TTriggers extends
      | SingleOrArray<InngestFunction.Trigger<string>>
      | undefined = undefined,
    const TFnMiddleware extends Middleware.Class[] | undefined = undefined,
    THandler extends Handler.Any = HandlerWithTriggers<
      ReturnType<typeof createStepTools<TClient, TFnMiddleware>>,
      ResolveTriggers<TTriggers>,
      ApplyAllMiddlewareCtxExtensions<
        [...ReturnType<typeof builtInMiddleware>]
      > &
        ApplyAllMiddlewareCtxExtensions<
          ClientOptionsFromInngest<TClient>["middleware"]
        > &
        ApplyAllMiddlewareCtxExtensions<TFnMiddleware> & {
          step: ReturnType<typeof createStepTools<TClient, TFnMiddleware>> &
            ApplyAllMiddlewareStepExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareStepExtensions<TFnMiddleware>;
          group: GroupTools &
            ApplyAllMiddlewareGroupExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareGroupExtensions<TFnMiddleware>;
        }
    >,
    TFailureHandler extends Handler.Any = HandlerWithTriggers<
      ReturnType<typeof createStepTools<TClient, TFnMiddleware>>,
      ResolveTriggers<TTriggers>,
      ApplyAllMiddlewareCtxExtensions<
        [...ReturnType<typeof builtInMiddleware>]
      > &
        FailureEventArgs<EventPayload> &
        ApplyAllMiddlewareCtxExtensions<
          ClientOptionsFromInngest<TClient>["middleware"]
        > &
        ApplyAllMiddlewareCtxExtensions<TFnMiddleware> & {
          step: ReturnType<typeof createStepTools<TClient, TFnMiddleware>> &
            ApplyAllMiddlewareStepExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareStepExtensions<TFnMiddleware>;
          group: GroupTools &
            ApplyAllMiddlewareGroupExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareGroupExtensions<TFnMiddleware>;
        }
    >,
    TCancelHandler extends Handler.Any = HandlerWithTriggers<
      ReturnType<typeof createStepTools<TClient, TFnMiddleware>>,
      ResolveTriggers<TTriggers>,
      ApplyAllMiddlewareCtxExtensions<
        [...ReturnType<typeof builtInMiddleware>]
      > &
        CancelledEventArgs<EventPayload> &
        ApplyAllMiddlewareCtxExtensions<
          ClientOptionsFromInngest<TClient>["middleware"]
        > &
        ApplyAllMiddlewareCtxExtensions<TFnMiddleware> & {
          step: ReturnType<typeof createStepTools<TClient, TFnMiddleware>> &
            ApplyAllMiddlewareStepExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareStepExtensions<TFnMiddleware>;
          group: GroupTools &
            ApplyAllMiddlewareGroupExtensions<
              ClientOptionsFromInngest<TClient>["middleware"]
            > &
            ApplyAllMiddlewareGroupExtensions<TFnMiddleware>;
        }
    >,
  >(
    options: CreateFunctionInput<
      TFnMiddleware,
      TTriggers,
      TFailureHandler,
      TCancelHandler
    >,
    handler: THandler,
  ) => InngestFunction<
    InngestFunction.Options<
      ResolveTriggers<TTriggers>,
      TFailureHandler,
      TCancelHandler
    >,
    THandler,
    TFailureHandler,
    TClient,
    ResolveTriggers<TTriggers>
  >;
}

/**
 * EXPERIMENTAL: This API is not yet stable and may change in the future without
 * a major version bump.
 *
 * The global `step` and `group` tools typed for a given Inngest client, as
 * returned by `inngest.globals()`.
 *
 * @public
 * @experimental
 */
export type GlobalTools<TInngest extends Inngest.Any> = {
  step: GetStepTools<TInngest>;
  group: GetFunctionInput<TInngest>["group"];
};

/**
 * A helper type to extract the type of a set of event tooling from a given
 * Inngest instance and optionally a trigger.
 *
 * @example Get generic step tools for an Inngest instance.
 * ```ts
 * type StepTools = GetStepTools<typeof inngest>;
 * ```
 *
 * @example Get step tools with a trigger, ensuring tools like `waitForEvent` are typed.
 * ```ts
 * type StepTools = GetStepTools<typeof Inngest, "github/pull_request">;
 * ```
 *
 * @public
 */
export type GetStepTools<TInngest extends Inngest.Any> =
  GetFunctionInput<TInngest> extends { step: infer TStep } ? TStep : never;

/**
 * A helper type to extract the type of the input to a function from a given
 * Inngest instance and optionally a trigger.
 *
 * @example Get generic function input for an Inngest instance.
 * ```ts
 * type Input = GetFunctionInput<typeof inngest>;
 * ```
 *
 * @example Get function input with a trigger, ensuring tools like `waitForEvent` are typed.
 * ```ts
 * type Input = GetFunctionInput<typeof Inngest, "github/pull_request">;
 * ```
 *
 * @public
 */
export type GetFunctionInput<TClient extends Inngest.Any> = Parameters<
  Handler<
    TClient,
    ApplyAllMiddlewareCtxExtensions<[...ReturnType<typeof builtInMiddleware>]> &
      ApplyAllMiddlewareCtxExtensions<
        ClientOptionsFromInngest<TClient>["middleware"]
      > & {
        step: ReturnType<typeof createStepTools<TClient>> &
          ApplyAllMiddlewareStepExtensions<
            ClientOptionsFromInngest<TClient>["middleware"]
          >;
        group: GroupTools &
          ApplyAllMiddlewareGroupExtensions<
            ClientOptionsFromInngest<TClient>["middleware"]
          >;
      }
  >
>[0];

/**
 * A helper type to extract the type of the output of an Inngest function.
 *
 * @example Get a function's output
 * ```ts
 * type Output = GetFunctionOutput<typeof myFunction>;
 * ```
 *
 * @public
 */
export type GetFunctionOutput<
  TFunction extends InvokeTargetFunctionDefinition,
> = TFunction extends InngestFunction.Any
  ? GetFunctionOutputFromInngestFunction<TFunction>
  : TFunction extends InngestFunctionReference.Any
    ? GetFunctionOutputFromReferenceInngestFunction<TFunction>
    : unknown;

/**
 * A helper type to extract the type of the output of an Inngest function.
 *
 * Used internally for {@link GetFunctionOutput}. Code outside of this package
 * should use {@link GetFunctionOutput} instead.
 *
 * @internal
 */
export type GetFunctionOutputFromInngestFunction<
  TFunction extends InngestFunction.Any,
> = TFunction extends InngestFunction<
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  any,
  infer IHandler,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  any,
  infer TClient,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
  any
>
  ? IsNever<
      VoidToNull<SimplifyDeep<Awaited<ReturnType<IHandler>>>>
    > extends true
    ? null
    : ApplyAllMiddlewareTransforms<
        ClientOptionsFromInngest<TClient>["middleware"],
        VoidToNull<SimplifyDeep<Awaited<ReturnType<IHandler>>>>,
        "functionOutputTransform"
      >
  : unknown;

/**
 * A helper type to extract the type of the output of a referenced Inngest
 * function.
 *
 * Used internally for {@link GetFunctionOutput}. Code outside of this package
 * should use {@link GetFunctionOutput} instead.
 *
 * @internal
 */
export type GetFunctionOutputFromReferenceInngestFunction<
  TFunction extends InngestFunctionReference.Any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
> = TFunction extends InngestFunctionReference<any, infer IOutput>
  ? IsNever<SimplifyDeep<Jsonify<IOutput>>> extends true
    ? null
    : SimplifyDeep<Jsonify<IOutput>>
  : unknown;

/**
 * A helper type to extract the raw (non-Jsonified) output type of an Inngest
 * function. This is used when middleware transforms will handle serialization.
 *
 * @internal
 */
export type GetFunctionOutputRaw<
  TFunction extends InvokeTargetFunctionDefinition,
> = TFunction extends InngestFunction.Any
  ? GetFunctionOutputRawFromInngestFunction<TFunction>
  : TFunction extends InngestFunctionReference.Any
    ? GetFunctionOutputRawFromReferenceInngestFunction<TFunction>
    : unknown;

/**
 * @internal
 */
export type GetFunctionOutputRawFromInngestFunction<
  TFunction extends InngestFunction.Any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
> = TFunction extends InngestFunction<any, infer IHandler, any, any, any>
  ? VoidToNull<Awaited<ReturnType<IHandler>>>
  : unknown;

/**
 * @internal
 */
export type GetFunctionOutputRawFromReferenceInngestFunction<
  TFunction extends InngestFunctionReference.Any,
  // biome-ignore lint/suspicious/noExplicitAny: intentional
> = TFunction extends InngestFunctionReference<any, infer IOutput>
  ? VoidToNull<SimplifyDeep<IOutput>>
  : unknown;

/**
 * Helper type that converts void/undefined/never to null.
 * Uses ReturnType trick to check for void without directly using void in type position.
 * @internal
 */
type VoidToNull<T> = IsNever<T> extends true
  ? null
  : T extends ReturnType<() => void>
    ? null
    : T;

/**
 * A helper type to extract the inferred options from a given Inngest instance.
 *
 * @example
 * ```ts
 * type Options = ClientOptionsFromInngest<typeof inngest>;
 * ```
 *
 * @public
 */

export type ClientOptionsFromInngest<TInngest extends Inngest.Any> =
  TInngest extends Inngest<infer U> ? U : ClientOptions;
