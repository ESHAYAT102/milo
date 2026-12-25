import { createHash, randomUUID } from "node:crypto";

export function createSendLock() {
  let sending = false;

  return {
    tryAcquire() {
      if (sending) return null;
      sending = true;
      return () => {
        sending = false;
      };
    },
    isSending: () => sending,
  };
}

/**
 * Reuses the idempotency key when the same email is sent again after a failure
 * with an unknown outcome (timeout, dropped connection), so Resend can tell the
 * retry from a new email.
 */
export function createIdempotencyKeys() {
  const keys = new Map<string, string>();
  const fingerprint = (body: string) =>
    createHash("sha256").update(body).digest("hex");

  return {
    keyFor(body: string): string {
      const id = fingerprint(body);
      const key = keys.get(id) ?? randomUUID();
      keys.set(id, key);
      return key;
    },
    /** Call once the outcome is known: the next identical email is a new one. */
    settle(body: string): void {
      keys.delete(fingerprint(body));
    },
  };
}

/** The API definitely refused the email, so it was not sent. */
export function isDefiniteRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

/** Allows slow uploads (about 50 KB/s) but never waits forever. */
export function sendTimeoutMs(bodyLength: number): number {
  return 30_000 + Math.ceil(bodyLength / 50);
}
