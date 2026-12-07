/**
 * JSON text for trace content. A value `JSON.stringify` rejects (a BigInt, a
 * reference cycle, or an object whose `toJSON` or getter throws) becomes
 * `"[unserializable: <type>]"`, so one bad value never drops the trace.
 * Binary data (a Buffer, typed array, DataView, ArrayBuffer,
 * SharedArrayBuffer or Blob) becomes `"[binary <n> bytes]"`, and a string
 * longer than {@link TRACE_STRING_MAX_LENGTH} is cut short. Every other
 * value serializes as `JSON.stringify` writes it.
 */
export function stringifyTraceJson(value: unknown): string | undefined {
  return JSON.stringify(toJsonSafe(value, "", [], true));
}

/**
 * The plain JSON data {@link stringifyTraceJson} writes for `value`, before
 * strings are cut short: a copy built from it and serialized later is cut
 * short once, so its `…[truncated N chars]` counts the original length.
 * @internal
 */
export function traceJsonData(value: unknown): unknown {
  return toJsonSafe(value, "", [], false);
}

/**
 * Longest string value a trace sends, in UTF-16 code units (`string.length`).
 * A longer one keeps its start and ends with `…[truncated N chars]`, so one
 * huge field can't push a trace past ingest's size limit.
 */
export const TRACE_STRING_MAX_LENGTH = 65_536;

function capString(value: string): string {
  if (value.length <= TRACE_STRING_MAX_LENGTH) return value;
  let end = TRACE_STRING_MAX_LENGTH;
  // Never ends on the first half of a surrogate pair.
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…[truncated ${value.length - end} chars]`;
}

function unserializable(value: unknown): string {
  return `[unserializable: ${typeName(value)}]`;
}

function typeName(value: unknown): string {
  try {
    const name = (value as { constructor?: { name?: unknown } }).constructor
      ?.name;
    return typeof name === "string" && name ? name : "Object";
  } catch {
    return "Object";
  }
}

/**
 * The byte count of binary data, or undefined for any other value. The tag
 * check also covers ArrayBuffers from another realm.
 */
function binaryByteLength(value: unknown): number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
    const { byteLength } = value as { byteLength?: unknown };
    if (typeof byteLength === "number") return byteLength;
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.size;
  return undefined;
}

/**
 * `value` as plain JSON data, with each rejected value replaced, so the
 * final `JSON.stringify` runs no user code.
 */
function toJsonSafe(
  value: unknown,
  key: string,
  ancestors: object[],
  capStrings: boolean,
): unknown {
  let json: unknown;
  try {
    json = toJsonValue(value, key, capStrings);
  } catch {
    return unserializable(value);
  }
  if (typeof json === "bigint") return unserializable(json);
  if (typeof json === "function" || typeof json === "symbol") return undefined;
  if (json === null || typeof json !== "object") return json;
  if (ancestors.includes(json)) return unserializable(json);
  ancestors.push(json);
  try {
    return childrenToJsonSafe(json, ancestors, capStrings);
  } catch {
    return unserializable(json);
  } finally {
    ancestors.pop();
  }
}

/**
 * What `JSON.stringify` writes in place of `value`: the result of its
 * `toJSON(key)`, and a boxed primitive's own value, each through
 * {@link compactLeaf}. Binary data is also checked before `toJSON`: Buffer's
 * toJSON would expand every byte into a number array.
 */
function toJsonValue(
  value: unknown,
  key: string,
  capStrings: boolean,
): unknown {
  if (
    value === null ||
    (typeof value !== "object" &&
      typeof value !== "function" &&
      typeof value !== "bigint")
  ) {
    return compactLeaf(value, capStrings);
  }
  if (binaryByteLength(value) !== undefined) {
    return compactLeaf(value, capStrings);
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  const json = typeof toJSON === "function" ? toJSON.call(value, key) : value;
  const unboxed =
    json instanceof Number ||
    json instanceof String ||
    json instanceof Boolean ||
    json instanceof BigInt
      ? json.valueOf()
      : json;
  return compactLeaf(unboxed, capStrings);
}

/**
 * A string, capped when `capStrings` is set, or binary data as its size; any
 * other value unchanged.
 */
function compactLeaf(value: unknown, capStrings: boolean): unknown {
  if (typeof value === "string") {
    return capStrings ? capString(value) : value;
  }
  const bytes = binaryByteLength(value);
  return bytes === undefined ? value : `[binary ${bytes} bytes]`;
}

function childrenToJsonSafe(
  json: object,
  ancestors: object[],
  capStrings: boolean,
): unknown {
  if (Array.isArray(json)) {
    const items: unknown[] = [];
    for (let index = 0; index < json.length; index += 1) {
      items.push(toJsonSafe(json[index], String(index), ancestors, capStrings));
    }
    return items;
  }
  // No prototype, so an own "__proto__" key stays a plain property.
  const result: Record<string, unknown> = Object.create(null);
  for (const name of Object.keys(json)) {
    result[name] = toJsonSafe(
      (json as Record<string, unknown>)[name],
      name,
      ancestors,
      capStrings,
    );
  }
  return result;
}
