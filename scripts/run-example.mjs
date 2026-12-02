#!/usr/bin/env node
// Ask a TypeScript example one question from a fresh clone. Turbo's `start`
// task builds what the example depends on (cached after the first run), then
// starts it.
//
//   pnpm example <name> <question>
//
// <name> is a folder under examples/, such as direct-sdk or vercel-ai.
//
// A question is required. Turbo doesn't pass typed input to a task in its
// stream UI, and an interactive task needs its full-screen UI, so an example's
// interactive prompt can't run through `turbo run start`. examples/README.md
// ("Interactive prompt") documents that path once.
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
    `Usage: pnpm example <name> <question>\nExamples: ${examples.join(", ")}`,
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

if (question.length === 0) {
  console.error(
    `Pass a question: pnpm example ${name} "How do I instrument it?"\n` +
      `For the interactive prompt, see examples/README.md ("Interactive prompt").`,
  );
  process.exit(1);
}

process.exit(
  run("pnpm", [
    "exec",
    "turbo",
    "run",
    "start",
    `--filter=${pkg}`,
    // Keep the shell's LEMMA_* / OPENAI_* keys; strict mode would drop them.
    "--env-mode=loose",
    "--ui=stream",
    "--log-prefix=none",
    "--",
    ...question,
  ]),
);
