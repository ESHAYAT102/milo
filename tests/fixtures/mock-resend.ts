// Preloaded into the app by app.test.ts. Replaces the network completely: the
// inbox answers when the test creates a file, and sends are only logged.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.MOCK_DIR!;
const read = (name: string) => {
  const path = join(dir, name);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
};
const email = (id: string) => ({
  id,
  from: `${id}@example.com`,
  to: [id === "two" ? "other@example.com" : "me@example.com"],
  created_at: "2026-01-01T00:00:00Z",
  subject: `Subject ${id}`,
  message_id: `<${id}@example.com>`,
  text: `Body of ${id}`,
});
const log = (entry: unknown) =>
  appendFileSync(join(dir, "log"), `${JSON.stringify(entry)}\n`);

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const { hostname, pathname } = new URL(String(input));
  if (hostname !== "api.resend.com") throw new Error("Unexpected host");

  if (init?.method === "POST") {
    let outcome = read("send");
    const key = new Headers(init.headers).get("Idempotency-Key");
    log({ type: "send", outcome, key, body: JSON.parse(String(init.body)) });
    while (outcome === "wait") {
      await Bun.sleep(10);
      outcome = read("send");
    }
    if (outcome === "timeout") {
      const error = new Error("The operation timed out.");
      error.name = "TimeoutError";
      throw error;
    }
    if (outcome === "fail") {
      return Response.json({ message: "rejected" }, { status: 422 });
    }
    return Response.json({ id: "sent-1" });
  }

  if (pathname === "/emails/receiving") {
    log({ type: "list" });
    while (!read("inbox")) await Bun.sleep(10);
    if (read("inbox") === "fail") {
      return Response.json({ message: "inbox down" }, { status: 500 });
    }
    const ids = read("inbox") === "two" ? ["two"] : ["one", "two"];
    return Response.json({ data: ids.map(email) });
  }

  log({ type: "detail" });
  return Response.json(email(pathname.split("/").pop()!));
}) as typeof fetch;
