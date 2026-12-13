import type { TraceHandle } from "./client";
import { SHUTDOWN_TIMEOUT_MS } from "./delivery";

/**
 * `Lemma.shutdown()`: send each handle in `open` that hasn't ended as a
 * partial trace, all interrupted at one instant, then wait for `flush` up to
 * `SHUTDOWN_TIMEOUT_MS`. `flush` is called only after every send has
 * started, so it waits for those sends too.
 *
 * @internal
 */
export async function shutdownTraces(
  open: Iterable<TraceHandle>,
  flush: () => Promise<void>,
): Promise<void> {
  const endedAt = new Date();
  for (const handle of open) {
    if (handle.isEnded) continue;
    handle.interrupt(endedAt);
    void handle.end({ endedAt });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
  });
  try {
    await Promise.race([flush(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
