#!/usr/bin/env node
// Checks that every Lemma MCP tool the shipped skills name is a live
// operation in production's public OpenAPI document, and that every
// operation example passes only the keys the operation accepts, with the
// ones it requires. MCP tools and REST operations share one id, so the
// public document is the catalog. Values are checked where the document
// declares a `const` or `enum`; a GET operation's `fields`, declared as a
// comma-separated string, is not. Production is what customers' agents
// call; when it can't be read the check warns and passes, so an outage
// never blocks an unrelated change.

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const OPENAPI_URL = "https://api.uselemma.ai/openapi.json";

const FETCH_TIMEOUT_MS = 20_000;

/**
 * The first word of every operation id the catalog has used, retired ones
 * included, so a backticked name that starts with one reads as a tool.
 */
const OPERATION_VERBS = new Set([
  "batch",
  "call",
  "check",
  "correct",
  "create",
  "decide",
  "delete",
  "describe",
  "dismiss",
  "get",
  "has",
  "link",
  "list",
  "merge",
  "preview",
  "query",
  "read",
  "recalibrate",
  "regenerate",
  "reopen",
  "replace",
  "resolve",
  "review",
  "search",
  "set",
  "transition",
  "unlink",
  "update",
  "upload",
]);

/**
 * MCP tools with no REST operation: the discovery meta-tools and the
 * analytics feedback tool the server adds beside the catalog.
 */
const MCP_ONLY_TOOLS = new Set([
  "search_tools",
  "list_tools",
  "call_tool",
  "get_more_tools",
]);

const SNAKE_CASE = /^[a-z]+(?:_[a-z0-9]+)+$/;

/** A document that can't serve as the catalog, reported like an outage. */
class UnusableDocument extends Error {}

/**
 * Follows `$ref`s within `openapi` to the schema or parameter they name.
 * Every `$ref` is followed once up front, so one that names nothing, or a
 * chain of them that loops, fails here instead of reading as a schema that
 * accepts anything.
 */
function resolver(openapi) {
  const target = (ref) => {
    const found = ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((parent, key) => parent?.[key], openapi);
    if (found === undefined) {
      throw new UnusableDocument(`\`${ref}\` names nothing in the document`);
    }
    return found;
  };
  const resolve = (node) => {
    const seen = new Set();
    let current = node;
    while (current && typeof current === "object" && "$ref" in current) {
      if (seen.has(current.$ref)) {
        throw new UnusableDocument(`\`${current.$ref}\` is in a \`$ref\` loop`);
      }
      seen.add(current.$ref);
      current = target(current.$ref);
    }
    return current;
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (typeof node.$ref === "string") resolve(node);
    Object.values(node).forEach(visit);
  };
  visit(openapi);
  return resolve;
}

/**
 * Each operation's inputs as one object schema per body alternative: the
 * path and query parameters merged into the body's properties, which is
 * how the MCP tool takes them. An input matches if any alternative does.
 * Throws when the document can't serve as the catalog.
 */
export function operationsFrom(openapi) {
  if (typeof openapi?.paths !== "object" || openapi.paths === null) {
    throw new UnusableDocument("the document has no `paths`");
  }
  const resolve = resolver(openapi);
  const operations = new Map();
  for (const methods of Object.values(openapi.paths)) {
    for (const operation of Object.values(methods)) {
      if (!operation || typeof operation.operationId !== "string") continue;
      const parameters = (operation.parameters ?? []).map(resolve);
      const content = operation.requestBody
        ? resolve(operation.requestBody).content
        : undefined;
      const body = resolve(content?.["application/json"]?.schema ?? {});
      const bodies = (body.oneOf ?? body.anyOf ?? [body]).map(resolve);
      operations.set(operation.operationId, {
        oneOf: bodies.map((variant) => ({
          type: "object",
          properties: {
            ...Object.fromEntries(
              parameters.map((p) => [p.name, p.schema ?? {}]),
            ),
            ...variant.properties,
          },
          required: [
            ...parameters.filter((p) => p.required).map((p) => p.name),
            ...(variant.required ?? []),
          ],
          additionalProperties: false,
        })),
      });
    }
  }
  return { operations, resolve, names: documentNames(openapi) };
}

/**
 * Every property name and string enum or const value in the document. A
 * backticked one, such as `preview_token` or `has_error`, is a field, not a
 * tool, even when it starts with a verb.
 */
function documentNames(openapi) {
  const names = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const name of Object.keys(node.properties ?? {})) names.add(name);
    for (const value of [...(node.enum ?? []), node.const]) {
      if (typeof value === "string") names.add(value);
    }
    if (typeof node.name === "string" && "in" in node) names.add(node.name);
    Object.values(node).forEach(visit);
  };
  visit(openapi);
  return names;
}

