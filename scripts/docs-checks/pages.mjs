import { readdir } from "node:fs/promises";

/** How many .mdx pages are under `docsDir`; the CLI reports no denominator of its own. */
export async function countPages(docsDir) {
  const entries = await readdir(docsDir, { recursive: true });
  return entries.filter((e) => e.endsWith(".mdx") && !e.split(/[\\/]/).includes("node_modules")).length;
}
