import { readEnv } from "./env";

let debugModeEnabled = false;

/** Accepts `"1"` (preferred) and `"true"` (backwards compatible). Case-sensitive. */
function isFlagOn(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

export function enableDebugMode(): void {
  debugModeEnabled = true;
}

export function disableDebugMode(): void {
  debugModeEnabled = false;
}

export function isDebugModeEnabled(): boolean {
  return debugModeEnabled || isFlagOn(readEnv(() => process.env.LEMMA_DEBUG));
}

/**
 * `LEMMA_DEBUG_VERIFY` is still read, but it no longer makes a request: the
 * SDK logs {@link DEBUG_VERIFY_REMOVED_MESSAGE} once instead.
 */
export function isDebugVerifyEnabled(): boolean {
  return isFlagOn(readEnv(() => process.env.LEMMA_DEBUG_VERIFY));
}

export const DEBUG_VERIFY_REMOVED_MESSAGE =
  'arrival verification was removed, so LEMMA_DEBUG_VERIFY makes no request. A "trace sent" line with status 201 means Lemma ingest accepted the trace; confirm it on your project\'s Traces page in the Lemma dashboard.';

let debugVerifyRemovedNoted = false;

/** Logs {@link DEBUG_VERIFY_REMOVED_MESSAGE} once per process, in debug mode. */
export function noteDebugVerifyRemovedOnce(): void {
  if (debugVerifyRemovedNoted || !isDebugModeEnabled()) return;
  debugVerifyRemovedNoted = true;
  lemmaDebug("verify", DEBUG_VERIFY_REMOVED_MESSAGE);
}

/** Forget the one-time note; used by tests that share one process. */
export function resetDebugVerifyNotice(): void {
  debugVerifyRemovedNoted = false;
}

export function lemmaDebug(prefix: string, msg: string, data?: Record<string, unknown>): void {
  if (!isDebugModeEnabled()) return;
  if (data !== undefined) {
    console.log(`[LEMMA:${prefix}] ${msg}`, data);
  } else {
    console.log(`[LEMMA:${prefix}] ${msg}`);
  }
}
