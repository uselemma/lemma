import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  CodingAgentHarnessId,
  CompletedCodingAgentTurn,
} from "./coding-agent";

/**
 * The pending-turn queue of the coding-agent plugins that run inside the
 * agent's process. Plugins import this module by path; it is not part of the
 * package's public API, and it imports nothing at runtime from the package,
 * so a plugin that loads the package itself bundles no second copy.
 *
 * Each completed turn is one JSON file under `<dataDir>/pending/`, named so
 * that older turns sort first. A flush sends the files in name order under a
 * directory lock that one process owns at a time, removes each file once its
 * trace is delivered, and leaves a failed one for the next flush.
 */

/** Total time one flush spends delivering, so a backlog never holds the agent. */
export const DEFAULT_FLUSH_TIMEOUT_MS = 10_000;

const FLUSH_LOCK_STALE_MS = 30_000;
const FLUSH_LOCK_OWNER_FILE = "owner.json";

type FlushLockOwner = { pid: number; id: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readLockOwner(path: string): Promise<FlushLockOwner | null> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (
      isRecord(value) &&
      typeof value.pid === "number" &&
      Number.isInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.id === "string" &&
      value.id.length > 0
    ) {
      return { pid: value.pid, id: value.id };
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      !(error instanceof SyntaxError)
    ) {
      throw error;
    }
  }
  return null;
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the flush lock, or return null while another live process holds it.
 * A lock whose owner exited is reclaimed once it is stale, by exactly one
 * contender.
 */
