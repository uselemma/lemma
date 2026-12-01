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
import {
  detectRemoteEnvironment,
  plannedRemoteNote,
  type RemoteEnvironment,
} from "./remote.js";
import { detectRuntime, type Runtime } from "./runtime.js";
import type { SetupPaths } from "./setup-paths.js";

/**
 * Everything setup decides before the one-time exchange, since the approved
 * key is returned once.
 */
export type SetupPlan = {
  runtime: Runtime;
  /** The remote environment the saved key stays in; null on a machine. */
  remote: RemoteEnvironment | null;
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
  const runtime = await detectRuntime(appDir, appEnv.variables);
  const [env, example, mcp, shadows] = await Promise.all([
    planEnvTarget(
      join(appDir, runtime.envFile),
      paths.savedKeys,
      environment.run,
    ),
    planEnvExample(join(appDir, ".env.example")),
    planMcpTarget({
      harness,
      appDir,
      homeDir: environment.homeDir,
      env: environment.env,
      run: environment.run,
    }),
    // A Worker loads neither `.env.local` nor the shell's environment.
    runtime.envFile === ".env"
      ? findShadows({ appDir, env: environment.env, appEnv })
      : [],
  ]);
  return {
    runtime,
    remote: detectRemoteEnvironment(environment.env),
    env,
    example,
    mcp,
    appEnv,
    shadows,
  };
}

/** Every line the plan says before approval, in print order. */
export function plannedNotes(setupPlan: SetupPlan): string[] {
  return [
    plannedRemoteNote(setupPlan.remote),
    ...setupPlan.runtime.notes,
    plannedEnvNote(setupPlan.env, setupPlan.appEnv),
    plannedExampleNote(setupPlan.example),
    plannedMcpNote(setupPlan.mcp),
    ...setupPlan.shadows.map(shadowNote),
  ].filter((note): note is string => note !== null);
}
