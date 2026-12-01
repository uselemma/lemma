import { createHash, randomUUID } from "node:crypto";
import {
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

import { rejectedCredentialStatus } from "./coding-agent-delivery";

/**
 * The state behind a coding-agent plugin's backlog: a credential Lemma
 * rejected, the cap on pending traces, the traces the cap dropped, and the
 * notice a plugin shows for them when a session starts. Plugins import this
 * module by path; it is not part of the package's public API.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Remove a file; false when another process removed it first. */
async function removeIfPresent(path: string): Promise<boolean> {
  return unlink(path).then(
    () => true,
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    },
  );
}

/** The names of the queued turn files, oldest first. */
export async function pendingEntryNames(dataDir: string): Promise<string[]> {
  return readdir(join(dataDir, "pending"))
    .then((entries) => entries.filter((name) => name.endsWith(".json")).sort())
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
}

/** Why a flush kept a queued turn for a later flush. */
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
    if (await removeIfPresent(path)) options.counted?.();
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
   * to the data dir. Claiming the notice removes exactly these.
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
      .map((record) => removeIfPresent(join(dataDir, record))),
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
