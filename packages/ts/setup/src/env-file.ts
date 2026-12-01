import { basename, dirname } from "node:path";

import { DEFAULT_API_URL, type LemmaApiUrl } from "./api.js";
import type { RunCommand } from "./command.js";
import { failureReason } from "./errors.js";
import {
  inspectFile,
  othersCanRead,
  othersCanReadWarning,
  PRIVATE_FILE_MODE,
  writeFileAtomic,
  writePrivateFile,
  type NotEditableWhy,
} from "./files.js";
import { isGitIgnored, isGitTracked } from "./git.js";
import type { Placement } from "./placement.js";
import { isUuid, lineEnding, listed } from "./shared.js";
import { shownCommandIn } from "./shell.js";

export const API_KEY_VARIABLE = "LEMMA_API_KEY";
export const PROJECT_ID_VARIABLE = "LEMMA_PROJECT_ID";
export const BASE_URL_VARIABLE = "LEMMA_BASE_URL";

/** Variables to set in an env file; null removes the variable. */
type EnvValues = Readonly<Record<string, string | null>>;

/** What setup writes for the app, decided once from the API it runs against. */
export type AppEnv = {
  /**
   * The value that points the app at that API: `LEMMA_BASE_URL` for an API
   * other than production, and null for production, which both SDKs default
   * to. Null removes a leftover `LEMMA_BASE_URL`, so a production key never
   * goes to another API.
   */
  apiValues: EnvValues;
  /** Every variable setup writes for the app, in file order. */
  variables: readonly string[];
};

export function appEnvFor(apiUrl: LemmaApiUrl): AppEnv {
  const baseUrl = apiUrl === DEFAULT_API_URL ? null : apiUrl;
  return {
    apiValues: { [BASE_URL_VARIABLE]: baseUrl },
    variables:
      baseUrl === null
        ? [API_KEY_VARIABLE, PROJECT_ID_VARIABLE]
        : [API_KEY_VARIABLE, PROJECT_ID_VARIABLE, BASE_URL_VARIABLE],
  };
}

/** What the app needs beside its ingest key: the project and API values. */
function besideKeyValues(projectId: string, appEnv: AppEnv): EnvValues {
  return { [PROJECT_ID_VARIABLE]: projectId, ...appEnv.apiValues };
}

/** The variables `besideKeyValues` sets, as `NAME=value` assignments. */
export function assignmentsBesideKey(
  projectId: string,
  appEnv: AppEnv,
): string[] {
  return setEntries(besideKeyValues(projectId, appEnv)).map(
    ([name, value]) => `${name}=${value}`,
  );
}

/** The variables `values` sets, as opposed to removes. */
function setEntries(values: EnvValues): [string, string][] {
  return Object.entries(values).flatMap(([name, value]) =>
    value === null ? [] : [[name, value]],
  );
}

/**
 * Whether `assignments` gives `name` a value. An empty assignment doesn't
 * count: both SDKs treat it as unset.
 */
function assignsValue(
  assignments: ReadonlyMap<string, readonly string[]>,
  name: string,
): boolean {
  return (assignments.get(name) ?? []).some((value) => value.trim() !== "");
}

/**
 * The variables `values` removes that `assignments` gives a value, so setup
 * neither removes nor reports an empty one.
 */
export function leftovers(
  values: EnvValues,
  assignments: ReadonlyMap<string, readonly string[]>,
): string[] {
  return Object.keys(values).filter(
    (name) => values[name] === null && assignsValue(assignments, name),
  );
}

/** Everything setup writes for the app with a new ingest key. */
function newKeyValues(input: {
  apiKey: string;
  projectId: string;
  appEnv: AppEnv;
}): EnvValues {
  return {
    [API_KEY_VARIABLE]: input.apiKey,
    ...besideKeyValues(input.projectId, input.appEnv),
  };
}

/** `.env.example` holds placeholders only and is meant to be committed. */
const NEW_EXAMPLE_FILE_MODE = 0o644;

const ASSIGNMENT =
  /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*?)\s*$/;

function unquoted(raw: string): string {
  const quote = raw[0];
  if ((quote === '"' || quote === "'") && raw.length >= 2) {
    const end = raw.indexOf(quote, 1);
    if (end > 0) return raw.slice(1, end);
  }
  const comment = raw.search(/\s#/);
  return (comment === -1 ? raw : raw.slice(0, comment)).trim();
}

/** Every value assigned to each variable, in file order. */
export function parseEnvAssignments(contents: string): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const line of contents.split(/\r?\n/)) {
    const match = ASSIGNMENT.exec(line);
    if (!match) continue;
    const [, , , name, raw] = match;
    values.set(name, [...(values.get(name) ?? []), unquoted(raw)]);
  }
  return values;
}

