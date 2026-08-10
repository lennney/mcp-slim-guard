/** Locale-independent ordering for protocol-visible deterministic output. */
export function compareStableText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function canonicalize(value: unknown, ancestors: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined;
  if (typeof value === "bigint") throw new TypeError("Catalog metadata must be JSON serializable");
  if (typeof value !== "object") return value;

  if (ancestors.has(value)) throw new TypeError("Catalog metadata must not contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => canonicalize(entry, ancestors) ?? null);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Catalog metadata must contain only JSON objects and arrays");
    }

    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStableText)) {
      const normalized = canonicalize((value as Record<string, unknown>)[key], ancestors);
      if (normalized !== undefined) output[key] = normalized;
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(canonicalize(value, new WeakSet<object>()));
  if (serialized === undefined) throw new TypeError("Catalog metadata must have a JSON representation");
  return serialized;
}

function freezeDeep<T>(value: T, visited: WeakSet<object>): T {
  if (value === null || typeof value !== "object" || visited.has(value)) return value;
  visited.add(value);
  for (const nested of Object.values(value as Record<string, unknown>)) freezeDeep(nested, visited);
  return Object.freeze(value);
}

/** Take an immutable snapshot before catalog metadata enters the projection Kernel. */
export function immutableClone<T>(value: T): T {
  return freezeDeep(structuredClone(value), new WeakSet<object>());
}
