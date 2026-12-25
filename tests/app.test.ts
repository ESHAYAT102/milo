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
type LogEntry = { type: string; key?: string; body?: Sent };

const root = join(import.meta.dir, "..");
const TAB = "\t";
const ESC = "\x1b";
const SEND = "\x13";
const DISCARD = "\x18";
const CTRL_C = "\x03";
const LOGO = "\x1b[<0;5;3M\x1b[<0;5;3m";
const SECOND_ROW = "\x1b[<0;10;14M\x1b[<0;10;14m";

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

    // Only the retry after the timeout may be the same email to Resend.
    const [rejected, timedOut, retried] = app
      .log()
      .flatMap((entry) => (entry.body ? [entry.key] : []));
    assert.notEqual(rejected, timedOut);
    assert.equal(timedOut, retried);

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

for (const [name, key] of [["q", "q"], ["Esc", ESC], ["Ctrl-C", CTRL_C]] as const) {
  test(`quitting with ${name} asks first only when a draft is unsent`, async () => {
    await withApp(async (app) => {
      await app.loadInbox("ok");
      await app.type(key);
      await app.until(() => app.process.exitCode === 0, "an immediate quit");
    });

    for (const draft of [fill, ["r", "My reply"], ["r", TAB, "note.txt"]]) {
      await withApp(async (app) => {
        await app.loadInbox("ok");
        await app.type(...draft, ESC, key);
        assert.match(app.output, /Press again to quit/);
        // Another key cancels the prompt.
        await app.type("j", key);
        assert.equal(app.process.exitCode, null);

        await app.type(key);
        await app.until(() => app.process.exitCode === 0, "a confirmed quit");
      });
    }
  }, 60_000);
}

test("prompts expire, and sending the draft makes quitting immediate", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type(...fill, DISCARD);
    await app.pause(3800);
    await app.type(DISCARD, ESC, "q");
    await app.pause(3800);
    await app.type("q");
    assert.equal(app.process.exitCode, null);

    await app.type("n");
    assert.equal((await app.send()).text, "First line");
    await app.type("q");
    await app.until(() => app.process.exitCode === 0, "an immediate quit");
  });
}, 30_000);

test("nothing closes or discards an email while it is being sent", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    app.set("send", "wait");
    await app.type(...fill);
    await app.send();
    await app.type(DISCARD, DISCARD, ESC, SECOND_ROW, SEND, CTRL_C);
    app.set("send", "fail");
    await app.pause(300);
    await app.type(ESC, "n");
    assert.equal(app.sent().length, 1);
    assert.equal((await app.send()).text, "First line");
  });
}, 30_000);

test("clicking an inbox row keeps compose and reply drafts apart", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type(...fill, SECOND_ROW, "r", "Reply two", "\x1b[<0;10;9M\x1b[<0;10;9m");
    await app.type("r", "Reply one");
    assert.deepEqual((await app.send()).to, ["one@example.com"]);
    assert.equal(app.sent().at(-1)!.text, "Reply one");

    await app.type(SECOND_ROW, "r");
    const reply = await app.send();
    assert.deepEqual(reply.to, ["two@example.com"]);
    assert.equal(reply.text, "Reply two");

    await app.type("n");
    assert.equal((await app.send()).text, "First line");
  });
}, 30_000);

test("a refresh that changes the selection keeps the email, even mid-send", async () => {
  await withApp(async (app) => {
    await app.loadInbox("ok");
    await app.type(...fill);
    app.set("inbox", "two");
    await app.type(LOGO);
    await app.until(() => app.count("list") === 2, "a refresh");
    await app.type("!");
    app.set("send", "wait");
    await app.send();
    app.set("inbox", "ok");
    await app.type(LOGO);
    await app.until(() => app.count("list") === 3, "a refresh");
    app.set("send", "timeout");
    await app.pause(300);
    app.set("send", "ok");
    assert.equal((await app.send()).text, "First line!");
    const keys = app.log().flatMap((entry) => (entry.body ? [entry.key] : []));
    assert.equal(keys[0], keys[1]);
  });
}, 30_000);