/**
 * The one value `name` has in the file, or null when it is missing, empty,
 * or assigned conflicting values (dotenv loaders disagree on which wins).
 */
export function singleValue(
  assignments: ReadonlyMap<string, readonly string[]>,
  name: string,
): string | null {
  const distinct = new Set(assignments.get(name) ?? []);
  if (distinct.size !== 1) return null;
  const [value] = distinct;
  return value ? value : null;
}

/**
 * Sets each variable in place, keeping every other line, its `export`
 * prefix, and the file's line endings; appends the variables it lacks and
 * drops every assignment of a variable whose value is null.
 */
export function upsertEnvContents(contents: string, values: EnvValues): string {
  const eol = lineEnding(contents);
  const seen = new Set<string>();
  const lines = contents === "" ? [] : contents.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const updated = lines.flatMap((line) => {
    const match = ASSIGNMENT.exec(line);
    if (!match) return [line];
    const [, indent, exported = "", name] = match;
    if (!(name in values)) return [line];
    seen.add(name);
    const value = values[name];
    return value === null ? [] : [`${indent}${exported}${name}=${value}`];
  });
  for (const [name, value] of setEntries(values)) {
    if (!seen.has(name)) updated.push(`${name}=${value}`);
  }
  return `${updated.join(eol)}${eol}`;
}

/** Appends `NAME=` for each variable the file does not mention yet. */
export function addPlaceholders(
  contents: string,
  names: readonly string[],
): { contents: string; added: string[] } {
  const present = parseEnvAssignments(contents);
  const added = names.filter((name) => !present.has(name));
  if (added.length === 0) return { contents, added };
  return {
    contents: upsertEnvContents(
      contents,
      Object.fromEntries(added.map((name) => [name, ""])),
    ),
    added,
  };
}

/** The key the env file already holds, read once when setup plans. */
export type ExistingIngestKey =
  | { kind: "none" }
  /** A key without a usable `LEMMA_PROJECT_ID` to check it against. */
  | { kind: "unusable" }
  | { kind: "key"; apiKey: string; projectId: string };

function existingIngestKey(
  assignments: ReadonlyMap<string, readonly string[]>,
): ExistingIngestKey {
  const apiKey = singleValue(assignments, API_KEY_VARIABLE);
  if (!apiKey) return { kind: "none" };
  const projectId = singleValue(assignments, PROJECT_ID_VARIABLE);
  return isUuid(projectId)
    ? { kind: "key", apiKey, projectId }
    : { kind: "unusable" };
}

/**
 * Why setup does not write the env file. `reason` is a clause: the line
 * that prints it adds the file's prefix and the period. `advice` is one or
 * two sentences that follow the note before approval and the line naming
 * the saved file.
 */
type NotWritten = { reason: string; advice: string | null };

/** The env file as setup sees it: a file it may write (or create), or not. */
type EnvFile =
  | ({ kind: "not-editable" } & NotWritten)
  | { kind: "editable"; contents: string | null; mode: number | null };

/**
 * The one reader of the env file, for planning and for writing. A file git
 * tracks is not editable: whatever `.gitignore` says, it stays in every
 * commit.
 */
async function readEnvFile(path: string, run: RunCommand): Promise<EnvFile> {
  const state = await inspectFile(path);
  if (state.kind === "not-editable") return notEditable(path, state.why, null);
  if ((await isGitTracked(path, run)) === true) {
    const holdsKey =
      state.kind === "file" &&
      assignsValue(parseEnvAssignments(state.contents), API_KEY_VARIABLE);
    return notEditable(path, "is tracked by git", untrackAdvice(path, holdsKey));
  }
  return state.kind === "missing"
    ? { kind: "editable", contents: null, mode: null }
    : { kind: "editable", contents: state.contents, mode: state.mode };
}

function notEditable(
  path: string,
  why: NotEditableWhy | "is tracked by git",
  advice: string | null,
): Extract<EnvFile, { kind: "not-editable" }> {
  return {
    kind: "not-editable",
    reason: `${path} ${why}, so setup does not write it`,
    advice,
  };
}

/**
 * What to do about an env file git tracks before the new key goes into it:
 * `git rm --cached` untracks a file, `.gitignore` alone never does, and
 * neither removes a key the file already holds from git history.
 */
