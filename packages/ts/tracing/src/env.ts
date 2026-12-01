/**
 * Runs a `process.env` read, and returns undefined where the environment
 * can't be read: the runtime has no `process` global, or denies access to
 * it. Callers keep literal `process.env.NAME` reads, so a value a bundler
 * inlined is still used.
 */
export function readEnv(read: () => string | undefined): string | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