/**
 * What is wrong with `value` against `schema`: keys the schema doesn't
 * declare, where it allows no others, keys it requires that are missing,
 * and a value outside a declared `const` or `enum`, at every depth. Scalar
 * types aren't checked: names and shapes are what go stale when the catalog
 * changes. With alternatives, the one with the fewest wrong values, then the fewest
 * problems, is reported, so a discriminator such as `kind` or `action`
 * selects the alternative it names. `wrong` counts the values outside
 * their `const` or `enum`.
 */
function keyProblems(value, schema, resolve, at) {
  const resolved = resolve(schema);
  const allowed =
    "const" in resolved ? [resolved.const] : (resolved.enum ?? null);
  if (allowed && (value === null || typeof value !== "object")) {
    return allowed.includes(value)
      ? { wrong: 0, problems: [] }
      : {
          wrong: 1,
          problems: [
            `has \`${at}\` ${JSON.stringify(value)}, not ${allowed.map((v) => JSON.stringify(v)).join(" or ")}`,
          ],
        };
  }
  const alternatives = resolved.oneOf ?? resolved.anyOf;
  if (alternatives) {
    return alternatives
      .map((alternative) => keyProblems(value, alternative, resolve, at))
      .reduce((best, next) =>
        next.wrong < best.wrong ||
        (next.wrong === best.wrong &&
          next.problems.length < best.problems.length)
          ? next
          : best,
      );
  }
  const found = { wrong: 0, problems: [] };
  const add = (result) => {
    found.wrong += result.wrong;
    found.problems.push(...result.problems);
  };
  const expectsObject = resolved.type === "object" || "properties" in resolved;
  const isObject = value !== null && typeof value === "object";
  if (expectsObject && (!isObject || Array.isArray(value))) {
    return { wrong: 1, problems: [`has \`${at}\` that isn't an object`] };
  }
  if (resolved.type === "array" && !Array.isArray(value)) {
    return { wrong: 1, problems: [`has \`${at}\` that isn't a list`] };
  }
  if (Array.isArray(value)) {
    if (resolved.items) {
      value.forEach((item, index) =>
        add(keyProblems(item, resolved.items, resolve, `${at}[${index}]`)),
      );
    }
    return found;
  }
  if (!value || typeof value !== "object" || !resolved.properties) {
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    const property = resolved.properties[key];
    const path = at ? `${at}.${key}` : key;
    if (property) add(keyProblems(child, property, resolve, path));
    else if (resolved.additionalProperties === false) {
      found.problems.push(`has no parameter \`${path}\``);
    }
  }
  for (const key of resolved.required ?? []) {
    if (!(key in value)) {
      found.problems.push(`requires \`${at ? `${at}.${key}` : key}\``);
    }
  }
  return found;
}

/**
 * The operation example in a code block that names `operation_id`, quoted
 * or not, or why it isn't one: it must be a `json` block holding exactly
 * `operation_id` and an `input` object, so no example escapes the check.
 */
function readExample(fence) {
  const text = fence.lines.join("\n");
  const invalid = {
    line: fence.line,
    invalid:
      "an operation example must be a ```json block holding only `operation_id` and an `input` object",
  };
  if (fence.language !== "json") return invalid;
  let example;
  try {
    example = JSON.parse(text);
  } catch {
    return {
      line: fence.line,
      invalid: "an operation example that isn't valid JSON",
    };
  }
  const keys = Object.keys(example ?? {}).sort().join(",");
  if (
    keys !== "input,operation_id" ||
    typeof example.operation_id !== "string" ||
    example.input === null ||
    typeof example.input !== "object" ||
    Array.isArray(example.input)
  ) {
    return invalid;
  }
  return { line: fence.line, name: example.operation_id, input: example.input };
}

/**
 * One pass over a skill file: backticked names outside code blocks that
 * `isStaleToolName` accepts, and each code block that names `operation_id`,
 * read as an operation example.
 */
function readSkill(markdown, isStaleToolName) {
  const mentions = [];
  const examples = [];
  let fence = null;
  markdown.split("\n").forEach((line, index) => {
    const opening = /^\s*(```|~~~)\s*(\S*)/.exec(line);
    if (opening && fence === null) {
      fence = {
        marker: opening[1],
        language: opening[2],
        line: index + 1,
        lines: [],
      };
      return;
    }
    if (opening && opening[1] === fence.marker) {
      if (/\boperation_id\b/.test(fence.lines.join("\n"))) {
        examples.push(readExample(fence));
      }
      fence = null;
      return;
    }
    if (fence !== null) {
      fence.lines.push(line);
      return;
    }
    for (const [, name] of line.matchAll(/(?<!`)`([^`\s]+)`(?!`)/g)) {
      if (isStaleToolName(name)) mentions.push({ name, line: index + 1 });
    }
  });
  return { mentions, examples };
}