function untrackAdvice(path: string, holdsKey: boolean): string {
  const untrack = `Add ${basename(path)} to .gitignore and run \`${shownCommandIn(dirname(path), "git", ["rm", "--cached", basename(path)])}\` so git stops tracking it, before the new key goes into it.`;
  return holdsKey
    ? `${untrack} In your organization settings, under Developer → API keys, revoke the ${API_KEY_VARIABLE} already in ${basename(path)}, in case it was pushed.`
    : untrack;
}

/**
 * What every target carries: the env file, `.env` or the file the app's
 * runtime loads in its place, the key it already holds, read once at
 * planning, and the private file the key goes to, which is the plan for a
 * private target and the fallback otherwise.
 */
type EnvTargetBase = {
  path: string;
  existing: ExistingIngestKey;
  fallbackPath: string;
  /**
   * What the env file assigned when setup planned, so a removal that cannot be
   * written later is still reported. Empty for a private target.
   */
  assignments: ReadonlyMap<string, readonly string[]>;
};

type EnvFileTarget = EnvTargetBase & { kind: "env-file" };

/** A key announced, before approval, to go to its private file. */
type PrivateTarget = { kind: "private" } & NotWritten;

/**
 * Where the app's ingest key goes, decided before the handshake starts.
 * The env file is never written through a symlink, over something that is not
 * a file, or while git tracks it; then the key goes to its private file,
 * announced up front.
 */
export type EnvTarget = EnvFileTarget | (EnvTargetBase & PrivateTarget);

/** A target setup writes the ingest key into. */
export type PlaceableEnvTarget = Exclude<EnvTarget, PrivateTarget>;

/** The env file's name, which starts every line about it. */
export function envFileName(target: EnvTarget): string {
  return basename(target.path);
}

export async function planEnvTarget(
  path: string,
  fallbackPath: string,
  run: RunCommand,
): Promise<EnvTarget> {
  const file = await readEnvFile(path, run);
  if (file.kind === "not-editable") {
    // Setup doesn't use this env file: it reuses no key and writes nothing.
    return {
      kind: "private",
      path,
      reason: file.reason,
      advice: file.advice,
      existing: { kind: "none" },
      assignments: new Map(),
      fallbackPath,
    };
  }
  const assignments = parseEnvAssignments(file.contents ?? "");
  return {
    kind: "env-file",
    path,
    existing: existingIngestKey(assignments),
    assignments,
    fallbackPath,
  };
}

/** The line announcing, before approval, that the key will go to its private file. */
export function plannedEnvNote(
  target: EnvTarget,
  appEnv: AppEnv,
): string | null {
  return target.kind === "private"
    ? withAdvice(
        `${envFileName(target)}: ${target.reason}. After approval, setup saves ${listed(appEnv.variables)} to ${target.fallbackPath} (readable only by you) instead.`,
        target.advice,
      )
    : null;
}

function withAdvice(line: string, advice: string | null): string {
  return advice === null ? line : `${line} ${advice}`;
}

async function gitIgnoreWarning(
  target: EnvTarget,
  run: RunCommand,
): Promise<string[]> {
  const file = envFileName(target);
  return (await isGitIgnored(target.path, run)) === false
    ? [
        `Warning: git does not ignore ${file}. Add ${file} to .gitignore before you commit, so the key stays out of the repository.`,
      ]
    : [];
}

/** The outcome of setting variables in the env file. */
type EnvWrite =
  | {
      written: true;
      result: "created" | "updated" | "unchanged";
      /** The leftovers the file had, now removed. */
      removed: string[];
      mode: number | null;
    }
  | ({ written: false } & NotWritten);

/**
 * The one writer of the env file: sets and removes `values` in place,
 * owner-only when it creates the file. A file that already matches is left
 * as it is.
 */
