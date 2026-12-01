import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { readFileFollowingSymlinks } from "./files.js";
import { listed } from "./shared.js";
import { readWranglerConfig, type WranglerConfig } from "./wrangler-config.js";

/** The wrangler command that sets one deployed secret. */
type SecretCommand = "wrangler secret put" | "wrangler pages secret put";

/**
 * A source the dev server takes a variable from ahead of the env file: a
 * file in the app directory, or the environment it runs in. `keeps` names
 * who lets the environment win, and when.
 */
export type OverridingSource =
  | { kind: "file"; file: string }
  | { kind: "environment"; keeps: string };

/**
 * How the app loads the variables setup writes, locally and once deployed,
 * decided from the files in the app directory and the environment setup
 * runs in.
 */
export type Runtime = {
  /** The file the local dev server loads; setup writes it. */
  envFile: ".env" | ".dev.vars";
  /** The sources the dev server takes a variable from ahead of `envFile`. */
  overriding: readonly OverridingSource[];
  /** How secrets reach the deployment through wrangler, or null. */
  secretCommand: SecretCommand | null;
  /** Lines that say, before approval, what setup does about the runtime. */
  notes: readonly string[];
};

/**
 * Next.js, Vite, dotenv, `node --env-file`, and python-dotenv. In
 * development Next.js and Vite-based frameworks load these files ahead of
 * `.env`, in Next.js's order, and every loader keeps what the environment
 * already sets.
 */
const DOTENV: Runtime = {
  envFile: ".env",
  overriding: [
    { kind: "file", file: ".env.development.local" },
    { kind: "file", file: ".env.local" },
    { kind: "file", file: ".env.development" },
    {
      kind: "environment",
      keeps:
        "dotenv, `node --env-file`, python-dotenv, Next.js, and Vite keep what the environment sets over .env",
    },
  ],
  secretCommand: null,
  notes: [],
};

const DEV_SERVER =
  "the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin)";

/**
 * The shell's environment, when wrangler lets it win over `.env`: with
 * secrets declared, or `CLOUDFLARE_INCLUDE_PROCESS_ENV` true.
 */
function shellSource(
  config: WranglerConfig,
  env: NodeJS.ProcessEnv,
): OverridingSource[] {
  const keeps = config.declaresSecrets
    ? "With secrets declared in the Wrangler config, wrangler keeps what the environment sets over .env"
    : env.CLOUDFLARE_INCLUDE_PROCESS_ENV?.toLowerCase() === "true"
      ? "With CLOUDFLARE_INCLUDE_PROCESS_ENV=true, wrangler keeps what the environment sets over .env"
      : null;
  return keeps === null ? [] : [{ kind: "environment", keeps }];
}

/**
 * A Worker's local file, what wins over it, and the notes that say which
 * file setup uses. The dev server reads `.dev.vars` when it exists, and
 * `.env` and `.env.local` otherwise. With `.dev.vars` nothing wins over it:
 * wrangler reads no `.env` file and never the shell. Setup creates
 * `.dev.vars` only when there's no `.env`, since that would stop `.env`
 * reaching the Worker.
 */
function workerLocalFile(input: {
  names: ReadonlySet<string>;
  config: WranglerConfig;
  env: NodeJS.ProcessEnv;
}): Pick<Runtime, "envFile" | "overriding" | "notes"> {
  const { names, config, env } = input;
  const devVars = `.dev.vars: ${DEV_SERVER} reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.`;
  if (names.has(".dev.vars")) {
    return { envFile: ".dev.vars", overriding: [], notes: [devVars] };
  }
  if (!names.has(".env")) {
    return {
      envFile: ".dev.vars",
      overriding: [],
      notes: names.has(".env.local")
        ? [
            devVars,
            "Once setup creates .dev.vars, .env.local stops reaching the Worker: copy the variables the Worker reads from there to .dev.vars, leaving out the Lemma variables setup writes.",
          ]
        : [devVars],
    };
  }
  return {
    envFile: ".env",
    overriding: [
      { kind: "file", file: ".env.local" },
      ...shellSource(config, env),
    ],
    notes: [
      `.env: ${DEV_SERVER} reads .env while there's no .dev.vars, so setup uses .env, and the app's other variables there keep reaching the Worker.`,
    ],
  };
}

/** In wrangler's own lookup order, so the file read is the one it uses. */
const WRANGLER_CONFIGS = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"];

/**
 * Config files of frameworks whose dev server runs server code in Node and
 * loads `.env` itself, even beside a Wrangler config; `.dev.vars` reaches
 * only the Worker's bindings there. Astro and React Router on Cloudflare run
 * their dev server in workerd through the Cloudflare Vite plugin, so they
 * are Workers here. Every script extension counts: a false match leaves the
 * app on `.env`, which wrangler also loads while `.dev.vars` doesn't exist.
 */
const OWN_DEV_SERVER = ["next.config", "svelte.config", "nuxt.config"].flatMap(
  (stem) =>
    ["js", "cjs", "mjs", "ts", "cts", "mts"].map((ext) => `${stem}.${ext}`),
);

