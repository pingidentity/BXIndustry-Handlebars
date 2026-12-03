/**
 * Minimal in-memory store with per-entry TTL. Used for both login transactions and sessions.
 * Everything is lost on restart, which is fine for a demo. To persist (e.g. Redis) implement the
 * same get/set/delete interface and swap it in routes/pi-flow.js.
 */
export function createStore() {
  const entries = new Map();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  }, 60 * 1000);
  sweep.unref();

  return {
    get(key) {
      if (!key) return undefined;
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, ttlSeconds) {
      entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    },
    delete(key) {
      entries.delete(key);
    },
  };
}