async function upsertEnvFile(
  path: string,
  values: EnvValues,
  run: RunCommand,
): Promise<EnvWrite> {
  try {
    const file = await readEnvFile(path, run);
    if (file.kind === "not-editable") {
      return {
        written: false,
        reason: file.reason,
        advice: file.advice,
      };
    }
    const assignments = parseEnvAssignments(file.contents ?? "");
    const removed = leftovers(values, assignments);
    const sets = setEntries(values);
    const changed =
      removed.length > 0 ||
      sets.some(([name, value]) => singleValue(assignments, name) !== value);
    if (!changed) {
      return { written: true, result: "unchanged", removed, mode: file.mode };
    }
    // Only the leftovers are removed, so an empty assignment stays as it is.
    const applied: EnvValues = Object.fromEntries([
      ...sets,
      ...removed.map((name) => [name, null] as const),
    ]);
    await writeFileAtomic(
      path,
      upsertEnvContents(file.contents ?? "", applied),
      file.mode ?? PRIVATE_FILE_MODE,
    );
    return {
      written: true,
      result: file.contents === null ? "created" : "updated",
      removed,
      mode: file.mode,
    };
  } catch (error) {
    return {
      written: false,
      reason: `setup could not write ${path} (${failureReason(error)})`,
      advice: null,
    };
  }
}

/**
 * Where the ingest key was placed, or why not, with the advice that goes
 * with the reason when the reason is one the user can act on.
 */
export type IngestPlacement =
  | Extract<Placement, { placed: true }>
  | ({ placed: false } & NotWritten);

/**
 * Writes the new ingest key, its project, and the app's API values to the
 * env file in one write, with a warning when others can read the file or
 * git does not ignore it.
 */
export async function placeIngestKey(input: {
  target: PlaceableEnvTarget;
  projectId: string;
  apiKey: string;
  appEnv: AppEnv;
  run: RunCommand;
}): Promise<IngestPlacement> {
  const { target } = input;
  const file = envFileName(target);
  const write = await upsertEnvFile(
    target.path,
    newKeyValues(input),
    input.run,
  );
  if (!write.written) {
    return { placed: false, reason: write.reason, advice: write.advice };
  }
  const variables = listed(input.appEnv.variables);
  return {
    placed: true,
    lines: [
      write.result === "created"
        ? `${file}: created with ${variables}, readable only by you.`
        : `${file}: set ${variables}.`,
      ...removedLines(file, write.removed),
      ...(write.mode !== null && othersCanRead(write.mode)
        ? [othersCanReadWarning(target.path, write.mode, "the ingest key")]
        : []),
      ...(await gitIgnoreWarning(target, input.run)),
    ],
  };
}

/** The line saying which leftover variables setup removed from the file. */
function removedLines(file: string, removed: readonly string[]): string[] {
  return removed.length === 0
    ? []
    : [
        `${file}: removed ${listed(removed)}, so the app sends traces to production.`,
      ];
}

/**
 * Writes the app's API values beside a kept key. Incomplete when a value the
 * app needs, or the removal of a leftover one, could not be written; the
 * line then says what to change by hand. What the env file holds is read when
 * setup plans, and a private target records nothing to remove.
 */
async function writeKeptApiValues(
  target: EnvTarget,
  appEnv: AppEnv,
  run: RunCommand,
): Promise<{ complete: boolean; lines: string[] }> {
  const file = envFileName(target);
  const needed = setEntries(appEnv.apiValues);
  const write: EnvWrite =
    target.kind === "private"
      ? { written: false, reason: target.reason, advice: target.advice }
      : await upsertEnvFile(target.path, appEnv.apiValues, run);
  if (!write.written) {
    const add = needed.map(([name, value]) => `${name}=${value}`);
    const remove = leftovers(appEnv.apiValues, target.assignments);
    const changes = [
      ...(add.length > 0
        ? [`Add ${listed(add)} where the app loads its environment`]
        : []),
      ...(remove.length > 0
        ? [`Remove ${listed(remove)} from ${file}`]
        : []),
    ];
    return {
      complete: changes.length === 0,
      lines:
        changes.length === 0
          ? []
          : [
              `${file}: ${write.reason}. ${changes.join("; ")}, so the kept key reaches the API it belongs to.`,
            ],
    };
  }
  return {
    complete: true,
    lines: [
      ...(write.result !== "unchanged" && needed.length > 0
        ? [`${file}: set ${listed(needed.map(([name]) => name))}.`]
        : []),
      ...removedLines(file, write.removed),
    ],
  };
}

/**
 * Keeps the key the env file holds and sets the app's API values beside it,
 * since that key belongs to the API setup ran against.
 */
export async function keepIngestKey(input: {
  target: EnvTarget;
  appEnv: AppEnv;
  run: RunCommand;
}): Promise<{ complete: boolean; lines: string[] }> {
  const { target, appEnv, run } = input;
  const api = await writeKeptApiValues(target, appEnv, run);
  return {
    complete: api.complete,
    lines: [
      `${envFileName(target)}: kept ${API_KEY_VARIABLE} and ${PROJECT_ID_VARIABLE}; the key is already limited to this project.`,
      ...api.lines,
      ...(target.kind === "env-file"
        ? await gitIgnoreWarning(target, run)
        : []),
    ],
  };
}

