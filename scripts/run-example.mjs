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
import { createRequire } from "node:module";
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

// Run turbo's own Node launcher instead of `pnpm exec turbo`. No shell sits in
// between on any platform, so a question with &, |, > or " reaches turbo
// intact (on Windows, going through pnpm.cmd and cmd.exe would mangle it).
// pnpm still runs the example's start script through a shell when turbo
// starts it, so on Windows a question mixing " with & | > can break there.
const turbo = createRequire(import.meta.url).resolve("turbo/bin/turbo");
const run = (args) =>
  spawnSync(process.execPath, [turbo, ...args], {
    cwd: root,
    stdio: "inherit",
  }).status ?? 1;

if (question.length === 0) {
  console.error(
    `Pass a question: pnpm example ${name} "How do I instrument it?"\n` +
      `For the interactive prompt, see examples/README.md ("Interactive prompt").`,
  );
  process.exit(1);
}

process.exit(
  run([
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
