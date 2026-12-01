import { describe, expect, it } from "vitest";

import { lemmaApiUrl } from "./api.js";
import { appEnvFor } from "./env-file.js";
import {
  detectRemoteEnvironment,
  plannedRemoteNote,
  remoteKeyLines,
} from "./remote.js";
import { PROJECT_ID } from "./testing/setup-run.js";

describe("remote environments", () => {
  it.each([
    ["CLAUDE_CODE_REMOTE", "Claude Code cloud session"],
    ["CODESPACES", "GitHub Codespaces"],
    ["GITHUB_ACTIONS", "GitHub Actions"],
  ])("recognizes %s=true as %s", (variable, name) => {
    expect(detectRemoteEnvironment({ [variable]: "true" })).toEqual({
      name,
      variable,
    });
  });

  it("is a person's machine without a documented marker set to true", () => {
    for (const env of [
      {},
      { CLAUDE_CODE_REMOTE: "false" },
      { CODESPACES: "1" },
      { GITPOD_WORKSPACE_ID: "acme-support-x1y2" },
      { CI: "true", TERM_PROGRAM: "vscode" },
    ]) {
      expect(detectRemoteEnvironment(env)).toBeNull();
    }
    expect(plannedRemoteNote(null)).toBeNull();
  });

  it("says before approval that the saved key stays in the environment", () => {
    expect(
      plannedRemoteNote({ name: "GitHub Codespaces", variable: "CODESPACES" }),
    ).toBe(
      "GitHub Codespaces (CODESPACES): setup runs in a remote environment, so a new key it saves after approval exists only there and goes away with it. Setup then says how to get a key for your deployment.",
    );
  });

  it("links key creation on the dashboard the approval page came from, with the values that go beside the key", () => {
    const remote = { name: "GitHub Codespaces", variable: "CODESPACES" };
    const production = {
      projectId: PROJECT_ID,
      appEnv: appEnvFor(lemmaApiUrl("https://api.uselemma.ai", "--api-url")),
      verificationUri:
        "https://platform.uselemma.ai/connect/setup?user_code=ABCD-EFGH",
    };
    expect(remoteKeyLines({ remote, ...production })).toEqual([
      `GitHub Codespaces: the new ingest key exists only in this environment. Create an ingest key for project ${PROJECT_ID} under Developer → API keys at https://platform.uselemma.ai/dashboard/settings/developer, and use it as LEMMA_API_KEY, with LEMMA_PROJECT_ID=${PROJECT_ID}, on your own machine and in the deploy step below.`,
    ]);
    expect(remoteKeyLines({ remote: null, ...production })).toEqual([]);
    expect(
      remoteKeyLines({
        remote,
        projectId: PROJECT_ID,
        appEnv: appEnvFor(
          lemmaApiUrl("https://dev.api.uselemma.ai", "--api-url"),
        ),
        verificationUri: "https://dev.platform.uselemma.ai/connect/setup",
      })[0],
    ).toContain(
      `with LEMMA_PROJECT_ID=${PROJECT_ID} and LEMMA_BASE_URL=https://dev.api.uselemma.ai,`,
    );
  });
});
