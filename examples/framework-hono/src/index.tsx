import { Hono } from "hono";
import { jsxRenderer } from "hono/jsx-renderer";
import { serve } from "inngest/hono";
import { functions, inngest } from "./inngest";

const app = new Hono();

app.use(jsxRenderer());

app.get("/", (c) => {
  return c.render(<h1>Hello!</h1>);
});

app.on(
  ["GET", "POST", "PUT"],
  "/api/inngest",
  serve({ client: inngest, functions })
);

export default app;
