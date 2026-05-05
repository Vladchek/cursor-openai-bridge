export function createConversationState() {
  const previousResponseIds = new Map();
  const ttlMs = 60 * 60 * 1000;
  const maxEntries = 512;

  function nowMs() {
    return Date.now();
  }

  function isExpired(entry, ts) {
    if (!entry) return true;
    if (!Number.isFinite(entry.updatedAt)) return true;
    return ts - entry.updatedAt > ttlMs;
  }

  function touch(key, entry) {
    previousResponseIds.delete(key);
    previousResponseIds.set(key, entry);
  }

  function evictIfNeeded() {
    while (previousResponseIds.size > maxEntries) {
      const oldestKey = previousResponseIds.keys().next().value;
      if (!oldestKey) break;
      previousResponseIds.delete(oldestKey);
    }
  }

  function getPreviousResponseId(key) {
    if (typeof key !== "string" || !key) return undefined;
    const entry = previousResponseIds.get(key);
    const ts = nowMs();
    if (isExpired(entry, ts)) {
      previousResponseIds.delete(key);
      return undefined;
    }
    const next = { ...entry, lastSeenAt: ts };
    touch(key, next);
    return next.responseId;
  }

  function setPreviousResponseId(key, responseId) {
    if (typeof key !== "string" || !key) return false;
    if (typeof responseId !== "string" || !responseId) return false;
    const ts = nowMs();
    touch(key, { responseId, updatedAt: ts, lastSeenAt: ts });
    evictIfNeeded();
    return true;
  }

  function clear(key) {
    if (typeof key !== "string" || !key) return false;
    return previousResponseIds.delete(key);
  }

  return {
    clear,
    getPreviousResponseId,
    setPreviousResponseId,
  };
}
