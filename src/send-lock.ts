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
