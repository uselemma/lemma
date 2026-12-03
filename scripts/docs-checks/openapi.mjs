// Mintlify builds the API reference from the openapi sources in docs.json. When
// a remote one can't be fetched, mint reports missing pages and broken links,
// which read as a docs failure. Fetching the sources first lets the mint checks
// report not_run with the real reason instead.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { result } from "./result.mjs";

const TIMEOUT_MS = 30_000;

/** Every remote openapi source in a docs.json config, once each, in order. */
export function remoteApiDescriptions(config) {
  const found = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      const sources = key === "openapi" ? [value].flat() : [];
      for (const source of sources) if (typeof source === "string" && /^https?:\/\//.test(source)) found.add(source);
      visit(value);
    }
  };
  visit(config);
  return [...found];
}

/** Why a remote openapi source in `docsDir`/docs.json can't be fetched, or null when all can. */
export async function unreachableApiDescription({ docsDir, fetchImpl = fetch }) {
  let config;
  try {
    config = JSON.parse(await readFile(join(docsDir, "docs.json"), "utf8"));
  } catch (error) {
    return `docs.json unreadable: ${error.message}`;
  }
  for (const url of remoteApiDescriptions(config)) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) return `Mintlify needs ${url} to build the API reference, and it couldn't be fetched (HTTP ${response.status})`;
    } catch (error) {
      return `Mintlify needs ${url} to build the API reference, and it couldn't be fetched (${error?.message ?? error})`;
    }
  }
  return null;
}

/** `run`, unless `probe` (shared by the mint checks) says the API description is unreachable: then not_run without running. */
export function gatedOnApiDescription(check, run, probe) {
  return async () => {
    const reason = await probe();
    return reason ? result({ check, status: "not_run", checked: null, skipped: null, reasons: [reason] }) : run();
  };
}
