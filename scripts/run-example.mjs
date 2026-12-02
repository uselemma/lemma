#!/usr/bin/env node
// Run a TypeScript example from a fresh clone: build what it depends on with
// Turbo (cached, so a second run doesn't rebuild), then start it.
//
//   pnpm example <name> [question...]
//
// <name> is a folder under examples/, such as direct-sdk or vercel-ai.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const examples = readdirSync(join(root, "examples"), { withFileTypes: true })
  .filter((entry) => {
    const manifest = join(root, "examples", entry.name, "package.json");
    return (
      entry.isDirectory() &&
      existsSync(manifest) &&
      Boolean(JSON.parse(readFileSync(manifest, "utf8")).scripts?.start)
    );
  })
  .map((entry) => entry.name)
  .sort();

const [name, ...question] = process.argv.slice(2);
if (!name || !examples.includes(name)) {
  console.error(
    `Usage: pnpm example <name> [question]\nExamples: ${examples.join(", ")}`,
  );
  process.exit(name ? 1 : 0);
}

const pkg = `@lemma/example-${name}`;
const run = (command, args) =>
  spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  }).status ?? 1;

const built = run("pnpm", [
  "exec",
  "turbo",
  "run",
  "build",
  `--filter=${pkg}^...`,
  "--output-logs=errors-only",
]);
if (built !== 0) process.exit(built);

process.exit(run("pnpm", ["--filter", pkg, "start", ...question]));
