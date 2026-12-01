import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { parseEnvAssignments, type AppEnv } from "./env-file.js";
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
  /** A file wrangler loads only for the named environment. */
  | { kind: "environment-file"; file: string; environment: string }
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

/**
 * The environment `name`, with how a Worker's dev server selects it: wrangler
 * reads an environment's own files only for `--env`, while the Cloudflare
 * Vite plugin takes `CLOUDFLARE_ENV`.
 */
export function selectedEnvironment(name: string): string {
  return `environment ${name} (\`wrangler dev --env ${name}\`, or \`CLOUDFLARE_ENV=${name}\` with the Cloudflare Vite plugin)`;
}

const DEV_SERVER =
  "the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin)";

/**
 * Suffixes of `.env.<suffix>` and `.dev.vars.<suffix>` files that hold
 * examples or backups.
 */
const NOT_ENVIRONMENTS = new Set(["example", "sample", "template", "bak"]);

/**
 * Whether the app has a `.env` file wrangler would read: `.env`,
 * `.env.local`, or one for an environment, never an example or a backup.
 */
function hasDotEnvFile(names: ReadonlySet<string>): boolean {
  return [...names].some(
    (name) =>
      name === ".env" ||
      (name.startsWith(".env.") &&
        !NOT_ENVIRONMENTS.has(name.split(".").at(-1) ?? "")),
  );
}

/** Wrangler's own switches that decide what reaches a Worker under `wrangler dev`. */
type WranglerSwitches = {
  /** `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV`, true unless set to false. */
  loadDevVarsFromDotEnv: boolean;
  /** `CLOUDFLARE_INCLUDE_PROCESS_ENV`, false unless set to true. */
  includeProcessEnv: boolean;
};

/**
 * The switches as wrangler reads them at startup: a non-empty value in the
 * shell, or else the app's `.env.local`, or else its `.env`, where a file's
 * last assignment counts.
 */
