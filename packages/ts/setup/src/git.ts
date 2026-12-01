import { basename, dirname } from "node:path";

import type { RunCommand } from "./command.js";

/**
 * Asks git a yes-or-no question about `path` from its directory: exit 0 is
 * yes and 1 is no. Anything else, outside a work tree or without git, is
 * null, so a missing git is never reported as a problem.
 */
async function askGit(
  path: string,
  query: readonly string[],
  run: RunCommand,
): Promise<boolean | null> {
  const { code } = await run(
    "git",
    [...query, "--", basename(path)],
    dirname(path),
  );
  if (code === 0) return true;
  if (code === 1) return false;
  return null;
}

/** Whether git ignores `path`. A tracked file is never ignored. */
export function isGitIgnored(
  path: string,
  run: RunCommand,
): Promise<boolean | null> {
  return askGit(path, ["check-ignore", "--quiet"], run);
}

/**
 * Whether git tracks `path`. A tracked file stays in every commit whatever
 * `.gitignore` says, so `.gitignore` advice cannot keep a key out of it.
 */
export function isGitTracked(
  path: string,
  run: RunCommand,
): Promise<boolean | null> {
  return askGit(path, ["ls-files", "--error-unmatch"], run);
}

/** The work tree root that contains `directory`, or null outside one. */
export async function gitRoot(
  directory: string,
  run: RunCommand,
): Promise<string | null> {
  const { code, stdout } = await run(
    "git",
    ["rev-parse", "--show-toplevel"],
    directory,
  );
  const root = stdout.trim();
  return code === 0 && root ? root : null;
}