export async function acquireFlushLock(
  dataDir: string,
): Promise<(() => Promise<void>) | null> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, "flush.lock");
  const ownerPath = join(lockPath, FLUSH_LOCK_OWNER_FILE);
  const owner: FlushLockOwner = { pid: process.pid, id: randomUUID() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      await writeFile(ownerPath, `${JSON.stringify(owner)}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      return async () => {
        const currentOwner = await readLockOwner(ownerPath);
        if (currentOwner?.id === owner.id) {
          await rm(lockPath, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (attempt > 0) return null;
      const currentOwner = await readLockOwner(ownerPath);
      if (currentOwner && processIsRunning(currentOwner.pid)) return null;
      const lockStat = await stat(lockPath).catch((statError: unknown) => {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw statError;
      });
      if (lockStat && Date.now() - lockStat.mtimeMs <= FLUSH_LOCK_STALE_MS) {
        return null;
      }
      const quarantinePath = join(dataDir, `flush.lock.stale-${randomUUID()}`);
      try {
        await rename(lockPath, quarantinePath);
      } catch (claimError) {
        if ((claimError as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw claimError;
      }
      await rm(quarantinePath, { recursive: true, force: true });
    }
  }
  return null;
}

/**
 * Bounds one delivery, including reading an error response's body, by the
 * time left before the flush deadline, which the SDK's per-attempt cap does
 * not know.
 */
export function createDeliveryFetch(
  fetchImplementation: typeof fetch,
  remainingMilliseconds: number,
): typeof fetch {
  return async (request, init) => {
    const controller = new AbortController();
    const signal = init?.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;
    let timeout: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort();
        const error = new Error("Lemma trace delivery timed out");
        error.name = "TimeoutError";
        reject(error);
      }, remainingMilliseconds);
    });
    const requestAndBody = (async () => {
      const response = await fetchImplementation(request, { ...init, signal });
      if (response.ok || !response.body) return response;
      const body = await response.arrayBuffer();
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    })();
    try {
      return await Promise.race([requestAndBody, timedOut]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
}

/**
 * A failed delivery, described without the response body, which can echo
 * request content.
 */
export class TraceDeliveryError extends Error {
  readonly status: number | undefined;

  constructor(status: number | undefined, cause: unknown) {
    super(
      status !== undefined
        ? `Lemma answered HTTP ${status}`
        : cause instanceof Error && cause.name === "TimeoutError"
          ? "the request to Lemma timed out"
          : "Lemma could not be reached",
      { cause },
    );
    this.name = "TraceDeliveryError";
    this.status = status;
  }
}

/**
 * The status of a delivery Lemma refused because of the credential: it was
 * revoked, or the person who approved it left the organization.
 */
export function rejectedCredentialStatus(
  error: unknown,
): 401 | 403 | undefined {
  if (!(error instanceof TraceDeliveryError)) return undefined;
  const { status } = error;
  return status === 401 || status === 403 ? status : undefined;
}

/**
 * Run one delivery through `send`, handing it a fetch that records the
 * response status, and rethrow a failure as a TraceDeliveryError.
 */
export async function deliverTrace(
  fetchImplementation: typeof fetch,
  send: (deliveryFetch: typeof fetch) => Promise<void>,
): Promise<void> {
  let status: number | undefined;
  try {
    await send(async (request, init) => {
      const response = await fetchImplementation(request, init);
      status = response.status;
      return response;
    });
  } catch (error) {
    throw new TraceDeliveryError(status, error);
  }
}

/**
 * Pending traces a plugin keeps. Nothing is sent while Lemma rejects the
 * credential or cannot be reached, so without a cap every new turn would grow
 * the backlog. Two hundred covers several days of prompts, so a key fixed or
 * an outage over within that time loses none.
 */
export const MAX_PENDING_TRACES = 200;

const REJECTED_CREDENTIAL_FILE = "last-error.json";
const DROPPED_TRACES_DIR = "dropped";
const DROP_RECORD = /^dropped\/[0-9]+-[0-9a-f-]+\.json$/;

/** Lemma refused this credential; delivery waits for setup to store another. */
type RejectedCredential = {
  version: 1;
  credentialId: string;
  status: 401 | 403;
  rejectedAt: string;
};

/**
 * The traces one flush dropped. Each flush writes its own record once, and
 * the notice that reports it removes it, so neither reads and rewrites a
 * shared count.
 */
type DroppedTraces = {
  version: 1;
  count: number;
};

function isRejectedCredential(value: unknown): value is RejectedCredential {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.credentialId === "string" &&
    (value.status === 401 || value.status === 403) &&
    typeof value.rejectedAt === "string"
  );
}

function isDroppedTraces(value: unknown): value is DroppedTraces {
  return (
    isRecord(value) && value.version === 1 && typeof value.count === "number"
  );
}

async function writeState<T>(
  dataDir: string,
  name: string,
  value: T,
): Promise<void> {
  const path = join(dataDir, name);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporaryPath, path);
}

async function readState<T>(
  dataDir: string,
  name: string,
  isState: (value: unknown) => value is T,
): Promise<T | null> {
  try {
    const value = JSON.parse(
      await readFile(join(dataDir, name), "utf8"),
    ) as unknown;
    return isState(value) ? value : null;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      error instanceof SyntaxError
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * After a failed send: when Lemma refused the credential, record it so
 * delivery stops until setup stores another, and return true. Every later
 * send with the same credential would fail the same way.
 */
export async function stopOnRejectedCredential(
  dataDir: string,
  credentialId: string,
  error: unknown,
): Promise<boolean> {
  const status = rejectedCredentialStatus(error);
  if (!status) return false;
  await writeState<RejectedCredential>(dataDir, REJECTED_CREDENTIAL_FILE, {
    version: 1,
    credentialId,
    status,
    rejectedAt: new Date().toISOString(),
  });
  return true;
}

/**
 * Remove the oldest pending files beyond `limit`. Each parsed file goes to
 * `onDrop` first, so a plugin can remove its state for that turn; a file
 * whose `onDrop` fails stays for the next flush. `counted` receives each
 * removal as it happens, so a later failure loses no count.
 */
export async function dropOldestPendingEntries(
  dataDir: string,
  limit: number,
  options: {
    onDrop?: (pending: unknown) => Promise<void>;
    counted?: () => void;
  } = {},
): Promise<void> {
  const pendingDir = join(dataDir, "pending");
  const names = await pendingEntryNames(dataDir);
  if (names.length <= limit) return;
  const entries = await Promise.all(
    names.map(async (name) => ({
      name,
      modified: await stat(join(pendingDir, name)).then(
        (entry) => entry.mtimeMs,
        () => Number.POSITIVE_INFINITY,
      ),
    })),
  );
  entries.sort(
    (a, b) => a.modified - b.modified || a.name.localeCompare(b.name),
  );
  for (const { name } of entries.slice(0, entries.length - limit)) {
    const path = join(pendingDir, name);
    if (options.onDrop) {
      const value = await readFile(path, "utf8")
        .then((text) => JSON.parse(text) as unknown)
        .catch(() => null);
      const handled =
        value === null ||
        (await options.onDrop(value).then(
          () => true,
          () => false,
        ));
      if (!handled) continue;
    }
    const removed = await unlink(path).then(
      () => true,
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      },
    );
    if (removed) options.counted?.();
  }
}

/**
 * Prepare a flush with the stored credential. A rejection of an earlier
 * credential is forgotten, since setup has stored a new one, and the backlog
 * is capped; each dropped trace is counted for the next session-start
 * notice, whatever kept it from being sent. While Lemma rejects this
 * credential the flush sends nothing.
 */
export async function prepareFlush(
  dataDir: string,
  credentialId: string,
  options: { onDrop?: (pending: unknown) => Promise<void> } = {},
): Promise<"ready" | "rejected"> {
  const recorded = await readState(
    dataDir,
    REJECTED_CREDENTIAL_FILE,
    isRejectedCredential,
  );
  const rejected = recorded?.credentialId === credentialId;
  if (recorded && !rejected) {
    await rm(join(dataDir, REJECTED_CREDENTIAL_FILE), { force: true });
  }
  let dropped = 0;
  try {
    await dropOldestPendingEntries(dataDir, MAX_PENDING_TRACES, {
      onDrop: options.onDrop,
      counted: () => {
        dropped += 1;
      },
    });
  } finally {
    if (dropped > 0) {
      await writeState<DroppedTraces>(
        dataDir,
        `${DROPPED_TRACES_DIR}/${Date.now()}-${randomUUID()}.json`,
        { version: 1, count: dropped },
      );
    }
  }
  return rejected ? "rejected" : "ready";
}

/**
 * Why a queued trace was kept, for a retry warning. A file that fails to
 * parse is not quoted, since the parser's message can echo its content.
 */
export function retainedReason(error: unknown): string {
  if (error instanceof SyntaxError) return "the queued trace is not valid JSON";
  return error instanceof Error ? error.message : String(error);
}

/** Why the shared flush kept a queued turn, for a retry warning. */
export function describeRetained(reason: RetainedTurn): string {
  switch (reason.kind) {
    case "invalid":
      return "it is not a valid queued trace";
    case "otherProject":
      return "it belongs to another Lemma project";
    case "failed":
      return retainedReason(reason.error);
  }
}

export type SessionStartNotice = {
  /**
   * A rejected key is shown at every session start until setup replaces it;
   * dropped traces are shown once, by whoever claims their records.
   */
  kind: "rejected" | "dropped";
  /** Identifies what the notice reports, for showing it once. */
  id: string;
  message: string;
  /**
   * The drop records this notice reports, as `dropped/<name>.json` relative
   * to the data dir. Consuming the notice removes exactly these.
   */
  dropRecords: string[];
};

export type SessionStartNoticeOptions = {
  harness: string;
  setupCommand: string;
};

async function readDropRecords(
  dataDir: string,
): Promise<{ count: number; records: string[] }> {
  const records = await readdir(join(dataDir, DROPPED_TRACES_DIR))
    .then((entries) =>
      entries
        .map((name) => `${DROPPED_TRACES_DIR}/${name}`)
        .filter((record) => DROP_RECORD.test(record))
        .sort(),
    )
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
  const values = await Promise.all(
    records.map((record) => readState(dataDir, record, isDroppedTraces)),
  );
  return {
    count: values.reduce((sum, value) => sum + (value?.count ?? 0), 0),
    records: records.filter((_record, index) => values[index] !== null),
  };
}

/**
 * The one-line warning for the next session start: Lemma rejects the stored
 * credential, or the cap dropped traces since the last notice. Reading it
 * changes nothing; claimSessionStartNotice marks it shown.
 */
export async function readSessionStartNotice(
  dataDir: string,
  credentialId: string,
  options: SessionStartNoticeOptions,
): Promise<SessionStartNotice | null> {
  const [rejection, dropped] = await Promise.all([
    readState(dataDir, REJECTED_CREDENTIAL_FILE, isRejectedCredential),
    readDropRecords(dataDir),
  ]);
  const droppedNote =
    dropped.count > 0
      ? `${dropped.count} older ${dropped.count === 1 ? "trace was" : "traces were"} dropped past the ${MAX_PENDING_TRACES}-trace backlog limit.`
      : "";
  if (rejection?.credentialId === credentialId) {
    return {
      kind: "rejected",
      id: `rejected:${rejection.rejectedAt}`,
      message: `Lemma stopped sending ${options.harness} traces: it rejected this plugin's key (HTTP ${rejection.status}), which happens when the key is revoked or the person who approved it leaves the organization. Run \`${options.setupCommand}\` to create a new key; traces queued until then are sent with it.${droppedNote ? ` ${droppedNote}` : ""}`,
      dropRecords: dropped.records,
    };
  }
  if (dropped.count === 0) return null;
  return {
    kind: "dropped",
    id: `dropped:${createHash("sha256").update(dropped.records.join("\n")).digest("hex").slice(0, 16)}`,
    message: `Lemma could not send ${options.harness} traces for a while: ${droppedNote}`,
    dropRecords: dropped.records,
  };
}

