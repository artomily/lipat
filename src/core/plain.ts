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
