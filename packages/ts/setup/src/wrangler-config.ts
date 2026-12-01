import { parse as parseToml } from "smol-toml";

import { isRecord } from "./shared.js";

/**
 * What setup reads from a Wrangler config. A config it can't parse reads as
 * none of these, so a note that depends on one is never wrong, only missing;
 * wrangler itself refuses such a config.
 */
export type WranglerConfig = {
  /** A Pages project, whose secrets go through `wrangler pages secret put`. */
  pages: boolean;
  /**
   * `secrets` is declared at the top level or in an environment: wrangler
   * then drops a local-file key that `secrets.required` doesn't list (and,
   * from 4.107.1, that `vars` doesn't set), and lets the shell's environment
   * win over `.env`.
   */
  declaresSecrets: boolean;
  /** The names set under `vars`, at the top level or in an environment. */
  varNames: ReadonlySet<string>;
  /** The named environments, which `--env <name>` selects. */
  environments: readonly string[];
};

/** The end of the JSON string starting at `start`, past its closing quote. */
function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length && text[index] !== '"') {
    index += text[index] === "\\" ? 2 : 1;
  }
  return index + 1;
}

/**
 * JSONC as JSON: a leading byte order mark, comments, and trailing commas
 * dropped, strings kept. A comma is held until the next token shows whether
 * it closes an object or array, so one pass decides every comma.
 */
function jsoncToJson(text: string): string {
  let json = "";
  let heldComma = false;
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end;
      continue;
    }
    if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    if (/\s/.test(char)) {
      json += char;
      index += 1;
      continue;
    }
    if (heldComma && char !== "}" && char !== "]") json += ",";
    heldComma = char === ",";
    if (char === '"') {
      const end = stringEnd(text, index);
      json += text.slice(index, end);
      index = end;
    } else {
      if (!heldComma) json += char;
      index += 1;
    }
  }
  return json;
}

function parseConfig(name: string, text: string): unknown {
  try {
    return name.endsWith(".toml")
      ? parseToml(text)
      : JSON.parse(jsoncToJson(text));
  } catch {
    return null;
  }
}

/** Reads `text`, the Wrangler config named `name`, or null when unreadable. */
export function readWranglerConfig(
  name: string,
  text: string | null,
): WranglerConfig {
  const config = text === null ? null : parseConfig(name, text);
  if (!isRecord(config)) {
    return {
      pages: false,
      declaresSecrets: false,
      varNames: new Set(),
      environments: [],
    };
  }
  const named = isRecord(config.env) ? config.env : {};
  const tables = [config, ...Object.values(named)].filter(isRecord);
  return {
    pages: "pages_build_output_dir" in config,
    declaresSecrets: tables.some((table) => "secrets" in table),
    varNames: new Set(
      tables.flatMap((table) =>
        isRecord(table.vars) ? Object.keys(table.vars) : [],
      ),
    ),
    environments: Object.keys(named).filter((name) => isRecord(named[name])),
  };
}
