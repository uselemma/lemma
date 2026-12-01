export function credentialRejectedWarning(status: number): string {
  return `Lemma rejected the Pi credential (HTTP ${status}). Run \`pnpm dlx @uselemma/pi setup\` to reconnect or rotate it.`;
}
