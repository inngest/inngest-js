import { Inngest, runSyncHooks, syncHooksSymbol } from "./Inngest.ts";

describe("runSyncHooks", () => {
  test("runs every hook, and one that throws stops nothing", async () => {
    const client = new Inngest({ id: "app", isDev: true });
    const ran: string[] = [];

    client[syncHooksSymbol].add(() => {
      ran.push("one");

      throw new Error("hook failed");
    });
    client[syncHooksSymbol].add(async () => {
      ran.push("two");
    });

    await runSyncHooks(client);

    expect(ran).toEqual(["one", "two"]);
  });

  test("a client from an SDK version without hooks has none", async () => {
    await expect(
      runSyncHooks({ id: "old" } as unknown as Inngest.Like),
    ).resolves.toBeUndefined();
  });

  test("a hook that stalls is given up on", async () => {
    const client = new Inngest({ id: "app", isDev: true });
    let after = false;

    client[syncHooksSymbol].add(() => {
      return new Promise<void>(() => {});
    });
    client[syncHooksSymbol].add(() => {
      after = true;
    });

    await runSyncHooks(client, 10);

    expect(after).toBe(true);
  });
});
