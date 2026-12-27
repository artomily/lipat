// Plain-data boundary helpers. Everything that enters the ledger is first copied
// into ordinary JSON-like data (getters run at most once) and then frozen.

export function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false;
  try {
    return typeof (value as { then?: unknown }).then === "function";
  } catch {
    return false;
  }
}

/**
 * Called at every agent call boundary. If the value is a Promise/thenable,
 * attach a rejection handler immediately so a later rejection can never become
 * an unhandled rejection and kill the process. Returns true when handled.
 */
export function observeThenable(value: unknown, onReject: (reason: unknown) => void): boolean {
  if (!isThenable(value)) return false;
  const safeNotify = (reason: unknown): void => {
    try {
      onReject(reason);
    } catch {
      // Logging must never create another unhandled rejection.
    }
  };
  try {
    // Attaching .then(undefined, handler) in the same tick marks the promise as handled.
    // The returned promise resolves to undefined because safeNotify never throws.
    void Promise.resolve(value).then(undefined, safeNotify);
  } catch (error) {
    safeNotify(error);
  }
  return true;
}

/** Copy any value into plain JSON-like data. Throws on cycles, functions, symbols, bigint or non-finite numbers. */
export function toPlain(value: unknown): unknown {
  const seen = new Set<unknown>();

  function copy(v: unknown): unknown {
    if (v === null) return null;
    const t = typeof v;
    if (t === "string" || t === "boolean") return v;
    if (t === "number") {
      if (!Number.isFinite(v)) throw new Error("Non-finite number is not plain data");
      return v;
    }
    if (t !== "object") throw new Error("Value is not plain data");
    if (seen.has(v)) throw new Error("Cyclic value is not plain data");
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        return v.map((item) => (item === undefined ? null : copy(item)));
      }
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as object)) {
        // Reject prototype-polluting keys instead of copying them onto the plain record.
        if (key === "__proto__" || key === "constructor" || key === "prototype") {
          throw new Error(`Forbidden key "${key}" in plain data`);
        }
        const item = (v as Record<string, unknown>)[key];
        if (item === undefined) continue;
        out[key] = copy(item);
      }
      return out;
    } finally {
      seen.delete(v);
    }
  }

  return copy(value);
}

/** Freeze an already-plain value recursively. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** Copy once into plain data, then freeze. */
export function snapshot<T>(value: T): T {
  return deepFreeze(toPlain(value) as T);
}
