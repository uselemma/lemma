import { join } from "node:path";

import { leftovers, parseEnvAssignments, type AppEnv } from "./env-file.js";
import { readFileFollowingSymlinks } from "./files.js";
import { listed } from "./shared.js";

/**
 * Files Next.js and Vite-based frameworks load ahead of `.env` in
 * development, in Next.js's order, so a variable in one of them wins over
 * the one setup writes.
 */
const OVERRIDING_ENV_FILES = [
  ".env.development.local",
  ".env.local",
  ".env.development",
] as const;

/** Lemma variables from another source the app would load in place of setup's. */
export type Shadow =
  | { kind: "file"; file: string; variables: readonly string[] }
  | { kind: "environment"; variables: readonly string[] };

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

async function fileShadow(
  appDir: string,
  file: string,
  appEnv: AppEnv,
): Promise<Shadow | null> {
  const contents = await readFileFollowingSymlinks(join(appDir, file));
  if (contents === null) return null;
  const variables = shadowed(parseEnvAssignments(contents), appEnv);
  return variables.length === 0 ? null : { kind: "file", file, variables };
}

/** Every source whose Lemma variables would win over the new ones. */
export async function findShadows(input: {
  appDir: string;
  env: NodeJS.ProcessEnv;
  appEnv: AppEnv;
}): Promise<Shadow[]> {
  const { appDir, env, appEnv } = input;
  const files = await Promise.all(
    OVERRIDING_ENV_FILES.map((file) => fileShadow(appDir, file, appEnv)),
  );
  // Looked up by name: on Windows only a lookup is case-insensitive.
  const names = new Set([
    ...appEnv.variables,
    ...Object.keys(appEnv.apiValues),
  ]);
  const exported = shadowed(
    new Map(
      [...names].flatMap((name) => {
        const value = env[name];
        return value === undefined ? [] : [[name, [value]] as const];
      }),
    ),
    appEnv,
  );
  return [
    ...files.filter((shadow): shadow is Shadow => shadow !== null),
    ...(exported.length > 0
      ? [{ kind: "environment" as const, variables: exported }]
      : []),
  ];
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
      return `Warning: ${variables} ${one ? "is" : "are"} already set in the environment setup runs in. dotenv, \`node --env-file\`, python-dotenv, Next.js, and Vite keep what the environment sets over .env, so an app started from this shell would keep those values. Run the app without ${one ? "it" : "them"}, and remove the ${one ? "export where it is" : "exports where they are"} set.`;
    case "file":
      return `Warning: ${shadow.file} also sets ${variables}. In development Next.js and Vite-based frameworks load it ahead of .env, so the app would keep those values. Remove ${variables} from ${shadow.file}.`;
  }
}
