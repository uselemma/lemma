import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import type {
  CodingAgentHarnessId,
  CompletedCodingAgentTurn,
} from "./coding-agent";
import {
  isRecord,
  pendingEntryNames,
  prepareFlush,
  stopOnRejectedCredential,
} from "./coding-agent-backlog";

/**
 * The pending-turn queue of the coding-agent plugins that run inside the
 * agent's process. Plugins import this module by path; it is not part of the
 * package's public API, and it imports nothing at runtime from the package
 * entry point, so a plugin that loads the package itself bundles no second
 * copy of it.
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