/**
 * Claim a notice before showing it: remove the drop records it reports and
 * return whether it should be shown. A dropped-traces notice is shown only
 * by the caller that removed at least one of its records, so two sessions
 * starting together report the same drops once.
 */
export async function claimSessionStartNotice(
  dataDir: string,
  notice: SessionStartNotice,
): Promise<boolean> {
  const removed = await Promise.all(
    notice.dropRecords
      .filter((record) => DROP_RECORD.test(record))
      .map((record) =>
        unlink(join(dataDir, record)).then(
          () => true,
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
          },
        ),
      ),
  );
  return notice.kind === "rejected" || removed.some(Boolean);
}

/**
 * Show the session-start notice for a hook event: claim it and return its
 * message, or return null when `event` is not one of `startEvents`, no
 * credential is stored, or another session already reported it.
 */
export async function hookSessionStartNotice(
  event: unknown,
  startEvents: readonly string[],
  dataDir: string,
  credentialId: () => Promise<string | undefined>,
  options: SessionStartNoticeOptions,
): Promise<string | null> {
  if (typeof event !== "string" || !startEvents.includes(event)) return null;
  const id = await credentialId();
  if (!id) return null;
  const notice = await readSessionStartNotice(dataDir, id, options);
  if (!notice || !(await claimSessionStartNotice(dataDir, notice))) return null;
  return notice.message;
}

