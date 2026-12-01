import { isRecord } from "./shared.js";

/** A TOML table header, `[name]` or an array table's `[[name]]`. */
const TOML_TABLE = /^\s*\[\[?([^\]]*)\]\]?\s*(#.*)?$/;
/** A bare or quoted key at the start of a line, before `=`. */
const TOML_KEY = /^\s*("?)([\w-]+)\1\s*=/;
/** `vars.NAME = …`, a dotted key in any table. */
const TOML_DOTTED_VAR = /^\s*vars\s*\.\s*("?)([\w-]+)\1\s*=/;
/** `vars = { NAME = …, … }`, an inline table on one line. */
const TOML_INLINE_VARS = /^\s*vars\s*=\s*\{(.*)\}/;

/** Whether a table header names `vars` or `env.<name>.vars`. */
function isVarsTable(header: string): boolean {
  return /^(env\.[^.]+\.)?vars$/.test(header.replace(/[\s"]/g, ""));
}

/**
 * The keys a `wrangler.toml` sets under `vars`, in any form TOML allows on
 * one line.
 */
function tomlVarNames(config: string): Set<string> {
  const names = new Set<string>();
  let inVars = false;
  for (const line of config.split(/\r?\n/)) {
    const table = TOML_TABLE.exec(line);
    if (table) {
      inVars = isVarsTable(table[1] ?? "");
      continue;
    }
    const key = inVars ? TOML_KEY.exec(line) : TOML_DOTTED_VAR.exec(line);
    if (key?.[2]) {
      names.add(key[2]);
      continue;
    }
    const inline = TOML_INLINE_VARS.exec(line);
    for (const [, , name] of inline?.[1]?.matchAll(
      /(?:^|,)\s*("?)([\w-]+)\1\s*=/g,
    ) ?? []) {
      if (name) names.add(name);
    }
  }
  return names;
}

/** The end of the JSON string starting at `start`, past its closing quote. */
function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== '"') {
    index += text[index] === "\\" ? 2 : 1;
  }
  return index + 1;
}

/** A comma's rest of text when only comments and space precede `}` or `]`. */
const TRAILING = /^\s*(\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*[}\]]/;

/** JSONC as JSON: comments and trailing commas dropped, strings kept. */
function jsoncToJson(text: string): string {
  let json = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] === '"') {
      const end = stringEnd(text, index);
      json += text.slice(index, end);
      index = end;
    } else if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (text[index] === ",") {
      if (!TRAILING.test(text.slice(index + 1))) json += ",";
      index += 1;
    } else {
      json += text[index];
      index += 1;
    }
  }
  return json;
}

/** The keys a `wrangler.json` or `wrangler.jsonc` sets under `vars`. */
function jsoncVarNames(config: string): Set<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsoncToJson(config));
  } catch {
    return new Set();
  }
  if (!isRecord(parsed)) return new Set();
  const tables = [
    parsed,
    ...(isRecord(parsed.env) ? Object.values(parsed.env) : []),
  ];
  return new Set(
    tables.flatMap((table) =>
      isRecord(table) && isRecord(table.vars) ? Object.keys(table.vars) : [],
    ),
  );
}

/**
 * The names a Wrangler config sets under `vars`, at the top level or in an
 * `env.<name>` table. A config it can't read sets none, so a warning that
 * depends on it is never wrong, only missing.
 */
export function plainVarNames(configName: string, config: string): Set<string> {
  return configName.endsWith(".toml")
    ? tomlVarNames(config)
    : jsoncVarNames(config);
}
