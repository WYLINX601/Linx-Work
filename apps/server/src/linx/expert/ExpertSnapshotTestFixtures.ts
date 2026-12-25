import type { ExpertSnapshotService } from "./ExpertSnapshotService.ts";
import { skillAssemblyHash } from "../skill/SkillDependencyResolver.ts";

export const emptyExpertAssemblyHash = skillAssemblyHash(JSON.stringify([2, [], [], []]));

export const expertV2Configuration = (expertId: string, persona = expertId) => ({
  title: expertId,
  description: "",
  roleType: "specialist" as const,
  persona,
  instructions: "",
  roleSource: null,
  skillRoots: [],
  references: [],
  nativeTools: [],
  mcpGrants: [],
});

export const createTestExpertSnapshot = (
  snapshots: ExpertSnapshotService["Service"],
  input: string | {
    readonly expertId: string;
    readonly revision?: number;
    readonly persona?: string;
    readonly [key: string]: unknown;
  },
  revision = 1,
  persona?: string,
) => {
  const expertId = typeof input === "string" ? input : input.expertId;
  const effectiveRevision = typeof input === "string" ? revision : (input.revision ?? revision);
  const effectivePersona = typeof input === "string" ? (persona ?? expertId) : (input.persona ?? expertId);
  const options: Record<string, unknown> = typeof input === "string" ? {} : input;
  return snapshots.createV2({
    expertId,
    revision: effectiveRevision,
    configuration: {
      ...expertV2Configuration(expertId, effectivePersona),
      ...(typeof options.instructions === "string" ? { instructions: options.instructions } : {}),
      ...(Array.isArray(options.references) ? { references: options.references } : {}),
      ...(Array.isArray(options.skillRoots)
        ? { skillRoots: options.skillRoots }
        : Array.isArray(options.skillSelection)
          ? { skillRoots: options.skillSelection }
          : {}),
      ...(Array.isArray(options.mcpGrants) ? { mcpGrants: options.mcpGrants } : {}),
    },
    assemblyHash:
      typeof options.assemblyHash === "string" ? options.assemblyHash : emptyExpertAssemblyHash,
  });
};
