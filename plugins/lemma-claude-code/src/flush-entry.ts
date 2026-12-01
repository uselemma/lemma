import { stderr } from "node:process";

import { flushPendingTurns } from "./hook-handler.js";
import {
  TURN_STATE_RETENTION_MS,
  removeTurnsWrittenBefore,
  resolveDataDir,
} from "./storage.js";

function report(prefix: string, error: unknown): void {
  stderr.write(
    `${prefix}: ${error instanceof Error ? error.message : String(error)}\n`,
  );
}

try {
  await flushPendingTurns({
    warn: (message) => stderr.write(`${message}\n`),
  });
} catch (error) {
  report("Lemma Claude Code background delivery failed", error);
}

try {
  await removeTurnsWrittenBefore(
    resolveDataDir(),
    Date.now() - TURN_STATE_RETENTION_MS,
  );
} catch (error) {
  report("Lemma Claude Code could not remove old turn state", error);
}