/** The API, project and credential a turn was captured under. */
export type CredentialScope = {
  apiUrl: string;
  projectId: string;
  credentialId: string;
};

type PendingTurn = CredentialScope & {
  version: 1;
  turn: CompletedCodingAgentTurn;
};

function isPendingTurn(
  value: unknown,
  harness: CodingAgentHarnessId,
): value is PendingTurn {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.apiUrl === "string" &&
    typeof value.projectId === "string" &&
    typeof value.credentialId === "string" &&
    isRecord(value.turn) &&
    value.turn.harness === harness &&
    value.turn.status === "completed"
  );
}

/** Queue a completed turn, atomically and readable only by the user. */
export async function writePendingTurn(
  dataDir: string,
  turn: CompletedCodingAgentTurn,
  scope: CredentialScope,
): Promise<void> {
  const pendingDir = join(dataDir, "pending");
  await mkdir(pendingDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(pendingDir, 0o700);
  const path = join(
    pendingDir,
    `${turn.endedAt.replaceAll(/[^0-9]/g, "")}-${turn.traceId}-${randomUUID()}.json`,
  );
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const pending: PendingTurn = {
    version: 1,
    apiUrl: scope.apiUrl,
    projectId: scope.projectId,
    credentialId: scope.credentialId,
    turn,
  };
  await writeFile(temporaryPath, `${JSON.stringify(pending)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, path);
}

async function pendingEntryNames(dataDir: string): Promise<string[]> {
  return readdir(join(dataDir, "pending"))
    .then((entries) => entries.filter((name) => name.endsWith(".json")).sort())
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
}

/** Why a flush kept a queued turn for a later flush. */
export type RetainedTurn =
  /** The file is unreadable, or not a completed turn of this harness. */
  | { kind: "invalid" }
  /** It was queued for another API or project than the stored credential's. */
  | { kind: "otherProject" }
  /** Sending or dequeuing it failed. */
  | { kind: "failed"; error: unknown };

export type FlushPendingTurnsOptions<Credentials extends CredentialScope> = {
  dataDir: string;
  harness: CodingAgentHarnessId;
  /** Epoch milliseconds after which no further delivery starts. */
  deadline: number;
  now?: () => number;
  /**
   * The stored credential, read each time the flush takes the lock. Null
   * ends the flush without sending.
   */
  credentials: () => Promise<Credentials | null>;
  send: (
    turn: CompletedCodingAgentTurn,
    credentials: Credentials,
    remainingMilliseconds: number,
  ) => Promise<void>;
  /** A turn that was not sent stays queued for a later flush. */
  retained: (name: string, reason: RetainedTurn) => void;
};

/**
 * Send every queued turn once, oldest first, until the deadline. Turns
 * queued while the flush runs are sent before it returns. A turn queued for
 * another API or project waits until setup points back at it. Returns how
 * many were sent; 0 when another process holds the lock.
 */
export async function flushPendingTurns<Credentials extends CredentialScope>(
  options: FlushPendingTurnsOptions<Credentials>,
): Promise<number> {
  const now = options.now ?? Date.now;
  const pendingDir = join(options.dataDir, "pending");
  let sent = 0;
  const attempted = new Set<string>();
  while (true) {
    const releaseLock = await acquireFlushLock(options.dataDir);
    if (!releaseLock) return sent;
    try {
      const credentials = await options.credentials();
      if (!credentials) return sent;
      if (
        (await prepareFlush(options.dataDir, credentials.credentialId)) ===
        "rejected"
      ) {
        return sent;
      }
      for (const name of (await pendingEntryNames(options.dataDir)).filter(
        (entry) => !attempted.has(entry),
      )) {
        const remainingMilliseconds = options.deadline - now();
        if (remainingMilliseconds <= 0) return sent;
        attempted.add(name);
        const path = join(pendingDir, name);
        const pending = await readFile(path, "utf8")
          .then((text) => JSON.parse(text) as unknown)
          .catch(() => null);
        if (!isPendingTurn(pending, options.harness)) {
          options.retained(name, { kind: "invalid" });
          continue;
        }
        if (
          pending.apiUrl !== credentials.apiUrl ||
          pending.projectId !== credentials.projectId
        ) {
          options.retained(name, { kind: "otherProject" });
          continue;
        }
        try {
          await options.send(pending.turn, credentials, remainingMilliseconds);
          await unlink(path);
          sent += 1;
        } catch (error) {
          options.retained(name, { kind: "failed", error });
          if (
            await stopOnRejectedCredential(
              options.dataDir,
              credentials.credentialId,
              error,
            )
          ) {
            return sent;
          }
        }
      }
    } finally {
      await releaseLock();
    }
    const remaining = await pendingEntryNames(options.dataDir);
    if (!remaining.some((entry) => !attempted.has(entry))) return sent;
  }
}
