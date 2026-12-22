const PRIVATE_V4 = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^169\.254\./];
const PRIVATE_V6 = [/^f[cd][0-9a-f]{2}:/i, /^fe[89ab][0-9a-f]:/i];

// Spec: docs/specs/12-webrtc-transport.md#2.7
export function isPrivateCandidate(candidate: string): boolean {
  const address = candidate.replace(/^a=/, "").split(" ")[4] ?? "";
  return [...PRIVATE_V4, ...PRIVATE_V6].some((pattern) => pattern.test(address));
}
