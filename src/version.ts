export const APP_VERSION = "0.22.0";

/** Semantic comparison of `X.Y.Z` versions: negative when `a < b`, positive when `a > b`, 0 when equal. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}
