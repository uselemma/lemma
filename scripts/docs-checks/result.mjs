// One check's outcome. A required check that could not run blocks the same
// way a failure does, so `not_run` is never folded into `passed`.

export const STATUSES = ["passed", "failed", "not_run"];

export function result({ check, status, checked, skipped, reasons, details = {} }) {
  if (!STATUSES.includes(status)) throw new Error(`unknown status "${status}" for ${check}`);
  if (status === "passed" && !(checked > 0)) {
    throw new Error(`${check} cannot pass after checking nothing`);
  }
  return { check, status, checked: checked ?? null, skipped: skipped ?? null, reasons: reasons ?? [], details };
}

/** The `not_run` result for a command that failed to start or timed out, or null. */
export function notStarted(check, run, timeoutMs) {
  if (run.timedOut) {
    return result({ check, status: "not_run", checked: null, skipped: null, reasons: [`timed out after ${Math.round(timeoutMs / 1000)} s`] });
  }
  if (run.error || run.code === null) {
    return result({ check, status: "not_run", checked: null, skipped: null, reasons: [`could not start: ${run.error ?? "no exit code"}`] });
  }
  return null;
}
