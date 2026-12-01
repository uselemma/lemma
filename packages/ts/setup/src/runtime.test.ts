import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { deployStep, detectRuntime, type Runtime } from "./runtime.js";
import { temporaryDirectories } from "./testing/temp.js";

const tempDir = temporaryDirectories("lemma-setup-runtime-");
const VARIABLES = ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"];
const WORKER_NOTE =
  ".dev.vars: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.";
const ENV_NOTE =
  ".env: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .env while there's no .dev.vars, so setup writes .env and the app's other variables there keep reaching the Worker.";
const SECRETS_NOTE =
  "Warning: the Wrangler config declares secrets, so wrangler loads from .dev.vars only the keys `secrets.required` lists. Add LEMMA_API_KEY and LEMMA_PROJECT_ID to it.";

/** What wins over `.env` for Next.js, Vite, and dotenv loaders. */
const DOTENV_SOURCES: Runtime["overriding"] = [
  { kind: "file", file: ".env.development.local" },
  { kind: "file", file: ".env.local" },
  { kind: "file", file: ".env.development" },
  {
    kind: "environment",
    keeps:
      "dotenv, `node --env-file`, python-dotenv, Next.js, and Vite keep what the environment sets over .env",
  },
];
const ENV_LOCAL = { kind: "file", file: ".env.local" } as const;

