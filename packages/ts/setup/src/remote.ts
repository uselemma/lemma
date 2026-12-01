import {
  API_KEY_VARIABLE,
  BASE_URL_VARIABLE,
  PROJECT_ID_VARIABLE,
  type AppEnv,
} from "./env-file.js";
import { listed } from "./shared.js";

/**
 * A remote environment setup recognizes: a cloud VM or runner whose files,
 * the saved key among them, go away with it. `variable` is the marker the
 * platform documents; each one is set to `true` there.
 */
export type RemoteEnvironment = { name: string; variable: string };

/**
 * Remote agents that document no marker are left to the `lemma-setup`
 * skill, which has the agent say where it runs.
 */
const REMOTE_ENVIRONMENTS: readonly RemoteEnvironment[] = [
  { name: "Claude Code cloud session", variable: "CLAUDE_CODE_REMOTE" },
  { name: "GitHub Codespaces", variable: "CODESPACES" },
  { name: "GitHub Actions", variable: "GITHUB_ACTIONS" },
];

/** The first remote environment whose marker `env` sets, or null. */
export function detectRemoteEnvironment(
  env: NodeJS.ProcessEnv,
): RemoteEnvironment | null {
  return (
    REMOTE_ENVIRONMENTS.find(({ variable }) => env[variable] === "true") ??
    null
  );
}

/** The line announcing, before approval, that the saved key stays remote. */
export function plannedRemoteNote(
  remote: RemoteEnvironment | null,
): string | null {
  return remote === null
    ? null
    : `${remote.name} (${remote.variable}): setup runs in a remote environment, so a new key it saves after approval exists only there and goes away with it. Setup then says how to get a key for your deployment.`;
}

/**
 * The line, after approval, that says to create a key outside the
 * environment; none outside a remote environment. The approval page is on
 * the dashboard of the API setup ran against, so its origin locates the API
 * keys page.
 */
export function remoteKeyLines(input: {
  remote: RemoteEnvironment | null;
  projectId: string;
  appEnv: AppEnv;
  verificationUri: string;
}): string[] {
  if (input.remote === null) return [];
  const apiKeys = new URL(
    "/dashboard/settings/developer",
    input.verificationUri,
  );
  const baseUrl = input.appEnv.apiValues[BASE_URL_VARIABLE];
  const values = listed([
    `${PROJECT_ID_VARIABLE}=${input.projectId}`,
    ...(baseUrl ? [`${BASE_URL_VARIABLE}=${baseUrl}`] : []),
  ]);
  return [
    `${input.remote.name}: the new ingest key exists only in this environment. Create an ingest key for project ${input.projectId} under Developer → API keys at ${apiKeys.href}, and use it as ${API_KEY_VARIABLE}, with ${values}, on your own machine and in the deploy step below.`,
  ];
}
