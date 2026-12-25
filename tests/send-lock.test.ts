import assert from "node:assert/strict";
import test from "node:test";
import {
  createIdempotencyKeys,
  createSendLock,
  isDefiniteRejection,
  sendTimeoutMs,
} from "../src/send-lock.ts";

test("a second send cannot start while the first is pending", async () => {
  const lock = createSendLock();
  const { promise, reject } = Promise.withResolvers<void>();
  let requests = 0;

  async function send() {
    const release = lock.tryAcquire();
    if (!release) return;
    try {
      requests += 1;
      await promise;
    } finally {
      release();
    }
  }

  const first = send();
  await send();
  assert.equal(requests, 1);
  assert.equal(lock.isSending(), true);

  const failed = assert.rejects(first, /offline/);
  reject(new Error("offline"));
  await failed;
  assert.equal(lock.isSending(), false);
  assert.ok(lock.tryAcquire());
});

test("a retry reuses its key until the outcome is known", () => {
  const keys = createIdempotencyKeys();
  const first = keys.keyFor("hello");

  assert.equal(keys.keyFor("hello"), first);
  assert.notEqual(keys.keyFor("hello, edited"), first);
  assert.equal(keys.keyFor("hello"), first);

  keys.settle("hello");
  assert.notEqual(keys.keyFor("hello"), first);
});

test("only clear refusals count as not sent", () => {
  assert.deepEqual(
    [401, 422, 429, 408, 409, 500, 503].filter(isDefiniteRejection),
    [401, 422, 429],
  );
});

test("the send timeout grows with the upload", () => {
  assert.equal(sendTimeoutMs(0), 30_000);
  assert.ok(sendTimeoutMs(50_000_000) > 10 * 60_000);
});
