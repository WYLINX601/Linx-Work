function isAtLeastVersion(
  version: string | null | undefined,
  min: readonly [number, number, number],
): boolean {
  if (!version) return false;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  for (let i = 0; i < 3; i += 1) {
    if (parts[i]! !== min[i]!) return parts[i]! > min[i]!;
  }
  return true;
}

export function supportsClaudeExpert(
  platform: string,
  _arch: string,
  version: string | null | undefined,
) {
  return (platform === "darwin" || platform === "linux") && isAtLeastVersion(version, [2, 1, 0]);
}

export function supportsCodexExpert(
  platform: string,
  _arch: string,
  version: string | null | undefined,
) {
  return (platform === "darwin" || platform === "linux") && isAtLeastVersion(version, [0, 174, 0]);
}
