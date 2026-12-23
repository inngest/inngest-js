import { Inngest } from "inngest";
import { BindingsMiddleware } from "./middleware";

export const inngest = new Inngest({
  id: "my-hono-app",
  middleware: [BindingsMiddleware],
});
