// These are CLI isolation attestations. A live instance, private profile and verified
// toolkit are additionally required. Never infer compatibility from semver ordering.
export function claudeExpertBuild(platform: string, arch: string) {
  if (platform === "darwin" && arch === "arm64")
    return {
      version: "2.1.335",
      sha256: "b76fab0438c7eecafb5461d11bec1fa038268f393795bed932f3b124bb12d27c",
    };
  if (platform === "linux" && arch === "x64")
    return {
      version: "2.1.346",
      sha256: "b76dfbed1b73751a5485bb8d44ea15325854909ac82010a77143b6210c220d06",
    };
  return undefined;
}
export function supportsCodexExpert(
  platform: string,
  arch: string,
  version: string | null | undefined,
) {
  return (
    (platform === "linux" && arch === "x64" && version === "0.174.0") ||
    (platform === "darwin" && arch === "arm64" && (version === "0.174.0" || version === "0.177.3"))
  );
}
