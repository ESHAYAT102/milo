import assert from "node:assert/strict";
import test from "node:test";
import { createSendLock } from "../src/send-lock.ts";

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