export function missingIngestLine(target: EnvTarget, projectId: string): string {
  const file = envFileName(target);
  return `${file}: Lemma approved project ${projectId} but returned no ingest key for it, and ${file} holds no key for that project. Run \`start\` again.`;
}

/** The result of saving the key to its private file, with the lines that say so. */
export type PrivateSave = { saved: boolean; lines: string[] };

/** Where the ingest key ended up after the one-time exchange, with the lines that say so. */
export type IngestOutcome =
  /** In the env file. */
  | { kind: "written"; lines: string[] }
  /** The client's existing key stays, with what the app needs beside it. */
  | { kind: "kept"; lines: string[] }
  /** The client's existing key stays, but setup could not set or remove what the app needs beside it. */
  | { kind: "kept-incomplete"; lines: string[] }
  /**
   * In a file only the user can read, for the user to copy. `planned` when
   * setup announced that file before approval; otherwise a write failed.
   */
  | { kind: "saved-privately"; planned: boolean; lines: string[] }
  /** Nowhere: the server returned no key, or every write failed. */
  | { kind: "nothing-saved"; lines: string[] };

/** Saves the key, its project, and the app's API values where only the user can read them. */
export async function saveIngestKeyPrivately(input: {
  /** The env file setup didn't write, which starts each line. */
  file: string;
  fallbackPath: string;
  projectId: string;
  apiKey: string;
  appEnv: AppEnv;
  reason: string;
  /** One or two sentences that follow the line naming the private file. */
  advice: string | null;
}): Promise<PrivateSave> {
  const { file, reason } = input;
  try {
    await writePrivateFile(
      input.fallbackPath,
      upsertEnvContents("", newKeyValues(input)),
    );
  } catch (error) {
    return {
      saved: false,
      lines: [
        `${file}: ${reason}, and setup could not save the key elsewhere (${failureReason(error)}). Run \`start\` again.`,
      ],
    };
  }
  return {
    saved: true,
    lines: [
      withAdvice(
        `${file}: ${reason}. ${listed(input.appEnv.variables)} are in ${input.fallbackPath} (readable only by you); copy them where the app loads its environment, then delete that file.`,
        input.advice,
      ),
    ],
  };
}

/**
 * What setup does with `.env.example`. A symlink or a non-file is skipped:
 * a shared example is not worth editing or failing setup over.
 */
export type EnvExamplePlan =
  | { kind: "skip"; reason: string }
  | { kind: "update"; path: string };

function exampleSkipLine(path: string, why: NotEditableWhy): string {
  return `.env.example: ${path} ${why}, so setup leaves it unchanged.`;
}

export async function planEnvExample(path: string): Promise<EnvExamplePlan> {
  const state = await inspectFile(path).catch(() => null);
  return state?.kind === "not-editable"
    ? { kind: "skip", reason: exampleSkipLine(path, state.why) }
    : { kind: "update", path };
}

/** The line announcing, before approval, that `.env.example` is skipped. */
export function plannedExampleNote(plan: EnvExamplePlan): string | null {
  return plan.kind === "skip" ? plan.reason : null;
}

/**
 * Adds empty placeholders for the setup variables to `.env.example`, and
 * returns the lines that say what it did. It never fails setup: a skip or
 * a failed write is reported and nothing else. A planned skip returns no
 * line, since `start` and `wait` print it with the plan.
 */
export async function writeEnvExample(
  plan: EnvExamplePlan,
  appEnv: AppEnv,
): Promise<string[]> {
  if (plan.kind === "skip") return [];
  try {
    const state = await inspectFile(plan.path);
    if (state.kind === "not-editable") {
      return [exampleSkipLine(plan.path, state.why)];
    }
    const existing = state.kind === "file" ? state : null;
    const { contents, added } = addPlaceholders(
      existing?.contents ?? "",
      appEnv.variables,
    );
    if (added.length === 0) return [];
    await writeFileAtomic(
      plan.path,
      contents,
      existing?.mode ?? NEW_EXAMPLE_FILE_MODE,
    );
    return [
      `.env.example: ${existing ? "added" : "created with"} ${listed(added.map((name) => `${name}=`))}.`,
    ];
  } catch (error) {
    return [
      `.env.example: setup could not update it (${failureReason(error)}).`,
    ];
  }
}
