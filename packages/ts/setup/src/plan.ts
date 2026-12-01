import { join } from "node:path";

import type { LemmaApiUrl } from "./api.js";
import type { SetupEnvironment } from "./context.js";
import {
  appEnvFor,
  planEnvExample,
  planEnvTarget,
  plannedEnvNote,
  plannedExampleNote,
  type AppEnv,
  type EnvExamplePlan,
  type EnvTarget,
} from "./env-file.js";
import { findShadows, shadowNote, type Shadow } from "./env-shadows.js";
import type { HarnessId } from "./harness.js";
import {
  planMcpTarget,
  plannedMcpNote,
  type McpTarget,
} from "./mcp/targets.js";
import type { SetupPaths } from "./setup-paths.js";

/**
 * Where each file setup writes goes, what it writes for the app, and what
 * else would shadow it, decided before the one-time exchange.
 */
export type SetupPlan = {
  env: EnvTarget;
  example: EnvExamplePlan;
  mcp: McpTarget;
  appEnv: AppEnv;
  /** Lemma variables from other sources that would win over the new ones. */
  shadows: Shadow[];
};

/**
 * Plans every local write before the exchange, since the approved key is
 * returned once. A target setup will not write is planned as its private
 * file, a manual add, or a skip, and `plannedNotes` announces it before
 * approval.
 */
export async function plan(input: {
  environment: SetupEnvironment;
  appDir: string;
  harness: HarnessId;
  paths: SetupPaths;
  apiUrl: LemmaApiUrl;
}): Promise<SetupPlan> {
  const { environment, appDir, harness, paths } = input;
  const appEnv = appEnvFor(input.apiUrl);
  const [env, example, mcp, shadows] = await Promise.all([
    planEnvTarget(join(appDir, ".env"), paths.savedKeys, environment.run),
    planEnvExample(join(appDir, ".env.example")),
    planMcpTarget({
      harness,
      appDir,
      homeDir: environment.homeDir,
      env: environment.env,
      run: environment.run,
    }),
    findShadows({ appDir, env: environment.env, appEnv }),
  ]);
  return { env, example, mcp, appEnv, shadows };
}

/**
 * What setup will skip, keep, or save elsewhere, and what would shadow the
 * new values, said before approval.
 */
export function plannedNotes(setupPlan: SetupPlan): string[] {
  return [
    plannedEnvNote(setupPlan.env, setupPlan.appEnv),
    plannedExampleNote(setupPlan.example),
    plannedMcpNote(setupPlan.mcp),
    ...setupPlan.shadows.map(shadowNote),
  ].filter((note): note is string => note !== null);
}