function runtimeOf(appDir: string, env: NodeJS.ProcessEnv = {}) {
  return detectRuntime({ appDir, variables: VARIABLES, env });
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
      overriding: DOTENV_SOURCES,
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
        overriding: [],
        secretCommand: "wrangler secret put",
        notes: [WORKER_NOTE],
      });
      expect(deployStep(runtime, [...VARIABLES, "LEMMA_BASE_URL"])).toBe(
        "To give the deployed Worker these values, run `npx wrangler secret put LEMMA_API_KEY`, `npx wrangler secret put LEMMA_PROJECT_ID`, and `npx wrangler secret put LEMMA_BASE_URL` in this directory, and enter each value when wrangler prompts for it. Each command deploys the change at once; with gradual deployments, use `npx wrangler versions secret put`. For a named Wrangler environment, add `--env <name>` to each.",
      );
    },
  );

  it("uses .dev.vars when it exists, even beside .env", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": "",
        ".env": "OTHER=1\n",
        ".env.local": "OTHER=2\n",
        ".dev.vars": "OTHER=3\n",
      }),
    );
    expect(runtime).toMatchObject({
      envFile: ".dev.vars",
      overriding: [],
      notes: [WORKER_NOTE],
    });
  });

  it("writes .env when only .env exists, so its other variables keep reaching the Worker", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": '[secrets]\nrequired = ["OPENAI_API_KEY"]\n',
        ".env": "OTHER=1\n",
        ".env.local": "OTHER=2\n",
        ".dev.vars.staging": "",
      }),
    );
    expect(runtime).toEqual({
      envFile: ".env",
      overriding: [
        ENV_LOCAL,
        {
          kind: "environment",
          keeps:
            "With secrets declared in the Wrangler config, wrangler keeps what the environment sets over .env",
        },
      ],
      secretCommand: "wrangler secret put",
      notes: [
        ENV_NOTE,
        "Warning: the Wrangler config declares secrets, so wrangler loads from .env only the keys `secrets.required` lists. Add LEMMA_API_KEY and LEMMA_PROJECT_ID to it.",
        "Warning: for environment staging (`--env staging` or `CLOUDFLARE_ENV=staging`), wrangler loads .dev.vars.staging in place of .env, so the Worker would not see the new values there. Add LEMMA_API_KEY and LEMMA_PROJECT_ID to .dev.vars.staging too.",
      ],
    });
  });

  it("lets the shell win over a Worker's .env only when wrangler reads it", async () => {
    const appDir = await appWith({ "wrangler.toml": "", ".env": "OTHER=1\n" });
    await expect(runtimeOf(appDir)).resolves.toMatchObject({
      envFile: ".env",
      overriding: [ENV_LOCAL],
    });
    await expect(
      runtimeOf(appDir, { CLOUDFLARE_INCLUDE_PROCESS_ENV: "TRUE" }),
    ).resolves.toMatchObject({
      overriding: [
        ENV_LOCAL,
        {
          kind: "environment",
          keeps:
            "With CLOUDFLARE_INCLUDE_PROCESS_ENV=true, wrangler keeps what the environment sets over .env",
        },
      ],
    });
    // With .dev.vars, wrangler reads neither .env.local nor the shell.
    await writeFile(join(appDir, ".dev.vars"), "OTHER=1\n");
    await expect(
      runtimeOf(appDir, { CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" }),
    ).resolves.toMatchObject({ envFile: ".dev.vars", overriding: [] });
  });

  it("creates .dev.vars when neither file exists, naming .env.local, which then stops reaching the Worker", async () => {
    const runtime = await runtimeOf(
      await appWith({
        "wrangler.toml": "",
        ".env.local": "OTHER=2\n",
        ".env.production": "OTHER=3\n",
      }),
    );
    expect(runtime).toMatchObject({
      envFile: ".dev.vars",
      overriding: [],
      notes: [
        WORKER_NOTE,
        "Once setup creates .dev.vars, .env.local stops reaching the Worker: copy the variables the Worker reads from there to .dev.vars, leaving out the Lemma variables setup writes.",
      ],
    });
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
        overriding: DOTENV_SOURCES,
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

  it.each([
    ["wrangler.toml", '[vars]\nLEMMA_API_KEY = "x"\nOTHER = "y"\n', ["LEMMA_API_KEY"]],
    ["wrangler.toml", '[env.staging.vars]\nLEMMA_PROJECT_ID = "p"\n', ["LEMMA_PROJECT_ID"]],
    ["wrangler.toml", 'vars.LEMMA_API_KEY = "x"\n', ["LEMMA_API_KEY"]],
    ["wrangler.toml", 'vars = { OTHER = "a,b", "LEMMA_API_KEY" = "x" }\n', ["LEMMA_API_KEY"]],
    ["wrangler.toml", "[vars]\n'LEMMA_API_KEY' = \"x\"\n", ["LEMMA_API_KEY"]],
    ["wrangler.toml", 'env.staging.vars.LEMMA_API_KEY = "x"\n', ["LEMMA_API_KEY"]],
    [
      "wrangler.toml",
      '[vars]\nLEMMA_PROJECT_ID = "p"\nLEMMA_API_KEY = "x"\n',
      ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"],
    ],
    [
      "wrangler.jsonc",
      '{\n  // "vars": { "LEMMA_PROJECT_ID": "p" },\n  "route": "https://example.com//x",\n  "vars": { "LEMMA_API_KEY": "x", /* , } */ "OTHER": "y", },\n}\n',
      ["LEMMA_API_KEY"],
    ],
    [
      "wrangler.json",
      '{ "env": { "staging": { "vars": { "LEMMA_PROJECT_ID": "p" } } } }\n',
      ["LEMMA_PROJECT_ID"],
    ],
    [
      "wrangler.json",
      '{ "vars": { "NOTE": "a \\" // b", "LEMMA_API_KEY": "k" } }\n',
      ["LEMMA_API_KEY"],
    ],
    [
      "wrangler.jsonc",
      `\uFEFF{ "name": "x",${" /**/".repeat(40)} "vars": { "LEMMA_API_KEY": "k", }, }\n`,
      ["LEMMA_API_KEY"],
    ],
  ])(
    "warns when %s sets a variable setup writes under vars (%#)",
    async (config, contents, found) => {
      const runtime = await runtimeOf(await appWith({ [config]: contents }));
      const them = found.length === 1 ? "it" : "them";
      expect(runtime.notes.at(-1)).toBe(
        `Warning: ${config} sets ${found.join(" and ")} under \`vars\`. Remove ${them}, and redeploy if your deployment has ${them}, before you run \`npx wrangler secret put\`: wrangler refuses a secret whose name a var uses, and deploying the var deletes the secret.`,
      );
    },
  );

  it.each([
    [
      "wrangler.toml",
      '[vars]\n# LEMMA_API_KEY = "x"\nLEMMA_DEBUG = "1"\n[[d1_databases]]\nLEMMA_PROJECT_ID = "p"\n',
    ],
    [
      "wrangler.jsonc",
      '{\n  // "vars": { "LEMMA_API_KEY": "x" },\n  "vars": { "LEMMA_DEBUG": "1" }\n}\n',
    ],
    [
      "wrangler.toml",
      '[vars]\nNOTE = """\nLEMMA_PROJECT_ID = "p"\n"""\nOTHER = { text = "a, LEMMA_API_KEY = b" }\n',
    ],
    ["wrangler.json", '{ "vars": { "LEMMA_API_KEY": '],
  ])(
    "leaves %s alone when no variable setup writes is a var, or it can't be read (%#)",
    async (config, contents) => {
      const runtime = await runtimeOf(await appWith({ [config]: contents }));
      expect(runtime.notes).toEqual([WORKER_NOTE]);
    },
  );

  it("warns about a var with the Pages command, and beside a framework that keeps .env", async () => {
    const pages = await runtimeOf(
      await appWith({
        "wrangler.toml":
          'pages_build_output_dir = "dist"\n[vars]\nLEMMA_API_KEY = "x"\n',
        "svelte.config.js": "",
      }),
    );
    expect(pages).toMatchObject({
      envFile: ".env",
      notes: [
        "Warning: wrangler.toml sets LEMMA_API_KEY under `vars`. Remove it, and redeploy if your deployment has it, before you run `npx wrangler pages secret put`: wrangler refuses a secret whose name a var uses, and deploying the var deletes the secret.",
      ],
    });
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
