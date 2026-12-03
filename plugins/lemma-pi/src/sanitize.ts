const SENSITIVE_KEY =
  /(^|[-_.])(authorization|cookie|password|passwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token)($|[-_.])/i;
const SAFE_METRIC_KEY = /(^|[._])time_to_first_token_ms$/i;
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(["']?(?:authorization|cookie|password|passwd|secret|token|api[-_]?key|access[-_]?token|refresh[-_]?token)["']?\s*[:=]\s*)(?:Bearer\s+[^\s,;}\]]+|"[^"]*"|'[^']*'|[^\s,;}\]]+)`,
  "gi",
);
const BEARER_TOKEN = /\bBearer\s+[^\s,;}\]]+/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(SECRET_ASSIGNMENT, "$1[REDACTED]")
      .replace(BEARER_TOKEN, "Bearer [REDACTED]");
  }
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) =>
      SENSITIVE_KEY.test(key) && !SAFE_METRIC_KEY.test(key)
        ? []
        : [[key, sanitizeValue(entry)]],
    ),
  );
}

export function sanitizeRecord(
  value: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return sanitizeValue(value) as Record<string, unknown>;
}
