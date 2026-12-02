import {
  chmod,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { SETUP_COMMAND } from "./context.js";
import { EXIT_CODES } from "./errors.js";
import type { PendingSetup } from "./pending.js";
import { setupPaths } from "./setup-paths.js";
import { shellWord } from "./shell.js";
import { DEVICE_CODE, USER_CODE } from "./testing/mock-api.js";
import {
  approvedWithKey,
  cursorEntry,
  INGEST_KEY,
  printed,
  PROJECT_ID,
  rejection,
  REVOKE_ADVICE,
  runsAsRoot,
  setupRuns,
  untrackAdvice,
} from "./testing/setup-run.js";
import { posix } from "./testing/temp.js";

const { setUp } = setupRuns();

describe("start", () => {
  it("starts the handshake, saves it for wait, and returns without polling", async () => {
    const run = await setUp({});
    await run.start({
      repository: "acme/support-bot",
      framework: "vercel-ai",
      org: "acme-inc-x1y2",
      projectId: "0b7c2f1e-4d3a-4f6b-9c8d-1a2b3c4d5e6f",
    });
    expect(run.api.startBody()).toEqual({
      harness: "cursor",
      inferred: {
        project_name: "Support bot",
        agent_name: "support-bot",
        repository: "acme/support-bot",
        framework: "vercel-ai",
      },
      org_slug: "acme-inc-x1y2",
      project_id: "0b7c2f1e-4d3a-4f6b-9c8d-1a2b3c4d5e6f",
    });
    expect(run.api.paths()).toEqual(["POST /setup/device-authorizations"]);
    expect(run.opened).toEqual([
      `${run.api.url}/connect/setup?user_code=${USER_CODE}`,
    ]);
    const saved = JSON.parse(
      await readFile(run.pendingPath, "utf8"),
    ) as PendingSetup;
    expect(saved).toMatchObject({
      version: 1,
      appDir: run.app,
      harness: "cursor",
      deviceCode: DEVICE_CODE,
      userCode: USER_CODE,
      expiresAt: 1_600_000,
      interval: 5,
      nextPollAt: 1_005_000,
      existingIngestProjectId: null,
    });
    if (posix) expect((await stat(run.pendingPath)).mode & 0o777).toBe(0o600);
    expect(printed(run)).toContain(`${SETUP_COMMAND} wait`);
    expect(printed(run)).not.toContain(DEVICE_CODE);
  });

  it.skipIf(!posix)(
    "plans a symlinked .env as a private file, says so before approval, and finishes with 0",
    async () => {
      const run = await setUp({
        api: { polls: [approvedWithKey] },
        prepare: async (app) => {
          await writeFile(join(app, "real.env"), "UNTOUCHED=1\n");
          await symlink(join(app, "real.env"), join(app, ".env"));
        },
      });
      await run.start();
      const saved = setupPaths(run.home, run.app).savedKeys;
      expect(printed(run)).toContain(
        `.env: ${join(run.app, ".env")} is a symlink, so setup does not write it. After approval, setup saves LEMMA_API_KEY and LEMMA_PROJECT_ID to ${saved} (readable only by you) instead.`,
      );
      await expect(run.wait()).resolves.toEqual({ status: "approved" });
      expect(await readFile(join(run.app, "real.env"), "utf8")).toBe(
        "UNTOUCHED=1\n",
      );
      expect(await readFile(saved, "utf8")).toBe(
        `LEMMA_API_KEY=${INGEST_KEY}\nLEMMA_PROJECT_ID=${PROJECT_ID}\n`,
      );
      expect(printed(run)).toContain("Lemma setup finished.");
      expect(printed(run)).not.toContain(INGEST_KEY);
    },
  );

  it("plans a .env that git tracks as a private file, says to untrack it before approval, and finishes with 0", async () => {
    const run = await setUp({
      api: { polls: [approvedWithKey] },
      envInGit: "tracked",
      prepare: async (app) => {
        await writeFile(join(app, ".env"), "VITE_TITLE=Support\n");
      },
    });
    await run.start();
    const saved = setupPaths(run.home, run.app).savedKeys;
    const reason = `${join(run.app, ".env")} is tracked by git, so setup does not write it`;
    const advice = untrackAdvice(run.app);
    expect(printed(run)).toContain(
      `.env: ${reason}. After approval, setup saves LEMMA_API_KEY and LEMMA_PROJECT_ID to ${saved} (readable only by you) instead. ${advice}`,
    );
    await expect(run.wait()).resolves.toEqual({ status: "approved" });
    expect(await readFile(join(run.app, ".env"), "utf8")).toBe(
      "VITE_TITLE=Support\n",
    );
    expect(await readFile(saved, "utf8")).toBe(
      `LEMMA_API_KEY=${INGEST_KEY}\nLEMMA_PROJECT_ID=${PROJECT_ID}\n`,
    );
    expect(printed(run)).toContain(
      `.env: ${reason}. LEMMA_API_KEY and LEMMA_PROJECT_ID are in ${saved} (readable only by you); copy them where the app loads its environment, then delete that file. ${advice}`,
    );
    expect(printed(run)).not.toContain("Warning: git does not ignore .env");
    // This .env holds no key, so there is none to revoke.
    expect(printed(run)).not.toContain(REVOKE_ADVICE);
    expect(printed(run)).toContain("Lemma setup finished.");
    expect(printed(run)).not.toContain(INGEST_KEY);
  });

  it("warns at start and wait, before approval, when a file loaded ahead of .env or the environment already sets a Lemma variable", async () => {
    const run = await setUp({
      api: { polls: [approvedWithKey] },
      env: { LEMMA_PROJECT_ID: PROJECT_ID },
      prepare: async (app) => {
        await writeFile(
          join(app, ".env.local"),
          "LEMMA_API_KEY=lemma_sk_old\n",
        );
      },
    });
    await run.start();
    const approve = run.lines.findIndex((line) =>
      line.startsWith("Approve connecting"),
    );
    const warnings = run.lines.filter((line) => line.startsWith("Warning:"));
    expect(warnings).toEqual([
      expect.stringContaining("Warning: .env.local also sets LEMMA_API_KEY."),
      expect.stringContaining(
        "Warning: LEMMA_PROJECT_ID is already set in the environment",
      ),
    ]);
    for (const warning of warnings) {
      expect(run.lines.indexOf(warning)).toBeLessThan(approve);
    }
    run.lines.length = 0;
    await expect(run.wait()).resolves.toEqual({ status: "approved" });
    const waiting = run.lines.findIndex((line) =>
      line.startsWith("Waiting for approval"),
    );
    for (const warning of warnings) {
      expect(run.lines.indexOf(warning)).toBeGreaterThanOrEqual(0);
      expect(run.lines.indexOf(warning)).toBeLessThan(waiting);
    }
    expect(printed(run)).not.toContain("lemma_sk_old");
  });

  describe("a Cloudflare Worker", () => {
    const DEV_VARS_NOTE =
      ".dev.vars: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.";
    const DEPLOY =
      "To give the deployed Worker these values, run `npx wrangler secret put LEMMA_API_KEY` and `npx wrangler secret put LEMMA_PROJECT_ID` in this directory, and enter each value when wrangler prompts for it. Each command deploys the change at once; with gradual deployments, use `npx wrangler versions secret put`, then deploy the newest version with `npx wrangler versions deploy`. For a named Wrangler environment, add `--env <name>` to every command.";
    const KEY_LINES = `LEMMA_API_KEY=${INGEST_KEY}\nLEMMA_PROJECT_ID=${PROJECT_ID}\n`;

    /**
     * Runs start and wait in a Worker app with `files` beside its Wrangler
     * config, a stale key in the shell, and git that
     * ignores nothing.
     */
    async function workerRun(
      files: Record<string, string>,
      envInGit: "not-ignored" | "tracked" = "not-ignored",
    ) {
      const run = await setUp({
        api: { polls: [approvedWithKey] },
        envInGit,
        prepare: async (app) => {
          await writeFile(join(app, "wrangler.toml"), 'name = "support"\n');
          for (const [name, contents] of Object.entries(files)) {
            await writeFile(join(app, name), contents);
          }
        },
        env: { LEMMA_API_KEY: "lemma_sk_shell" },
      });
      await run.start();
      const approve = run.lines.findIndex((line) =>
        line.startsWith("Approve connecting"),
      );
      const beforeApproval = run.lines.slice(0, approve);
      const startLines = run.lines.splice(0);
      await expect(run.wait()).resolves.toEqual({ status: "approved" });
      // A file's mode reads differently on Windows, so the warning about
      // who can read the env file is left to its own tests.
      const warnings = new Set(
        [...startLines, ...run.lines].filter(
          (line) =>
            line.startsWith("Warning:") &&
            !line.startsWith("Warning: other users on this machine can read"),
        ),
      );
      return { run, beforeApproval, warnings };
    }

    it("writes .dev.vars when it exists, leaves .env alone, and gives the wrangler secret steps", async () => {
      const { run, beforeApproval, warnings } = await workerRun({
        ".dev.vars": "OTHER=1\n",
        ".env.local": "LEMMA_API_KEY=old\n",
        ".env": "OTHER=2\n",
      });
      expect(beforeApproval).toContain(DEV_VARS_NOTE);
      expect(await readFile(join(run.app, ".dev.vars"), "utf8")).toBe(
        `OTHER=1\n${KEY_LINES}`,
      );
      expect(await readFile(join(run.app, ".env"), "utf8")).toBe("OTHER=2\n");
      expect(run.lines).toContain(DEPLOY);
      expect(printed(run)).not.toContain("deployment's environment variables");
      // With .dev.vars, wrangler reads neither .env.local nor the shell.
      expect(warnings).toEqual(
        new Set([
          "Warning: git does not ignore .dev.vars. Add .dev.vars to .gitignore before you commit, so the key stays out of the repository.",
        ]),
      );
    });

    it("writes .env when only .env exists, so its other variables keep reaching the Worker, and warns about .env.local but not the shell", async () => {
      const { run, beforeApproval, warnings } = await workerRun({
        ".env": "OTHER=1\n",
        ".env.local": "LEMMA_API_KEY=old\n",
      });
      expect(beforeApproval).toContain(
        ".env: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .env files while there's no .dev.vars, so setup uses .env, which keeps the app's .env files reaching the Worker.",
      );
      expect(await readFile(join(run.app, ".env"), "utf8")).toBe(
        `OTHER=1\n${KEY_LINES}`,
      );
      await expect(readFile(join(run.app, ".dev.vars"))).rejects.toThrow();
      expect(run.lines).toContain(DEPLOY);
      // Wrangler merges .env.local over .env, and never reads the shell.
      expect(warnings).toEqual(
        new Set([
          "Warning: .env.local also sets LEMMA_API_KEY. The app's dev server loads it ahead of .env, so the app would keep those values. Remove LEMMA_API_KEY from .env.local.",
          "Warning: git does not ignore .env. Add .env to .gitignore before you commit, so the key stays out of the repository.",
        ]),
      );
    });

    it("warns about the shell for a Worker on .env when the config declares secrets, since wrangler then reads it", async () => {
      const { run, warnings } = await workerRun({
        "wrangler.toml": '[secrets]\nrequired = ["LEMMA_API_KEY"]\n',
        ".env.local": "LEMMA_API_KEY=old\n",
        ".env": "OTHER=1\n",
      });
      expect(await readFile(join(run.app, ".env"), "utf8")).toBe(
        `OTHER=1\n${KEY_LINES}`,
      );
      expect(warnings).toEqual(
        new Set([
          "Warning: the Wrangler config declares secrets, so wrangler loads LEMMA_API_KEY and LEMMA_PROJECT_ID from .env only when `secrets.required` lists them. Add them to it.",
          "Warning: .env.local also sets LEMMA_API_KEY. The app's dev server loads it ahead of .env, so the app would keep those values. Remove LEMMA_API_KEY from .env.local.",
          "Warning: LEMMA_API_KEY is already set in the environment setup runs in. With secrets declared in the Wrangler config, wrangler keeps what the environment sets over .env, so an app started from this shell would keep those values. Run the app without it, and remove the export where it is set.",
          "Warning: git does not ignore .env. Add .env to .gitignore before you commit, so the key stays out of the repository.",
        ]),
      );
    });

    it("saves the key privately for a Worker whose .env git tracks, creating no .dev.vars", async () => {
      const { run } = await workerRun({ ".env": "OTHER=1\n" }, "tracked");
      expect(await readFile(join(run.app, ".env"), "utf8")).toBe("OTHER=1\n");
      await expect(readFile(join(run.app, ".dev.vars"))).rejects.toThrow();
      expect(
        await readFile(setupPaths(run.home, run.app).savedKeys, "utf8"),
      ).toBe(KEY_LINES);
      expect(printed(run)).toContain("git rm --cached .env");
    });

    it("writes .env for a Worker with only .env.local, so it keeps reaching the Worker, and warns about the key there", async () => {
      const { run, warnings } = await workerRun({
        ".env.local": "OTHER=1\nLEMMA_API_KEY=old\n",
      });
      expect(await readFile(join(run.app, ".env"), "utf8")).toBe(KEY_LINES);
      expect(await readFile(join(run.app, ".env.local"), "utf8")).toBe(
        "OTHER=1\nLEMMA_API_KEY=old\n",
      );
      await expect(readFile(join(run.app, ".dev.vars"))).rejects.toThrow();
      expect(warnings).toContain(
        "Warning: .env.local also sets LEMMA_API_KEY. The app's dev server loads it ahead of .env, so the app would keep those values. Remove LEMMA_API_KEY from .env.local.",
      );
    });

    it("creates .dev.vars when the app has no .env file", async () => {
      const { run, beforeApproval, warnings } = await workerRun({});
      expect(beforeApproval).toContain(
        ".dev.vars: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .dev.vars, and the app has no .env file for it to keep reading, so setup creates .dev.vars.",
      );
      expect(await readFile(join(run.app, ".dev.vars"), "utf8")).toBe(
        KEY_LINES,
      );
      await expect(readFile(join(run.app, ".env"))).rejects.toThrow();
      expect(run.lines).toEqual(
        expect.arrayContaining([
          ".dev.vars: created with LEMMA_API_KEY and LEMMA_PROJECT_ID, readable only by you.",
          DEPLOY,
        ]),
      );
      expect(warnings).toEqual(
        new Set([
          "Warning: git does not ignore .dev.vars. Add .dev.vars to .gitignore before you commit, so the key stays out of the repository.",
        ]),
      );
    });

    it("warns about a named environment's .env file that sets a Lemma variable", async () => {
      const { warnings } = await workerRun({
        "wrangler.toml": '[env.staging]\nname = "support-staging"\n',
        ".env": "OTHER=1\n",
        ".env.staging": "LEMMA_PROJECT_ID=old\n",
      });
      expect(warnings).toContain(
        "Warning: .env.staging also sets LEMMA_PROJECT_ID. For environment staging (`wrangler dev --env staging`, or `CLOUDFLARE_ENV=staging` with the Cloudflare Vite plugin), wrangler loads it ahead of .env, so the Worker would keep those values. Remove LEMMA_PROJECT_ID from .env.staging.",
      );
    });
  });

  it("skips an .env.example that is not a file, saying so at start and wait, and never fails for it", async () => {
    const run = await setUp({
      api: { polls: [approvedWithKey] },
      prepare: async (app) => {
        await mkdir(join(app, ".env.example"));
      },
    });
    await run.start();
    const skip = `.env.example: ${join(run.app, ".env.example")} is not a regular file, so setup leaves it unchanged.`;
    expect(run.lines).toContain(skip);
    run.lines.length = 0;
    await expect(run.wait()).resolves.toEqual({ status: "approved" });
    expect(run.lines.filter((line) => line === skip)).toHaveLength(1);
    expect(run.lines.indexOf(skip)).toBeLessThan(
      run.lines.findIndex((line) => line.startsWith("Waiting for approval")),
    );
    expect(run.lines).toContain("Lemma setup finished.");
  });

  it("accepts any coding agent as `other`, announcing before approval that it prints the lemma server", async () => {
    const run = await setUp({
      api: { polls: [approvedWithKey] },
      interactive: true,
    });
    await run.start({ harness: "other" });
    expect(run.api.startBody()).toMatchObject({ harness: "other" });
    expect(printed(run)).toContain(
      "Approve connecting your coding agent to Lemma",
    );
    const reason =
      "setup has no documented MCP config format for your coding agent";
    expect(printed(run)).toContain(
      `MCP: ${reason}. After approval, setup prints the \`lemma\` server for you to add to your coding agent's MCP servers.`,
    );
    await expect(run.wait()).resolves.toEqual({ status: "approved" });
    const added = run.lines.indexOf(
      `MCP: ${reason}. Add this \`lemma\` server to your coding agent's MCP servers:`,
    );
    expect(JSON.parse(run.lines[added + 1] ?? "")).toEqual({
      mcpServers: { lemma: { url: "https://api.uselemma.ai/mcp/" } },
    });
    expect(run.lines[added + 2]).toBe(
      "Once it's added, to sign in to Lemma as yourself, follow your coding agent's steps for an MCP server that asks you to sign in.",
    );
    expect(run.interactiveCalls).toEqual([]);
    expect(printed(run)).toContain("Lemma setup finished.");
  });

  it("plans a Codex lemma server defined inline as a manual add, announces it, and finishes with 0", async () => {
    const inline = '[mcp_servers]\nlemma = { url = "https://old" }\n';
    const run = await setUp({
      api: { polls: [approvedWithKey] },
      interactive: true,
      prepare: async (_app, home) => {
        await mkdir(join(home, ".codex"), { recursive: true });
        await writeFile(join(home, ".codex", "config.toml"), inline);
      },
    });
    await run.start({ harness: "codex" });
    expect(printed(run)).toContain(
      "in a form setup cannot edit (use a `[mcp_servers.lemma]` table), so setup does not edit it. After approval, setup prints the `lemma` server for you to add to Codex's MCP servers.",
    );
    await expect(run.wait()).resolves.toEqual({ status: "approved" });
    expect(run.lines).toContain(
      '[mcp_servers.lemma]\nurl = "https://api.uselemma.ai/mcp/"',
    );
    expect(run.lines).toContain(
      `Once it's added, to sign in to Lemma as yourself, run \`(cd ${shellWord(run.app)} && codex mcp login lemma)\` in a terminal.`,
    );
    // The server is not in place, so setup does not run its sign-in.
    expect(run.interactiveCalls).toEqual([]);
    expect(
      await readFile(join(run.home, ".codex", "config.toml"), "utf8"),
    ).toBe(inline);
    expect(printed(run)).toContain("Lemma setup finished.");
  });

  it.skipIf(!posix || runsAsRoot)(
    "exits 1 from wait when the MCP write fails, printing the lemma server to add by hand",
    async () => {
      const run = await setUp({
        api: { polls: [approvedWithKey] },
        prepare: async (_app, home) => {
          await mkdir(join(home, ".cursor"), { recursive: true });
        },
      });
      await run.start();
      expect(printed(run)).not.toContain("After approval, setup prints");
      await chmod(join(run.home, ".cursor"), 0o500);
      const error = await rejection(run.wait());
      await chmod(join(run.home, ".cursor"), 0o700);
      expect(error.exitCode).toBe(EXIT_CODES.failure);
      expect(await readFile(join(run.app, ".env"), "utf8")).toContain(
        INGEST_KEY,
      );
      await expect(cursorEntry(run.home)).rejects.toThrow();
      expect(printed(run)).toMatch(
        /MCP: setup could not place the Lemma MCP server \(.+\)\. Add this `lemma` server to Cursor's MCP servers:/,
      );
      expect(printed(run)).toContain(
        `Once it's added, to sign in to Lemma as yourself, run \`(cd ${shellWord(run.app)} && agent mcp login lemma)\` in a terminal, or sign in to \`lemma\` from Cursor's MCP settings.`,
      );
      expect(printed(run)).not.toContain("Lemma setup finished.");
    },
  );
});