/** Suffixes of `.dev.vars.<suffix>` files that hold examples or backups. */
const NOT_ENVIRONMENTS = new Set(["example", "sample", "template", "bak"]);

/**
 * The `.dev.vars.<environment>` files in `names`, by environment. An
 * environment name has no dot, so `.dev.vars.local.example` is not one.
 */
function devVarsEnvironments(names: ReadonlySet<string>) {
  return [...names]
    .filter((name) => name.startsWith(".dev.vars."))
    .map((name) => ({ name, environment: name.slice(".dev.vars.".length) }))
    .filter(
      ({ environment }) =>
        !environment.includes(".") && !NOT_ENVIRONMENTS.has(environment),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The warnings about what keeps the `variables` setup writes to `envFile`
 * from a Worker: an undeclared secret, and an environment's own file.
 */
function workerWarnings(input: {
  names: ReadonlySet<string>;
  config: WranglerConfig;
  envFile: Runtime["envFile"];
  variables: readonly string[];
}): string[] {
  const { names, config, envFile, variables } = input;
  const notes: string[] = [];
  if (config.declaresSecrets) {
    notes.push(
      `Warning: the Wrangler config declares secrets, so wrangler loads from ${envFile} only the keys \`secrets.required\` lists. Add ${listed(variables)} to it.`,
    );
  }
  for (const { name, environment } of devVarsEnvironments(names)) {
    notes.push(
      `Warning: for environment ${environment} (\`--env ${environment}\` or \`CLOUDFLARE_ENV=${environment}\`), wrangler loads ${name} in place of ${envFile}, so the Worker would not see the new values there. Add ${listed(variables)} to ${name} too.`,
    );
  }
  return notes;
}

/**
 * The warning, when the Wrangler config sets any of `variables` under
 * `vars`: wrangler refuses a secret whose name a deployed var uses, and
 * deploying a var deletes the secret of the same name.
 */
function plainVarsWarning(input: {
  configName: string;
  config: WranglerConfig;
  secretCommand: SecretCommand;
  variables: readonly string[];
}): string[] {
  const { configName, config, secretCommand, variables } = input;
  const found = variables.filter((name) => config.varNames.has(name));
  if (found.length === 0) return [];
  const them = found.length === 1 ? "it" : "them";
  return [
    `Warning: ${configName} sets ${listed(found)} under \`vars\`. Remove ${them}, and redeploy if your deployment has ${them}, before you run \`npx ${secretCommand}\`: wrangler refuses a secret whose name a var uses, and deploying the var deletes the secret.`,
  ];
}

/**
 * The app's runtime. Two decisions, each from its own files: a Wrangler
 * config means deploy secrets go through wrangler, and a Worker's local file
 * is `.dev.vars` or `.env` unless a framework whose dev server runs in Node
 * is there too. The notes name the `variables` setup writes; `env` is the
 * environment setup runs in, which a Worker's dev server may read.
 */
export async function detectRuntime(input: {
  appDir: string;
  variables: readonly string[];
  env: NodeJS.ProcessEnv;
}): Promise<Runtime> {
  const { appDir, variables, env } = input;
  const names = new Set(await readdir(appDir).catch(() => [] as string[]));
  const configName = WRANGLER_CONFIGS.find((name) => names.has(name));
  if (configName === undefined) return DOTENV;
  const config = readWranglerConfig(
    configName,
    await readFileFollowingSymlinks(join(appDir, configName)),
  );
  const secretCommand: SecretCommand = config.pages
    ? "wrangler pages secret put"
    : "wrangler secret put";
  const varsWarning = plainVarsWarning({
    configName,
    config,
    secretCommand,
    variables,
  });
  if (OWN_DEV_SERVER.some((name) => names.has(name))) {
    return { ...DOTENV, secretCommand, notes: varsWarning };
  }
  const { envFile, overriding, notes } = workerLocalFile({
    names,
    config,
    env,
  });
  return {
    envFile,
    overriding,
    secretCommand,
    notes: [
      ...notes,
      ...workerWarnings({ names, config, envFile, variables }),
      ...varsWarning,
    ],
  };
}

/** The step that puts `variables` into the deployment. */
export function deployStep(
  runtime: Runtime,
  variables: readonly string[],
): string {
  const { secretCommand } = runtime;
  if (secretCommand === null) {
    return `Before you deploy, add ${listed(variables)} to your deployment's environment variables or secrets.`;
  }
  const commands = listed(
    variables.map((name) => `\`npx ${secretCommand} ${name}\``),
  );
  const prompt = `in this directory, and enter each value when wrangler prompts for it`;
  return secretCommand === "wrangler pages secret put"
    ? `To give the Pages project these values, run ${commands} ${prompt}. They reach deployments made after you set them, so redeploy; add \`--env preview\` for preview deployments.`
    : `To give the deployed Worker these values, run ${commands} ${prompt}. Each command deploys the change at once; with gradual deployments, use \`npx wrangler versions secret put\`. For a named Wrangler environment, add \`--env <name>\` to each.`;
}
