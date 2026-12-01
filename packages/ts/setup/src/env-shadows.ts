import { join } from "node:path";

import { leftovers, parseEnvAssignments, type AppEnv } from "./env-file.js";
import { readFileFollowingSymlinks } from "./files.js";
import {
  environmentSelector,
  type OverridingSource,
  type Runtime,
} from "./runtime.js";
import { listed } from "./shared.js";

/** Lemma variables from another source the app would load in place of setup's. */
export type Shadow = OverridingSource & { variables: readonly string[] };

/**
 * The Lemma variables in `assignments` that would win over setup's values.
 * Loaders pick a winner by presence, so any assignment of a variable setup
 * writes counts, an empty one included. A variable setup removes, such as
 * `LEMMA_BASE_URL` on a production setup, counts only with a value: both
 * SDKs read an empty one as unset.
 */
function shadowed(
  assignments: ReadonlyMap<string, readonly string[]>,
  appEnv: AppEnv,
): string[] {
  return [
    ...appEnv.variables.filter((name) => assignments.has(name)),
    ...leftovers(appEnv.apiValues, assignments),
  ];
}

/** The Lemma variables `env` sets, looked up by name. */
function environmentAssignments(
  env: NodeJS.ProcessEnv,
  appEnv: AppEnv,
): Map<string, string[]> {
  // Looked up by name: on Windows only a lookup is case-insensitive.
  const names = new Set([
    ...appEnv.variables,
    ...Object.keys(appEnv.apiValues),
  ]);
  return new Map(
    [...names].flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, [value]] as const];
    }),
  );
}

async function shadowOf(
  source: OverridingSource,
  input: { appDir: string; env: NodeJS.ProcessEnv; appEnv: AppEnv },
): Promise<Shadow | null> {
  let assignments: ReadonlyMap<string, readonly string[]>;
  if (source.kind !== "environment") {
    const contents = await readFileFollowingSymlinks(
      join(input.appDir, source.file),
    );
    if (contents === null) return null;
    assignments = parseEnvAssignments(contents);
  } else {
    assignments = environmentAssignments(input.env, input.appEnv);
  }
  const variables = shadowed(assignments, input.appEnv);
  return variables.length === 0 ? null : { ...source, variables };
}

/**
 * Every source in `overriding`, the runtime's sources ahead of the env file,
 * whose Lemma variables would win over the new ones.
 */
export async function findShadows(input: {
  appDir: string;
  env: NodeJS.ProcessEnv;
  appEnv: AppEnv;
  overriding: Runtime["overriding"];
}): Promise<Shadow[]> {
  const shadows = await Promise.all(
    input.overriding.map((source) => shadowOf(source, input)),
  );
  return shadows.filter((shadow): shadow is Shadow => shadow !== null);
}

/**
 * The warning for one shadow, said before approval. It names variables,
 * never their values, and only ever says to remove them from the other
 * source: that file may be committed, so the new key never goes there.
 */
export function shadowNote(shadow: Shadow): string {
  const variables = listed(shadow.variables);
  const one = shadow.variables.length === 1;
  switch (shadow.kind) {
    case "environment":
      return `Warning: ${variables} ${one ? "is" : "are"} already set in the environment setup runs in. ${shadow.keeps}, so an app started from this shell would keep those values. Run the app without ${one ? "it" : "them"}, and remove the ${one ? "export where it is" : "exports where they are"} set.`;
    case "file":
      return `Warning: ${shadow.file} also sets ${variables}. The app's dev server loads it ahead of .env, so the app would keep those values. Remove ${variables} from ${shadow.file}.`;
    case "environment-file":
      return `Warning: ${shadow.file} also sets ${variables}. ${capitalized(environmentSelector(shadow.environment))}, wrangler loads it ahead of .env, so the Worker would keep those values. Remove ${variables} from ${shadow.file}.`;
  }
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
