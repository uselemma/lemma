import { spawn } from "node:child_process";

/**
 * Runs a command and always resolves. The command gets its own process group,
 * so a timeout kills `npx` and everything it started (such as `mint`), and the
 * promise resolves at the timeout instead of waiting for pipes a grandchild holds.
 */
export function exec(cmd, args, { cwd, timeoutMs, env } = {}) {
  return new Promise((resolve) => {
    let stdout = "", stderr = "", timedOut = false, settled = false, timer = null;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, detached: true });
    } catch (error) {
      return resolve({ code: null, stdout, stderr, timedOut, error: error.message });
    }
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        done({ code: null, stdout, stderr, timedOut });
      }, timeoutMs);
    }
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (error) => done({ code: null, stdout, stderr, timedOut, error: error.message }));
    child.on("close", (code) => done({ code: timedOut ? null : code, stdout, stderr, timedOut }));
  });
}