async function wranglerSwitches(
  appDir: string,
  names: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<WranglerSwitches> {
  const files = await Promise.all(
    [".env.local", ".env"]
      .filter((name) => names.has(name))
      .map(async (name) =>
        parseEnvAssignments(
          (await readFileFollowingSymlinks(join(appDir, name))) ?? "",
        ),
      ),
  );
  const value = (name: string) =>
    (env[name] ||
      files
        .map((assignments) => assignments.get(name)?.at(-1))
        .find((found) => found !== undefined))?.toLowerCase();
  return {
    loadDevVarsFromDotEnv:
      value("CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV") !== "false",
    includeProcessEnv: value("CLOUDFLARE_INCLUDE_PROCESS_ENV") === "true",
  };
}

/**
 * The shell's environment, when wrangler lets it win over `.env`: with
 * secrets declared, or `CLOUDFLARE_INCLUDE_PROCESS_ENV` true.
 */
function shellSource(
  config: WranglerConfig,
  switches: WranglerSwitches,
): OverridingSource[] {
  const keeps = config.declaresSecrets
    ? "With secrets declared in the Wrangler config, wrangler keeps what the environment sets over .env"
    : switches.includeProcessEnv
      ? "With CLOUDFLARE_INCLUDE_PROCESS_ENV=true, wrangler keeps what the environment sets over .env"
      : null;
  return keeps === null ? [] : [{ kind: "environment", keeps }];
}

/**
 * A Worker's local file, what wins over it, and the notes that say which
 * file setup uses. The dev server reads `.dev.vars` when it exists, and the
 * `.env` files otherwise, unless `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV` is
 * false. With `.dev.vars` nothing wins over it: wrangler loads no `.env`
 * file into the Worker and never the shell. Setup creates `.dev.vars` only
 * when there's no `.env` file to keep reaching the Worker. `environments`
 * are the ones the dev server can select.
 */
function workerLocalFile(input: {
  names: ReadonlySet<string>;
  config: WranglerConfig;
  switches: WranglerSwitches;
  environments: readonly string[];
}): Pick<Runtime, "envFile" | "overriding" | "notes"> {
  const { names, config, switches, environments } = input;
  if (names.has(".dev.vars")) {
    return {
      envFile: ".dev.vars",
      overriding: [],
      notes: [
        `.dev.vars: ${DEV_SERVER} reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.`,
      ],
    };
  }
  if (!switches.loadDevVarsFromDotEnv) {
    return {
      envFile: ".dev.vars",
      overriding: [],
      notes: [
        `.dev.vars: with CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false, ${DEV_SERVER} loads no .env file into the Worker, so setup uses .dev.vars.`,
      ],
    };
  }
  if (!hasDotEnvFile(names)) {
    return {
      envFile: ".dev.vars",
      overriding: [],
      notes: [
        `.dev.vars: ${DEV_SERVER} reads .dev.vars, and the app has no .env file for it to keep reading, so setup creates .dev.vars.`,
      ],
    };
  }
  return {
    envFile: ".env",
    overriding: [
      { kind: "file", file: ".env.local" },
      ...shellSource(config, switches),
      ...environments.flatMap((environment) =>
        [`.env.${environment}.local`, `.env.${environment}`].map(
          (file): OverridingSource => ({
            kind: "environment-file",
            file,
            environment,
          }),
        ),
      ),
    ],
    notes: [
      `.env: ${DEV_SERVER} reads .env files while there's no .dev.vars, so setup uses .env, which keeps the app's .env files reaching the Worker.`,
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
 * from a Worker: an undeclared secret, and each `.dev.vars.<environment>`
 * file in `devVarsFiles`.
 */
function workerWarnings(input: {
  config: WranglerConfig;
  envFile: Runtime["envFile"];
  variables: readonly string[];
  devVarsFiles: readonly { name: string; environment: string }[];
}): string[] {
  const { config, envFile, variables, devVarsFiles } = input;
  const notes: string[] = [];
  if (config.declaresSecrets) {
    notes.push(
      `Warning: the Wrangler config declares secrets, so wrangler loads ${listed(variables)} from ${envFile} only when \`secrets.required\` lists them. Add them to it.`,
    );
  }
  for (const { name, environment } of devVarsFiles) {
    notes.push(
      `Warning: for ${selectedEnvironment(environment)}, wrangler loads ${name} in place of ${envFile}, so the Worker would not see the new values there. Add ${listed(variables)} to ${name} too.`,
    );
  }
  return notes;
}

/**
 * The warnings when the Wrangler config sets a Lemma variable under `vars`.
 * One setup writes: wrangler refuses a secret whose name a deployed var
 * uses, and deploying a var deletes the secret of the same name. One setup
 * removes, `LEMMA_BASE_URL` on a production setup: the Worker would send
 * its traces to another API.
 */
function plainVarsWarnings(input: {
  configName: string;
  config: WranglerConfig;
  secretCommand: SecretCommand;
  appEnv: AppEnv;
}): string[] {
  const { configName, config, secretCommand, appEnv } = input;
  const written = appEnv.variables.filter((name) => config.varNames.has(name));
  const removed = Object.keys(appEnv.apiValues).filter(
    (name) => appEnv.apiValues[name] === null && config.varNames.has(name),
  );
  const them = (names: readonly string[]) =>
    names.length === 1 ? "it" : "them";
  return [
    ...(written.length === 0
      ? []
      : [
          `Warning: ${configName} sets ${listed(written)} under \`vars\`. Remove ${them(written)}, and redeploy if your deployment has ${them(written)}, before you run \`npx ${secretCommand}\`: wrangler refuses a secret whose name a var uses, and deploying the var deletes the secret.`,
        ]),
    ...(removed.length === 0
      ? []
      : [
          `Warning: ${configName} sets ${listed(removed)} under \`vars\`, so the Worker would send its traces to that API, not Lemma's production API. Remove ${them(removed)}.`,
        ]),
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
  appEnv: AppEnv;
  env: NodeJS.ProcessEnv;
}): Promise<Runtime> {
  const { appDir, appEnv, env } = input;
  const { variables } = appEnv;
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
  const varsWarning = plainVarsWarnings({
    configName,
    config,
    secretCommand,
    appEnv,
  });
  if (OWN_DEV_SERVER.some((name) => names.has(name))) {
    return { ...DOTENV, secretCommand, notes: varsWarning };
  }
  // `wrangler pages dev` takes no `--env`, so a Pages project reads no
  // environment's own file.
  const selectsEnvironments = !config.pages;
  const { envFile, overriding, notes } = workerLocalFile({
    names,
    config,
    switches: await wranglerSwitches(appDir, names, env),
    environments: selectsEnvironments ? config.environments : [],
  });
  return {
    envFile,
    overriding,
    secretCommand,
    notes: [
      ...notes,
      ...workerWarnings({
        config,
        envFile,
        variables,
        devVarsFiles: selectsEnvironments ? devVarsEnvironments(names) : [],
      }),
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
    : `To give the deployed Worker these values, run ${commands} ${prompt}. Each command deploys the change at once; with gradual deployments, use \`npx wrangler versions secret put\`, then deploy the newest version with \`npx wrangler versions deploy\`. For a named Wrangler environment, add \`--env <name>\` to every command.`;
}
