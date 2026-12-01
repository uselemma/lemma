import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { deployStep, detectRuntime } from "./runtime.js";
import { temporaryDirectories } from "./testing/temp.js";

const tempDir = temporaryDirectories("lemma-setup-runtime-");
const VARIABLES = ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"];
const WORKER_NOTE =
  ".dev.vars: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.";
const SECRETS_NOTE =
  "Warning: the Wrangler config declares secrets, so wrangler loads from .dev.vars only the keys `secrets.required` lists. Add LEMMA_API_KEY and LEMMA_PROJECT_ID to it.";

function runtimeOf(appDir: string) {
  return detectRuntime(appDir, VARIABLES);
}

async function appWith(files: Record<string, string>): Promise<string> {
  const appDir = await tempDir();
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(appDir, name), contents);
  }
  return appDir;
}

describe("the app's runtime", () => {
  it("loads .env when no Wrangler config is in the app directory", async () => {
    const runtime = await runtimeOf(await tempDir());
    expect(runtime).toEqual({
      envFile: ".env",
      secretCommand: null,
      notes: [],
    });
    expect(deployStep(runtime, VARIABLES)).toBe(
      "Before you deploy, add LEMMA_API_KEY and LEMMA_PROJECT_ID to your deployment's environment variables or secrets.",
    );
  });

  it.each(["wrangler.json", "wrangler.jsonc", "wrangler.toml"])(
    "is a Worker with %s, which loads .dev.vars and takes secrets from wrangler",
    async (config) => {
      const runtime = await runtimeOf(await appWith({ [config]: "" }));
      expect(runtime).toEqual({
        envFile: ".dev.vars",
        secretCommand: "wrangler secret put",
        notes: [WORKER_NOTE],
      });
      expect(deployStep(runtime, [...VARIABLES, "LEMMA_BASE_URL"])).toBe(
        "To give the deployed Worker these values, run `npx wrangler secret put LEMMA_API_KEY`, `npx wrangler secret put LEMMA_PROJECT_ID`, and `npx wrangler secret put LEMMA_BASE_URL` in this directory, and enter each value when wrangler prompts for it. Each command deploys the change at once; with gradual deployments, use `npx wrangler versions secret put`. For a named Wrangler environment, add `--env <name>` to each.",
      );
    },
  );

  it("names .env and .env.local, which wrangler loads by default, only when setup is about to create .dev.vars", async () => {
    const creating = await runtimeOf(
      await appWith({
        "wrangler.toml": "",
        ".env": "OTHER=1\n",
        ".env.local": "OTHER=2\n",
        ".env.production": "OTHER=3\n",
        ".env.keys": "KEY=4\n",
      }),
    );
    expect(creating.notes).toEqual([
      WORKER_NOTE,
      "Once setup creates .dev.vars, .env and .env.local stop reaching the Worker: copy the variables the Worker reads from there to .dev.vars, leaving out the Lemma variables setup writes.",
    ]);
    const existing = await runtimeOf(
      await appWith({
        "wrangler.toml": "",
        ".env": "OTHER=1\n",
        ".dev.vars": "OTHER=1\n",
      }),
    );
    expect(existing.notes).toEqual([WORKER_NOTE]);
  });

  it.each([
    ["wrangler.toml", 'pages_build_output_dir = "dist"\n'],
    ["wrangler.jsonc", '{\n  "pages_build_output_dir": "dist"\n}\n'],
  ])(
    "uses the Pages command and redeploy step for a Pages %s",
    async (config, contents) => {
      const runtime = await runtimeOf(
        await appWith({ [config]: contents }),
      );
      expect(runtime.secretCommand).toBe("wrangler pages secret put");
      expect(deployStep(runtime, ["LEMMA_API_KEY"])).toBe(
        "To give the Pages project these values, run `npx wrangler pages secret put LEMMA_API_KEY` in this directory, and enter each value when wrangler prompts for it. They reach deployments made after you set them, so redeploy; add `--env preview` for preview deployments.",
      );
    },
  );

  it.each([
    ["wrangler.toml", '[secrets]\nrequired = ["OPENAI_API_KEY"]\n'],
    ["wrangler.toml", 'secrets.required = ["OPENAI_API_KEY"]\n'],
    ["wrangler.jsonc", '{\n  "secrets": { "required": ["OPENAI_API_KEY"] }\n}\n'],
  ])(
    "names secrets.required when %s declares secrets",
    async (config, contents) => {
      const runtime = await runtimeOf(
        await appWith({ [config]: contents }),
      );
      expect(runtime.notes).toEqual([WORKER_NOTE, SECRETS_NOTE]);
    },
  );

  it.each([
    ["wrangler.toml", '# pages_build_output_dir = "dist"\n# secrets are required\n'],
    ["wrangler.jsonc", '{\n  // "pages_build_output_dir": "dist",\n  // "secrets": {}\n}\n'],
  ])("ignores keys commented out in %s", async (config, contents) => {
    const runtime = await runtimeOf(
      await appWith({ [config]: contents }),
    );
    expect(runtime.notes).toEqual([WORKER_NOTE]);
    expect(runtime.secretCommand).toBe("wrangler secret put");
  });

  it("reads the config wrangler itself would use when there are several", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": 'pages_build_output_dir = "dist"\n',
        "wrangler.json": "{}\n",
      }),
    );
    expect(runtime.secretCommand).toBe("wrangler secret put");
  });

  it.each([
    "next.config.mjs",
    "next.config.mts",
    "svelte.config.js",
    "nuxt.config.cts",
  ])(
    "keeps .env, with the wrangler deploy step, when %s runs its own dev server beside a Wrangler config",
    async (framework) => {
      const runtime = await runtimeOf(
        await appWith({ "wrangler.jsonc": "{}\n", [framework]: "" }),
      );
      expect(runtime).toEqual({
        envFile: ".env",
        secretCommand: "wrangler secret put",
        notes: [],
      });
    },
  );

  it("keeps .env with the Pages command for a framework beside a Pages config", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": 'pages_build_output_dir = ".svelte-kit/cloudflare"\n',
        "svelte.config.js": "",
      }),
    );
    expect(runtime).toMatchObject({
      envFile: ".env",
      secretCommand: "wrangler pages secret put",
    });
  });

  it.each(["react-router.config.ts", "astro.config.mjs"])(
    "treats %s on Workers as a Worker, since its dev server runs in workerd",
    async (framework) => {
      const runtime = await runtimeOf(
        await appWith({ "wrangler.jsonc": "{}\n", [framework]: "" }),
      );
      expect(runtime.envFile).toBe(".dev.vars");
    },
  );

  it("warns about each .dev.vars.<environment>, never an example, a backup, or a dotted name", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": "",
        ".dev.vars.staging": "",
        ".dev.vars.example": "",
        ".dev.vars.sample": "",
        ".dev.vars.bak": "",
        ".dev.vars.local.example": "",
        ".dev.vars": "",
      }),
    );
    expect(runtime.notes).toEqual([
      WORKER_NOTE,
      "Warning: for environment staging (`--env staging` or `CLOUDFLARE_ENV=staging`), wrangler loads .dev.vars.staging in place of .dev.vars, so the Worker would not see the new values there. Add LEMMA_API_KEY and LEMMA_PROJECT_ID to .dev.vars.staging too.",
    ]);
  });

  it("looks only in the app directory itself", async () => {
    const appDir = await tempDir();
    await mkdir(join(appDir, "worker"));
    await writeFile(join(appDir, "worker", "wrangler.toml"), "");
    await expect(runtimeOf(appDir)).resolves.toMatchObject({
      envFile: ".env",
    });
  });
});
