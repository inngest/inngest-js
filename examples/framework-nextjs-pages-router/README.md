# Inngest Next.js Pages Router + Vercel Template

This is a [Next.js](https://nextjs.org/) project bootstrapped with [`create-next-app`](https://github.com/vercel/next.js/tree/canary/packages/create-next-app). It is a reference on how to send and receive events with Inngest, Next.js, and Vercel.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Finngest%2Finngest-js%2Ftree%2Fmain%2Fexamples%2Fframework-nextjs-pages-router&redirect-url=https%3A%2F%2Fapp.inngest.com%2Fintegrations%2Fvercel&developer-id=oac_H9biZULoTuJYFO32xkUydDmT&demo-title=Next.js%20SDK%20Example&demo-description=A%20Next.js%20site%20with%20background%20functions%20powered%20by%20Inngest.&demo-url=https%3A%2F%2Fsdk-example-nextjs-vercel-inngest.vercel.app%2F&demo-image=https%3A%2F%2Fuser-images.githubusercontent.com%2F306177%2F191580717-1f563f4c-31e3-4aa0-848c-5ddc97808a9a.png&integration-ids=oac_H9biZULoTuJYFO32xkUydDmT)

## Getting Started

## How to use

Use [`create-next-app`](https://www.npmjs.com/package/create-next-app) with [npm](https://docs.npmjs.com/cli/init), [Yarn](https://yarnpkg.com/lang/en/docs/cli/create/), or [pnpm](https://pnpm.io) to bootstrap the example:

```bash
npx create-next-app --example https://github.com/inngest/inngest-js/tree/main/examples/framework-nextjs-pages-router inngest-nextjs
```

```bash
yarn create next-app --example https://github.com/inngest/inngest-js/tree/main/examples/framework-nextjs-pages-router inngest-nextjs
```

```bash
pnpm create next-app --example https://github.com/inngest/inngest-js/tree/main/examples/framework-nextjs-pages-router inngest-nextjs
```

## Run the Inngest example locally

In the generated project, add `INNGEST_DEV=1` to `.env.local`. Start Next.js:

```bash
npm run dev
```

In a second terminal, start the [Inngest Dev Server](https://www.inngest.com/docs/local-development) and point it at the app's serve endpoint:

```bash
npx --ignore-scripts=false inngest-cli@latest dev -u http://localhost:3000/api/inngest
```

Open the [Dev Server](http://localhost:8288), select **Functions**, and invoke `hello-world` with an empty JSON object (`{}`). Open the run to see the returned `message`.

- [Inngest functions](https://www.inngest.com/docs/functions) are available at `src/inngest/`.
- The [Inngest handler](https://www.inngest.com/docs/frameworks/nextjs) is available at `src/pages/api/inngest.ts`.

## Learn More

- [Inngest Documentation](https://www.inngest.com/docs) - learn about the Inngest SDK, functions, and events
- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
