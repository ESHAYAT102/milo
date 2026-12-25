// Drives the real app in a pseudo-terminal with a temporary HOME and no network.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { test } from "bun:test";

type Sent = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  attachments?: { filename: string; content: string }[];
};
type LogEntry = { type: string; body?: Sent };

const root = join(import.meta.dir, "..");
const TAB = "\t";
const ESC = "\x1b";
const SEND = "\x13";
const DISCARD = "\x18";

async function withApp(
  run: (app: App) => Promise<void>,
  env: Record<string, string> = { POP_FROM: "me@example.com" },
) {
  const app = new App(env);
  try {
    await app.until(() => app.count("list") === 1, "the inbox request");
    await app.pause();
    await run(app);
  } finally {
    await app.close();
  }
}

class App {
  dir = mkdtempSync(join(tmpdir(), "milo-test-"));
  output = "";
  process;

  constructor(env: Record<string, string>) {
    const decoder = new TextDecoder();
    // The terminal option is newer than the installed Bun types.
    const options = {
      cwd: this.dir,
      env: {
        PATH: process.env.PATH,
        HOME: this.dir,
        TERM: "xterm-256color",
        RESEND_API_KEY: "re_fake",
        ...env,
        MOCK_DIR: this.dir,
      },
      terminal: {
        cols: 120,
        rows: 40,
        data: (_terminal: unknown, data: Uint8Array) => {
          this.output += decoder.decode(data, { stream: true });
        },
      },
    };
    this.process = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(root, "tests/fixtures/mock-resend.ts"),
        join(root, "src/index.tsx"),
      ],
      options,
    ) as Bun.Subprocess & {
      terminal: { write(data: string): void; close(): void };
    };
  }

  set(name: "inbox" | "send", value: string) {
    writeFileSync(join(this.dir, name), value);
  }

  log(): LogEntry[] {
    const path = join(this.dir, "log");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEntry);
  }

  count(type: string) {
    return this.log().filter((entry) => entry.type === type).length;
  }

  sent() {
    return this.log().flatMap((entry) => (entry.body ? [entry.body] : []));
  }

  pause(ms = 150) {
    return Bun.sleep(ms);
  }

  async until(done: () => boolean, what: string) {
    const deadline = Date.now() + 10_000;
    while (!done()) {
      if (Date.now() >= deadline) {
        const screen = stripVTControlCharacters(this.output).slice(-1000);
        assert.fail(`timed out waiting for ${what}: ${screen}`);
      }
      await Bun.sleep(20);
    }
  }

  async type(...keys: string[]) {
    for (const key of keys) {
      this.process.terminal.write(key);
      await this.pause(key === ESC ? 350 : 150);
    }
  }

  async loadInbox(result: "ok" | "fail") {
    this.set("inbox", result);
    if (result === "ok") {
      await this.until(() => this.count("detail") >= 2, "the inbox");
    }
    await this.pause(400);
  }

  async send() {
    const before = this.sent().length;
    await this.type(SEND);
    await this.until(() => this.sent().length > before, "a send");
    await this.pause(300);
    return this.sent().at(-1)!;
  }

  async close() {
    this.process.kill("SIGKILL");
    await this.process.exited;
    this.process.terminal.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const fill = ["n", "you@example.com", TAB, "Hello", TAB, "First line"];

for (const result of ["ok", "fail"] as const) {
  test(`composing survives the first inbox load (${result})`, async () => {
    await withApp(async (app) => {
      await app.type(...fill);
      await app.loadInbox(result);
      await app.type(" and more");

      const sent = await app.send();
      assert.deepEqual(sent.to, ["you@example.com"]);
      assert.equal(sent.subject, "Hello");
      assert.equal(sent.text, "First line and more");
    });
  }, 30_000);
}

test("a draft keeps every field and is cleared only by a successful send", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    const file = "note.txt";
    writeFileSync(join(app.dir, file), "attached");
    await app.type(...fill, "\r", "Second line", TAB, file, TAB, "x", ESC);

    for (const outcome of ["fail", "timeout", "ok"]) {
      app.set("send", outcome);
      await app.type("n");
      assert.deepEqual(await app.send(), {
        from: "me@example.comx",
        to: ["you@example.com"],
        subject: "Hello",
        text: "First line\nSecond line",
        attachments: [
          {
            filename: "note.txt",
            content: Buffer.from("attached").toString("base64"),
          },
        ],
      });
      if (outcome !== "ok") await app.type(ESC);
    }

    // The next email starts empty, so it cannot be sent.
    await app.type("n", SEND);
    await app.pause(300);
    assert.equal(app.sent().length, 3);
  });
}, 30_000);

test("discarding needs a second Ctrl-X and removes the draft", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type(...fill, DISCARD, "!", DISCARD, ESC, "n");
    assert.equal((await app.send()).text, "First line!");

    await app.type(...fill, ESC, "n", DISCARD, DISCARD, "n", SEND);
    await app.pause(300);
    assert.equal(app.sent().length, 1);
  });
}, 30_000);

test("an empty email does not create a draft", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type("n", ESC, "n");
    await app.pause(300);
    assert.doesNotMatch(app.output, /Draft/);
  });
}, 30_000);

test("reply drafts still work beside a compose draft", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type("r", "My reply", ESC, ...fill, ESC, "r", " text");
    // The cursor starts at the beginning of a restored draft.
    const reply = await app.send();
    assert.deepEqual(reply.to, ["one@example.com"]);
    assert.equal(reply.text, "textMy reply");

    await app.type("n");
    assert.equal((await app.send()).text, "First line");
  });
}, 30_000);

test("a draft from before the inbox loads gets the default sender", async () => {
  await withApp(async (app) => {
    // Without POP_FROM the sender is unknown until an email is selected.
    await app.type("n", TAB, ...fill.slice(1), ESC);
    await app.loadInbox("ok");
    await app.type("n");
    const sent = await app.send();
    assert.equal(sent.from, "me@example.com");
    assert.equal(sent.text, "First line");
  }, {});
}, 30_000);

test("emptying a draft after the default sender changes removes it", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type("n", "x", ESC, "\x1b[B", "n", "\x1b[C", "\x7f", ESC);
    const before = app.output.length;
    await app.type("n", "you@example.com", TAB, "Hello", TAB, "New");
    assert.doesNotMatch(app.output.slice(before), /restored/);
    assert.equal((await app.send()).from, "other@example.com");
  }, {});
}, 30_000);
