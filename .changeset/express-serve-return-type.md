---
"inngest": patch
---

Replace the explicit `any` return type on `inngest/express`'s `serve()` with an explicit structural `RequestHandler` type compatible with both Express (`app.use()`, `app.all()`, `express.RequestHandler`) and `@vercel/node` (`VercelApiHandler`), without adding a `@vercel/node` type dependency to the emitted declarations.
