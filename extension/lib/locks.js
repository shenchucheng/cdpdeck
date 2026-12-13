export function createLockManager() {
  const chains = new Map();

  async function withLock(key, fn) {
    const prev = chains.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    chains.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (chains.get(key) === tail) {
        chains.delete(key);
      }
    }
  }

  return { withLock };
}
