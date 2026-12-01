import type { CompletedCodingAgentTurn } from "@uselemma/tracing";

import {
  writePendingTurn as writeQueuedTurn,
} from "../../../packages/ts/tracing/src/coding-agent-queue.js";
import {
  resolveDataDir,
  type LemmaOpenCodeCredentialScope,
  type StorageOptions,
} from "./storage.js";

export async function writePendingTurn(
  turn: CompletedCodingAgentTurn,
  scope: LemmaOpenCodeCredentialScope,
  options: StorageOptions = {},
): Promise<boolean> {
  await writeQueuedTurn(resolveDataDir(options), turn, scope);
  return true;
}