/** What is wrong with each citation in `files`, given the live catalog. */
export function checkSkills(files, catalog) {
  const { operations, resolve, names } = catalog;
  // A name shaped like a tool that is neither live nor a document field.
  const isStaleToolName = (name) =>
    SNAKE_CASE.test(name) &&
    OPERATION_VERBS.has(name.split("_")[0]) &&
    !operations.has(name) &&
    !MCP_ONLY_TOOLS.has(name) &&
    !names.has(name);
  const missing = (name) =>
    `\`${name}\` is not an operation in ${OPENAPI_URL}`;
  const problems = [];
  for (const { path, text } of files) {
    const { mentions, examples } = readSkill(text, isStaleToolName);
    for (const { name, line } of mentions) {
      problems.push({ path, line, message: missing(name) });
    }
    for (const example of examples) {
      const { line } = example;
      if (example.invalid) {
        problems.push({ path, line, message: example.invalid });
        continue;
      }
      const operation = operations.get(example.name);
      if (!operation) {
        problems.push({ path, line, message: missing(example.name) });
        continue;
      }
      const { problems: found } = keyProblems(
        example.input,
        operation,
        resolve,
        "",
      );
      for (const problem of found) {
        problems.push({ path, line, message: `\`${example.name}\` ${problem}` });
      }
    }
  }
  return problems;
}

/**
 * Warnings for live operations whose first word isn't in `OPERATION_VERBS`.
 * Once such a tool is retired, a skill that still names it would go
 * unnoticed, so the list should grow first. A warning, not a failure: a new
 * platform operation must not block an unrelated change here.
 */
export function unlistedVerbWarnings(catalog) {
  return [...catalog.operations.keys()]
    .filter((id) => !OPERATION_VERBS.has(id.split("_")[0]))
    .map(
      (id) =>
        `::warning::Add the verb of \`${id}\` to OPERATION_VERBS in scripts/check-skill-mcp-tools.mjs.`,
    );
}

/** Every Markdown file under `directory`, as paths relative to `root`. */
async function markdownFiles(directory, root) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await markdownFiles(path, root)));
    else if (entry.name.endsWith(".md")) {
      files.push({
        path: relative(root, path),
        text: await readFile(path, "utf8"),
      });
    }
  }
  return files;
}

/**
 * The live document, or the reason it couldn't be fetched or parsed;
 * `operationsFrom` decides whether it serves as the catalog.
 */
export async function fetchOpenApi(url, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return { error: `HTTP ${response.status}` };
    return { document: await response.json() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Checks every Markdown file under `root`/skills against the document `load`
 * returns, printing each problem with `log`, and returns the exit code: 0
 * when every citation matches or the document can't be read, 1 otherwise.
 */
export async function runCheck({ load, root, log }) {
  const skip = (reason) => {
    log(
      `::warning::Skipped the skill MCP tool check: ${OPENAPI_URL} could not be read (${reason}).`,
    );
    return 0;
  };
  const loaded = await load();
  if (loaded.error) return skip(loaded.error);
  let catalog;
  try {
    catalog = operationsFrom(loaded.document);
  } catch (error) {
    if (!(error instanceof UnusableDocument)) throw error;
    return skip(error.message);
  }
  unlistedVerbWarnings(catalog).forEach(log);
  const files = await markdownFiles(join(root, "skills"), root);
  const problems = checkSkills(files, catalog);
  for (const { path, line, message } of problems) {
    log(`::error file=${path},line=${line}::${message}`);
  }
  if (problems.length > 0) {
    log(`${problems.length} skill citation(s) don't match ${OPENAPI_URL}.`);
    return 1;
  }
  log(
    `Every MCP tool the skills name is one of the ${catalog.operations.size} operations in ${OPENAPI_URL}.`,
  );
  return 0;
}

// With a path, checks against that saved copy of the document instead of
// production, as for a run without network access.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const saved = process.argv[2];
  process.exitCode = await runCheck({
    load: saved
      ? async () => ({ document: JSON.parse(await readFile(saved, "utf8")) })
      : () => fetchOpenApi(OPENAPI_URL),
    root: fileURLToPath(new URL("..", import.meta.url)),
    log: (line) => console.log(line),
  });
}
