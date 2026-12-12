export type ExpertEntry =
  | "standalone"
  | "coordinator-root"
  | "direct-member-root"
  | "delegated-child"
  | "isolated-replay";

/** Eligibility only. The live registry and the adapter must also attest isolation. */
export function allowsExpertDriver(entry: ExpertEntry, driver: string) {
  switch (entry) {
    case "coordinator-root":
    case "isolated-replay":
      return driver === "pi";
    case "standalone":
    case "direct-member-root":
    case "delegated-child":
      return driver === "pi" || driver === "codex" || driver === "claudeAgent";
    default:
      return false;
  }
}
