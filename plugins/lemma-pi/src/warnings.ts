import { LEMMA_PI_SETUP_COMMAND } from "./credentials.js";

export function credentialRejectedWarning(status: number): string {
  return `Lemma rejected the Pi credential (HTTP ${status}). Run \`${LEMMA_PI_SETUP_COMMAND}\` to reconnect or rotate it.`;
}
