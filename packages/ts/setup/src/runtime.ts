import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { readFileFollowingSymlinks } from "./files.js";
import { listed } from "./shared.js";

/** The wrangler command that sets one deployed secret. */
type SecretCommand = "wrangler secret put" | "wrangler pages secret put";

/**
 * How the app loads the variables setup writes, locally and once deployed,
 * decided from the files in the app directory.
 */
export type Runtime = {
  /** The file the local dev server loads; setup writes it. */
  envFile: ".env" | ".dev.vars";
  /** How secrets reach the deployment through wrangler, or null. */
  secretCommand: SecretCommand | null;
  /** Lines that say, before approval, what setup does about the runtime. */
  notes: readonly string[];
};

/** Next.js, Vite, dotenv, `node --env-file`, and python-dotenv. */
const DOTENV: Runtime = { envFile: ".env", secretCommand: null, notes: [] };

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
 * Keys in a Wrangler config, matched where a key can start, at a line's
 * start or after `{` or `,` in JSON, so a commented-out key doesn't count.
 */
const PAGES_CONFIG =
  /^\s*pages_build_output_dir\s*=|(^|[{,])\s*"pages_build_output_dir"\s*:/m;
const DECLARES_SECRETS =
  /^\s*(\[secrets\]|secrets\s*[.=])|(^|[{,])\s*"secrets"\s*:/m;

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
 * What setup says, before approval, about a Worker's local files and the
 * `variables` it writes there.
 */
function workerNotes(
  names: ReadonlySet<string>,
  config: string | null,
  variables: readonly string[],
) {
  const notes = [
    ".dev.vars: the Worker's dev server (`wrangler dev`, `wrangler pages dev`, or the Cloudflare Vite plugin) reads .dev.vars and ignores .env files once .dev.vars exists, so setup uses .dev.vars in place of .env.",
  ];
  if (!names.has(".dev.vars")) {
    // Without `.dev.vars`, wrangler loads `.env` and `.env.local` by default.
    const loaded = [".env", ".env.local"].filter((name) => names.has(name));
    if (loaded.length > 0) {
      notes.push(
        `Once setup creates .dev.vars, ${listed(loaded)} stop${loaded.length === 1 ? "s" : ""} reaching the Worker: copy the variables the Worker reads from there to .dev.vars, leaving out the Lemma variables setup writes.`,
      );
    }
  }
  if (config !== null && DECLARES_SECRETS.test(config)) {
    notes.push(
      `Warning: the Wrangler config declares secrets, so wrangler loads from .dev.vars only the keys \`secrets.required\` lists. Add ${listed(variables)} to it.`,
    );
  }
  for (const { name, environment } of devVarsEnvironments(names)) {
    notes.push(
      `Warning: for environment ${environment} (\`--env ${environment}\` or \`CLOUDFLARE_ENV=${environment}\`), wrangler loads ${name} in place of .dev.vars, so the Worker would not see the new values there. Add ${listed(variables)} to ${name} too.`,
    );
  }
  return notes;
}

/**
 * The app's runtime. Two decisions, each from its own files: a Wrangler
 * config means deploy secrets go through wrangler, and the local file is
 * `.dev.vars` unless a framework whose dev server runs in Node is there too.
 * The notes name the `variables` setup writes.
 */
export async function detectRuntime(
  appDir: string,
  variables: readonly string[],
): Promise<Runtime> {
  const names = new Set(await readdir(appDir).catch(() => [] as string[]));
  const wranglerConfig = WRANGLER_CONFIGS.find((name) => names.has(name));
  if (wranglerConfig === undefined) return DOTENV;
  const config = await readFileFollowingSymlinks(join(appDir, wranglerConfig));
  const secretCommand: SecretCommand =
    config !== null && PAGES_CONFIG.test(config)
      ? "wrangler pages secret put"
      : "wrangler secret put";
  if (OWN_DEV_SERVER.some((name) => names.has(name))) {
    return { ...DOTENV, secretCommand };
  }
  return {
    envFile: ".dev.vars",
    secretCommand,
    notes: workerNotes(names, config, variables),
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
