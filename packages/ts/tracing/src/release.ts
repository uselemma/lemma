export const RELEASE_MAX_LENGTH = 200;
export const ENVIRONMENT_MAX_LENGTH = 64;
export const TAGS_MAX_ITEMS = 32;
export const TAG_MAX_LENGTH = 64;

const CONTROL_CHARS = /[\n\t\r]/;

function normalizeBoundedSingleLine(
  value: unknown,
  maxLength: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) return undefined;
  if (CONTROL_CHARS.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Trim; drop empty; reject newlines/tabs/CR; cap at 200 chars.
 * Invalid input is unreleased (`undefined`). Does not guess a git SHA.
 */
export function normalizeRelease(value: unknown): string | undefined {
  return normalizeBoundedSingleLine(value, RELEASE_MAX_LENGTH);
}

/**
 * Trim; drop empty; reject newlines/tabs/CR; cap at 64 chars.
 */
export function normalizeEnvironment(value: unknown): string | undefined {
  return normalizeBoundedSingleLine(value, ENVIRONMENT_MAX_LENGTH);
}

/**
 * Normalize flat filter tags: trimmed non-empty single-line strings <= 64 chars,
 * deduplicated in order, capped at 32 items. Returns undefined when empty.
 */
export function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    const tag = normalizeBoundedSingleLine(entry, TAG_MAX_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= TAGS_MAX_ITEMS) break;
  }
  return result.length > 0 ? result : undefined;
}
