import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type {
  SessionStartNotice,
} from "../../../packages/ts/tracing/src/coding-agent-backlog.js";

export type LemmaHermesCredentials = {
  version: 1;
  apiUrl: string;
  projectId: string;
  credentialId: string;
  accessToken: string;
};

export type StorageOptions = {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
};

type DataDirLocation = {
  version: 1;
  dataDir: string;
};

type NodeLocation = {
  version: 1;
  path: string;
};

export const LEMMA_HERMES_SETUP_COMMAND = "pnpm dlx @uselemma/hermes setup";

export const LEMMA_HERMES_CREDENTIALS_HELP = `Lemma Hermes credentials are missing or invalid. Run \`${LEMMA_HERMES_SETUP_COMMAND}\` to connect or rotate the scoped credential.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCredentials(value: unknown): value is LemmaHermesCredentials {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.apiUrl === "string" &&
    value.apiUrl.length > 0 &&
    typeof value.projectId === "string" &&
    value.projectId.length > 0 &&
    typeof value.credentialId === "string" &&
    value.credentialId.length > 0 &&
    typeof value.accessToken === "string" &&
    value.accessToken.length > 0
  );
}

export function resolveHermesHome(options: StorageOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = env.HERMES_HOME?.trim();
  return configured
    ? resolve(configured)
    : join(options.homeDir ?? homedir(), ".hermes");
}

function defaultDataDir(options: StorageOptions): string {
  return join(resolveHermesHome(options), "lemma");
}

function dataDirLocationPath(options: StorageOptions): string {
  return join(defaultDataDir(options), "data-dir-location.json");
}

export function resolveDataDir(options: StorageOptions = {}): string {
  if (options.dataDir) return resolve(options.dataDir);
  const env = options.env ?? process.env;
  const configured = env.LEMMA_HERMES_DATA_DIR?.trim();
  if (configured) return resolve(configured);
  const fallback = defaultDataDir(options);
  try {
    const value = JSON.parse(
      readFileSync(dataDirLocationPath(options), "utf8"),
    ) as unknown;
    if (
      isRecord(value) &&
      value.version === 1 &&
      typeof value.dataDir === "string" &&
      value.dataDir.trim().length > 0
    ) {
      return resolve(value.dataDir);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return fallback;
}

export function credentialsPath(options: StorageOptions = {}): string {
  return join(resolveDataDir(options), "credentials.json");
}

export function nodeLocationPath(options: StorageOptions = {}): string {
  return join(resolveDataDir(options), "node.json");
}

async function writeSecureJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dirname(path), 0o700);
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  if (process.platform !== "win32") await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
}

export async function readCredentials(
  options: StorageOptions = {},
): Promise<LemmaHermesCredentials | null> {
  try {
    const value = JSON.parse(
      await readFile(credentialsPath(options), "utf8"),
    ) as unknown;
    if (!isCredentials(value)) throw new Error(LEMMA_HERMES_CREDENTIALS_HELP);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError)
      throw new Error(LEMMA_HERMES_CREDENTIALS_HELP);
    throw error;
  }
}

export async function writeCredentials(
  credentials: LemmaHermesCredentials,
  options: StorageOptions = {},
): Promise<void> {
  if (!isCredentials(credentials)) throw new Error(LEMMA_HERMES_CREDENTIALS_HELP);
  await writeSecureJson(credentialsPath(options), credentials);
}

/**
 * The Python plugin starts delivery with this node: Hermes services often run
 * with a PATH that lacks the node setup ran under.
 */
export async function writeNodeLocation(
  nodePath: string,
  options: StorageOptions = {},
): Promise<void> {
  await writeSecureJson(nodeLocationPath(options), {
    version: 1,
    path: nodePath,
  } satisfies NodeLocation);
}

export async function writeDataDirLocation(
  dataDir: string,
  options: StorageOptions = {},
): Promise<void> {
  const absolute = resolve(dataDir);
  const fallback = defaultDataDir(options);
  const locationPath = dataDirLocationPath(options);
  if (absolute === fallback) {
    await unlink(locationPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    return;
  }
  await writeSecureJson(locationPath, {
    version: 1,
    dataDir: absolute,
  } satisfies DataDirLocation);
}

/**
 * The Python plugin logs this notice at the next turn; it cannot build it,
 * so the delivery runtime writes it after each flush.
 */
export async function writeSessionNotice(
  dataDir: string,
  credentialId: string,
  notice: SessionStartNotice | null,
): Promise<void> {
  const path = join(dataDir, "notice.json");
  if (!notice) {
    await rm(path, { force: true });
    return;
  }
  await writeSecureJson(path, { version: 1, credentialId, ...notice });
}
