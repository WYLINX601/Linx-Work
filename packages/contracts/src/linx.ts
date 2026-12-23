import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import { ProviderInteractionMode } from "./providerPolicy.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ProjectIconColor, ProjectMonogramText } from "./project.ts";
import { LINX_AVATAR_MAX_BASE64_LENGTH, LinxAvatarAssetPath } from "./linxAssetSchema.ts";

const Sha256Hex = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/)));

export { LINX_AVATAR_MAX_BYTES, LinxAvatarAssetPath } from "./linxAssetSchema.ts";

export const LinxIdentityIconImage = Schema.Struct({
  kind: Schema.Literal("image"),
  assetPath: LinxAvatarAssetPath,
});

export const LinxIdentityIconLucide = Schema.Struct({
  kind: Schema.Literal("lucide"),
  name: TrimmedNonEmptyString.pipe(Schema.check(Schema.isMaxLength(64))),
  color: ProjectIconColor,
});

export const LinxIdentityIconEmoji = Schema.Struct({
  kind: Schema.Literal("emoji"),
  emoji: TrimmedNonEmptyString.pipe(Schema.check(Schema.isMaxLength(32))),
});

export const LinxIdentityIconMonogram = Schema.Struct({
  kind: Schema.Literal("monogram"),
  text: ProjectMonogramText,
  color: ProjectIconColor,
});

export const LinxIdentityIcon = Schema.Union([
  LinxIdentityIconImage,
  LinxIdentityIconLucide,
  LinxIdentityIconEmoji,
  LinxIdentityIconMonogram,
]);
export type LinxIdentityIcon = typeof LinxIdentityIcon.Type;

export const LinxUploadAvatarInput = Schema.Struct({
  base64: TrimmedNonEmptyString.pipe(
    Schema.check(Schema.isMaxLength(LINX_AVATAR_MAX_BASE64_LENGTH)),
  ),
});
export type LinxUploadAvatarInput = typeof LinxUploadAvatarInput.Type;

export const LinxUploadAvatarResult = Schema.Struct({
  assetPath: LinxAvatarAssetPath,
  sha256: Sha256Hex,
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp"]),
  bytes: NonNegativeInt,
});
export type LinxUploadAvatarResult = typeof LinxUploadAvatarResult.Type;

export const LinxSnapshotReference = Schema.Struct({
  name: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
  sha256: Sha256Hex,
});
export type LinxSnapshotReference = typeof LinxSnapshotReference.Type;

export const LinxSnapshotSkillSelection = Schema.Struct({
  packageId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  contentHash: Sha256Hex,
});
export type LinxSnapshotSkillSelection = typeof LinxSnapshotSkillSelection.Type;

export const LinxSnapshotMcpGrant = Schema.Struct({
  connectionId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  tools: Schema.Array(TrimmedNonEmptyString),
});
export type LinxSnapshotMcpGrant = typeof LinxSnapshotMcpGrant.Type;

export const LinxCreateSnapshotInput = Schema.Struct({
  expertId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  persona: Schema.String,
  references: Schema.Array(LinxSnapshotReference),
  skillSelection: Schema.Array(LinxSnapshotSkillSelection),
  mcpGrants: Schema.Array(LinxSnapshotMcpGrant),
  connectionRevisions: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
});
export type LinxCreateSnapshotInput = typeof LinxCreateSnapshotInput.Type;

export const LinxSkillRef = Schema.Struct({
  packageId: Schema.String.check(Schema.isPattern(/^skill_[0-9a-f]{24}$/), Schema.isMaxLength(30)),
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  contentHash: Sha256Hex.check(Schema.isMaxLength(64)),
});
export type LinxSkillRef = typeof LinxSkillRef.Type;

const LinxExpertV2Text = Schema.String.check(Schema.isPattern(/^\P{Surrogate}*$/u));
const LinxExpertV2Identifier = LinxExpertV2Text.check(Schema.isPattern(/^\S(?:.*\S)?$/u));
const LinxExpertV2Revision = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);

const uniqueBy = <A>(key: (value: A) => string, error: string) =>
  Schema.makeFilter(
    (values: ReadonlyArray<A>) => new Set(values.map(key)).size === values.length || error,
  );

const LinxExpertV2SkillRef = Schema.Struct({
  ...LinxSkillRef.fields,
  revision: LinxExpertV2Revision,
});
export const LinxExpertV2Reference = Schema.Struct({
  name: LinxExpertV2Identifier,
  relativePath: Schema.String.check(
    Schema.isPattern(/^[a-z0-9-]+\/[0-9a-f]{2}\/[0-9a-f]{64}(?:\.[a-z0-9]{1,10})?$/),
  ),
  sha256: Sha256Hex,
  sourceLabel: Schema.optionalKey(LinxExpertV2Identifier),
});
export type LinxExpertV2Reference = typeof LinxExpertV2Reference.Type;

const LinxExpertRoleSource = Schema.Struct({
  label: LinxExpertV2Identifier,
  sha256: Sha256Hex,
});

const LinxExpertV2McpGrant = Schema.Struct({
  connectionId: LinxExpertV2Identifier,
  revision: LinxExpertV2Revision,
  tools: Schema.Array(LinxExpertV2Identifier).check(
    Schema.isMinLength(1),
    uniqueBy((tool: string) => tool, "MCP tool names must be unique."),
  ),
});

export const LinxExpertConfiguration = Schema.Struct({
  title: LinxExpertV2Identifier,
  description: LinxExpertV2Text,
  roleType: Schema.Literals(["coordinator", "specialist"]),
  persona: LinxExpertV2Text.check(Schema.isPattern(/\S/u)),
  instructions: LinxExpertV2Text,
  roleSource: Schema.NullOr(LinxExpertRoleSource),
  skillRoots: Schema.Array(LinxExpertV2SkillRef).check(
    uniqueBy(
      (ref: LinxSkillRef) => [ref.packageId, ref.revision, ref.contentHash].join(":"),
      "Skill roots must be unique.",
    ),
  ),
  references: Schema.Array(LinxExpertV2Reference).check(
    uniqueBy(
      (reference: LinxExpertV2Reference) => reference.name,
      "Reference names must be unique.",
    ),
  ),
  nativeTools: Schema.Array(LinxExpertV2Identifier).check(
    uniqueBy((tool: string) => tool, "Native tools must be unique."),
  ),
  mcpGrants: Schema.Array(LinxExpertV2McpGrant).check(
    uniqueBy(
      (grant: typeof LinxExpertV2McpGrant.Type) => grant.connectionId,
      "MCP connection IDs must be unique.",
    ),
  ),
});
export type LinxExpertConfiguration = typeof LinxExpertConfiguration.Type;

export const LinxExpertPreferredModel = Schema.Struct({
  instanceId: LinxExpertV2Identifier,
  model: LinxExpertV2Identifier,
});
export type LinxExpertPreferredModel = typeof LinxExpertPreferredModel.Type;

/** The 11-field v2 configuration persisted before preferredModel moved to Definition metadata. */
export const LinxLegacyExpertConfiguration = Schema.Struct({
  ...LinxExpertConfiguration.fields,
  preferredModel: Schema.NullOr(LinxExpertPreferredModel),
});
export type LinxLegacyExpertConfiguration = typeof LinxLegacyExpertConfiguration.Type;

const expertV2RevisionFields = {
  schemaVersion: Schema.Literal(2),
  expertId: LinxExpertV2Identifier,
  snapshotId: LinxExpertV2Identifier,
  contentHash: Sha256Hex,
  assemblyHash: Sha256Hex,
  configuration: LinxExpertConfiguration,
};

export const LinxExpertDefinitionV2 = Schema.Struct({
  archivedAt: Schema.optionalKey(TrimmedNonEmptyString),
  ...expertV2RevisionFields,
  currentRevision: LinxExpertV2Revision,
  metadataRevision: LinxExpertV2Revision,
  preferredModel: Schema.NullOr(LinxExpertPreferredModel),
  archived: Schema.Boolean,
  icon: Schema.NullOr(LinxIdentityIcon),
});
export type LinxExpertDefinitionV2 = typeof LinxExpertDefinitionV2.Type;

export const LinxExpertRevisionV2 = Schema.Struct({
  ...expertV2RevisionFields,
  revision: LinxExpertV2Revision,
  createdAt: LinxExpertV2Identifier,
});
export type LinxExpertRevisionV2 = typeof LinxExpertRevisionV2.Type;

export const LinxPublishExpertV2Input = Schema.Struct({
  expectedMetadataRevision: Schema.optionalKey(LinxExpertV2Revision),
  expertId: Schema.optionalKey(LinxExpertV2Identifier),
  expectedRevision: Schema.optionalKey(
    NonNegativeInt.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  ),
  clientRequestId: LinxExpertV2Identifier,
  configuration: LinxExpertConfiguration,
  approvedAssemblyHash: Sha256Hex,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
  preferredModel: Schema.optionalKey(Schema.NullOr(LinxExpertPreferredModel)),
}).check(
  Schema.makeFilter(
    ({ expertId, expectedRevision }) =>
      (expertId === undefined) === (expectedRevision === undefined) ||
      "Updates require both expertId and expectedRevision.",
  ),
);
export type LinxPublishExpertV2Input = typeof LinxPublishExpertV2Input.Type;

export const LinxUpdateExpertMetadataInput = Schema.Struct({
  expertId: LinxExpertV2Identifier,
  expectedMetadataRevision: LinxExpertV2Revision,
  clientRequestId: LinxExpertV2Identifier,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
  preferredModel: Schema.optionalKey(Schema.NullOr(LinxExpertPreferredModel)),
});
export type LinxUpdateExpertMetadataInput = typeof LinxUpdateExpertMetadataInput.Type;

export const LINX_EXPERT_ROLE_IMPORT_MAX_BYTES = 128 * 1024;
export const LINX_EXPERT_REFERENCE_MAX_BYTES = 256 * 1024;

const linxUploadBase64 = (maxBytes: number) =>
  Schema.String.check(
    Schema.isMaxLength(Math.ceil(maxBytes / 3) * 4),
    Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/),
  );

export const LinxPreviewExpertRoleImportInput = Schema.Struct({
  label: LinxExpertRoleSource.fields.label,
  base64: linxUploadBase64(LINX_EXPERT_ROLE_IMPORT_MAX_BYTES),
  expertId: Schema.optionalKey(LinxExpertV2Identifier),
});
export type LinxPreviewExpertRoleImportInput = typeof LinxPreviewExpertRoleImportInput.Type;

export const LinxExpertRoleImportPreview = Schema.Struct({
  persona: LinxExpertConfiguration.fields.persona,
  instructions: LinxExpertConfiguration.fields.instructions,
  roleSource: LinxExpertRoleSource,
  changes: Schema.Array(Schema.Literals(["persona", "instructions", "roleSource"])),
});
export type LinxExpertRoleImportPreview = typeof LinxExpertRoleImportPreview.Type;

export const LinxPinExpertReferenceInput = Schema.Struct({
  name: LinxExpertV2Reference.fields.name,
  base64: linxUploadBase64(LINX_EXPERT_REFERENCE_MAX_BYTES),
  sourceLabel: LinxExpertV2Reference.fields.sourceLabel,
});

export const LinxExpertSnapshot = Schema.Struct({
  snapshotId: TrimmedNonEmptyString,
  expertId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  persona: Schema.String,
  references: Schema.Array(LinxSnapshotReference),
  skillSelection: Schema.Array(LinxSnapshotSkillSelection),
  mcpGrants: Schema.Array(LinxSnapshotMcpGrant),
  connectionRevisions: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  assemblyHash: Schema.optionalKey(Sha256Hex),
  skillRoots: Schema.optionalKey(Schema.Array(LinxSkillRef)),
  contentHash: Sha256Hex,
  createdAt: TrimmedNonEmptyString,
});
export type LinxExpertSnapshot = typeof LinxExpertSnapshot.Type;

export const LinxExpertSummary = Schema.Struct({
  preferredModel: Schema.optionalKey(Schema.NullOr(LinxExpertPreferredModel)),
  schemaVersion: Schema.optionalKey(Schema.Literals([1, 2])),
  expertId: LinxExpertSnapshot.fields.expertId,
  title: TrimmedNonEmptyString,
  snapshotId: LinxExpertSnapshot.fields.snapshotId,
  revision: LinxExpertSnapshot.fields.revision,
  contentHash: LinxExpertSnapshot.fields.contentHash,
  personaPreview: Schema.String,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxExpertSummary = typeof LinxExpertSummary.Type;

export const LinxExpertDefinitionSummary = Schema.Struct({
  archivedAt: Schema.optionalKey(TrimmedNonEmptyString),
  deleted: Schema.optionalKey(Schema.Boolean),
  expertId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  currentRevision: NonNegativeInt,
  metadataRevision: NonNegativeInt,
  preferredModel: Schema.NullOr(LinxExpertPreferredModel),
  roleType: Schema.optionalKey(LinxExpertConfiguration.fields.roleType),
  snapshotId: TrimmedNonEmptyString,
  contentHash: Sha256Hex,
  archived: Schema.Boolean,
  updatedAt: TrimmedNonEmptyString,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxExpertDefinitionSummary = typeof LinxExpertDefinitionSummary.Type;

export const LinxExpertDefinition = Schema.Struct({
  ...LinxExpertDefinitionSummary.fields,
  persona: Schema.String,
  references: Schema.Array(LinxSnapshotReference),
  skillSelection: Schema.Array(LinxSnapshotSkillSelection),
  mcpGrants: Schema.Array(LinxSnapshotMcpGrant),
  assemblyHash: Schema.optionalKey(Sha256Hex),
  skillRoots: Schema.optionalKey(Schema.Array(LinxSkillRef)),
  createdAt: TrimmedNonEmptyString,
});
export type LinxExpertDefinition = typeof LinxExpertDefinition.Type;

export const LinxSaveExpertInput = Schema.Struct({
  expertId: Schema.optionalKey(TrimmedNonEmptyString),
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  title: TrimmedNonEmptyString,
  persona: Schema.String,
  references: Schema.Array(LinxSnapshotReference),
  skillSelection: Schema.Array(LinxSnapshotSkillSelection),
  mcpGrants: Schema.Array(LinxSnapshotMcpGrant),
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxSaveExpertInput = typeof LinxSaveExpertInput.Type;

export const LinxArchiveExpertInput = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  action: Schema.optionalKey(Schema.Literals(["restore", "delete"])),
  expectedArchivedAt: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  expertId: TrimmedNonEmptyString,
  expectedRevision: NonNegativeInt,
});
export type LinxArchiveExpertInput = typeof LinxArchiveExpertInput.Type;

export const LinxSkillCategory = Schema.Literals([
  "meta",
  "foundation",
  "professional",
  "execution",
]);
export type LinxSkillCategory = typeof LinxSkillCategory.Type;

export const LinxSkillAssembly = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  roots: Schema.Array(LinxSkillRef),
  nodes: Schema.Array(LinxSkillRef),
  edges: Schema.Array(Schema.Tuple([LinxSkillRef, LinxSkillRef])),
  assemblyHash: Sha256Hex,
  assemblyJson: Schema.String,
});
export type LinxSkillAssembly = typeof LinxSkillAssembly.Type;

export const LinxPreviewExpertSkillsInput = Schema.Struct({
  expertId: Schema.optionalKey(TrimmedNonEmptyString),
  skillRoots: Schema.Array(LinxSkillRef),
});
export type LinxPreviewExpertSkillsInput = typeof LinxPreviewExpertSkillsInput.Type;

const { skillSelection: _skillSelection, ...expertPublishFields } = LinxSaveExpertInput.fields;
export const LinxPublishExpertSkillsInput = Schema.Struct({
  ...expertPublishFields,
  skillRoots: LinxPreviewExpertSkillsInput.fields.skillRoots,
  approvedAssemblyHash: Sha256Hex,
});
export type LinxPublishExpertSkillsInput = typeof LinxPublishExpertSkillsInput.Type;

export const LinxExpertSkillPreview = Schema.Struct({
  assembly: LinxSkillAssembly,
  indirect: Schema.Array(LinxSkillRef),
  transitiveMeta: Schema.Array(LinxSkillRef),
  diff: Schema.Struct({
    added: Schema.Array(LinxSkillRef),
    removed: Schema.Array(LinxSkillRef),
    changed: Schema.Array(Schema.Struct({ before: LinxSkillRef, after: LinxSkillRef })),
  }),
  baseRevision: Schema.NullOr(NonNegativeInt),
});
export type LinxExpertSkillPreview = typeof LinxExpertSkillPreview.Type;

export const LinxSkillResolutionDetail = Schema.Struct({
  reason: Schema.Literals([
    "missing",
    "archived",
    "integrity",
    "cycle",
    "conflict",
    "limit",
    "invalid-ref",
  ]),
  path: Schema.Array(LinxSkillRef),
  rootIndex: Schema.optionalKey(Schema.Int),
  conflictingPath: Schema.optionalKey(Schema.Array(LinxSkillRef)),
  limit: Schema.optionalKey(Schema.Literals(["depth", "nodes", "edges"])),
});

const SkillVersion = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const LinxSkillPackageRevision = Schema.Struct({
  packageId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  contentHash: Sha256Hex,
  name: TrimmedNonEmptyString,
  version: SkillVersion,
  entryPath: TrimmedNonEmptyString,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  license: Schema.String,
  source: TrimmedNonEmptyString,
  createdAt: TrimmedNonEmptyString,
  schemaVersion: Schema.optionalKey(Schema.Literal(2)),
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  description: Schema.optionalKey(Schema.String),
  compatibility: Schema.optionalKey(Schema.String),
});
export type LinxSkillPackageRevision = typeof LinxSkillPackageRevision.Type;

export const LinxSkillPackageSummary = Schema.Struct({
  packageId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  currentRevision: NonNegativeInt,
  contentHash: Sha256Hex,
  archived: Schema.Boolean,
  updatedAt: TrimmedNonEmptyString,
});
export type LinxSkillPackageSummary = typeof LinxSkillPackageSummary.Type;

export const LinxSkillPackageDetail = Schema.Struct({
  ...LinxSkillPackageSummary.fields,
  revisions: Schema.Array(LinxSkillPackageRevision),
  importedRef: Schema.optionalKey(LinxSkillRef),
});
export type LinxSkillPackageDetail = typeof LinxSkillPackageDetail.Type;

const LinxSkillSource = Schema.Literals(["directory", "unknown"]);

export const LinxSkillSearchInput = Schema.Struct({
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(256))),
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  source: Schema.optionalKey(LinxSkillSource),
  includeArchived: Schema.optionalKey(Schema.Boolean),
});
export type LinxSkillSearchInput = typeof LinxSkillSearchInput.Type;

export const LinxSkillCatalogEntry = Schema.Struct({
  ref: LinxSkillRef,
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  version: SkillVersion,
  description: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  source: LinxSkillSource,
  archived: Schema.Boolean,
});
export type LinxSkillCatalogEntry = typeof LinxSkillCatalogEntry.Type;

export const LinxSkillImportPreview = Schema.Struct({
  packageId: LinxSkillRef.fields.packageId,
  contentHash: LinxSkillRef.fields.contentHash,
  name: Schema.String,
  version: SkillVersion,
  entryPath: Schema.String,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  license: Schema.String,
  schemaVersion: Schema.Literals([1, 2]),
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  description: Schema.optionalKey(Schema.String),
  compatibility: Schema.optionalKey(Schema.String),
  dependencies: Schema.Array(LinxSkillRef),
  importedStandardManifest: Schema.optionalKey(Schema.Boolean),
});
export type LinxSkillImportPreview = typeof LinxSkillImportPreview.Type;

const LINX_SKILL_BUNDLE_MAX_BASE64_LENGTH = Math.ceil((8 * 1024 * 1024 * 4) / 3) + 4;

/** Portable Skill bundle. Local ids, resource paths and environment metadata are omitted. */
export const LinxSkillBundle = Schema.Struct({
  bundleSchemaVersion: Schema.Literal(1),
  kind: Schema.Literal("linx-skill"),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  version: SkillVersion,
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  entry: Schema.Literal("SKILL.md"),
  license: Schema.String,
  description: Schema.String,
  compatibility: Schema.optionalKey(Schema.String),
  dependencies: Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      version: SkillVersion,
      packageId: LinxSkillRef.fields.packageId,
      revision: NonNegativeInt,
      contentHash: Sha256Hex,
    }),
  ),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
      sha256: Sha256Hex,
      base64: Schema.String,
    }),
  ),
});
export type LinxSkillBundle = typeof LinxSkillBundle.Type;

export const LinxExportSkillBundleInput = Schema.Struct({
  packageId: TrimmedNonEmptyString,
  revision: Schema.optionalKey(NonNegativeInt),
});
export type LinxExportSkillBundleInput = typeof LinxExportSkillBundleInput.Type;

export const LinxImportSkillBundleInput = Schema.Struct({
  base64: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(LINX_SKILL_BUNDLE_MAX_BASE64_LENGTH),
  ),
});
export type LinxImportSkillBundleInput = typeof LinxImportSkillBundleInput.Type;

export const LinxSkillBundleExport = Schema.Struct({
  bundleJson: Schema.String,
  sha256: Sha256Hex,
  name: Schema.String,
  version: SkillVersion,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
});
export type LinxSkillBundleExport = typeof LinxSkillBundleExport.Type;

export const LinxSkillBundleImportPreview = Schema.Struct({
  name: Schema.String,
  version: SkillVersion,
  category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
  description: Schema.String,
  license: Schema.String,
  compatibility: Schema.optionalKey(Schema.String),
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  dependencies: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      version: SkillVersion,
      packageId: LinxSkillRef.fields.packageId,
      revision: NonNegativeInt,
      contentHash: Sha256Hex,
    }),
  ),
});
export type LinxSkillBundleImportPreview = typeof LinxSkillBundleImportPreview.Type;

export const ExternalAgentId = Schema.Literals([
  "claude_code",
  "codex",
  "pi",
  "oh_my_pi",
  "antigravity",
]);
export const McpTransportKind = Schema.Literals(["streamable_http", "sse", "stdio"]);
export const McpDiscoveryStatus = Schema.Literals(["pending", "failed", "verified"]);
export const SyncHealthStatus = Schema.Literals([
  "disabled",
  "synced",
  "broken_missing",
  "drifted",
  "conflict",
]);
export const SideEffectClass = Schema.Literals(["read_only", "mutating", "unknown"]);
export const SkillGroup = Schema.Struct({
  groupId: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  colorToken: Schema.Literals(["blue", "emerald", "violet", "amber", "rose", "teal", "gray"]),
  sortOrder: Schema.Number,
});
export const BoundExpertBadge = Schema.Struct({
  expertId: TrimmedNonEmptyString,
  title: Schema.String,
  avatarUrl: Schema.optionalKey(Schema.String),
});
export const AgentPathCandidate = Schema.Struct({
  path: TrimmedNonEmptyString,
  exists: Schema.Boolean,
  itemCount: NonNegativeInt,
  isRecommended: Schema.Boolean,
  envVarHint: Schema.optionalKey(Schema.String),
});
export const LinxMcpTool = Schema.Struct({
  sideEffectClass: Schema.optionalKey(SideEffectClass),
  blockedInReadOnlyExpert: Schema.optionalKey(Schema.Boolean),
  name: TrimmedNonEmptyString,
  description: Schema.String,
  schemaHash: Sha256Hex,
});
export type LinxMcpTool = typeof LinxMcpTool.Type;

export const LinxMcpAuthKind = Schema.Literals(["none", "bearer"]);
export type LinxMcpAuthKind = typeof LinxMcpAuthKind.Type;

export const LinxMcpAuthMode = Schema.Literals(["none", "bearer", "keep"]);
export type LinxMcpAuthMode = typeof LinxMcpAuthMode.Type;

export const LinxMcpConnectionSummary = Schema.Struct({
  transportKind: Schema.optionalKey(McpTransportKind),
  discoveryStatus: Schema.optionalKey(McpDiscoveryStatus),
  logicalServerKey: Schema.optionalKey(Schema.String),
  connectionId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  endpoint: TrimmedNonEmptyString,
  authKind: LinxMcpAuthKind,
  currentRevision: NonNegativeInt,
  disabled: Schema.Boolean,
  updatedAt: TrimmedNonEmptyString,
  toolCount: NonNegativeInt,
  readOnlyTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type LinxMcpConnectionSummary = typeof LinxMcpConnectionSummary.Type;

export const LinxMcpConnectionDetail = Schema.Struct({
  ...LinxMcpConnectionSummary.fields,
  tools: Schema.Array(LinxMcpTool),
});
export type LinxMcpConnectionDetail = typeof LinxMcpConnectionDetail.Type;

export const LinxTestMcpConnectionInput = Schema.Struct({
  connectionId: Schema.optionalKey(TrimmedNonEmptyString),
  endpoint: TrimmedNonEmptyString,
  authMode: Schema.optionalKey(LinxMcpAuthMode),
  bearerToken: Schema.optionalKey(TrimmedNonEmptyString),
});
export type LinxTestMcpConnectionInput = typeof LinxTestMcpConnectionInput.Type;

export const LinxTestMcpConnectionResult = Schema.Struct({
  tools: Schema.Array(LinxMcpTool),
});
export type LinxTestMcpConnectionResult = typeof LinxTestMcpConnectionResult.Type;

export const LinxSaveMcpConnectionInput = Schema.Struct({
  connectionId: Schema.optionalKey(TrimmedNonEmptyString),
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  name: TrimmedNonEmptyString,
  endpoint: TrimmedNonEmptyString,
  authMode: LinxMcpAuthMode,
  bearerToken: Schema.optionalKey(TrimmedNonEmptyString),
  readOnlyTools: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type LinxSaveMcpConnectionInput = typeof LinxSaveMcpConnectionInput.Type;

export const LinxDisableMcpConnectionInput = Schema.Struct({
  connectionId: TrimmedNonEmptyString,
  expectedRevision: NonNegativeInt,
});
export type LinxDisableMcpConnectionInput = typeof LinxDisableMcpConnectionInput.Type;

export const LinxPreviewSkillInput = Schema.Struct({
  path: TrimmedNonEmptyString,
});

export const LinxImportSkillInput = Schema.Struct({
  ...LinxPreviewSkillInput.fields,
  expectedContentHash: Schema.optionalKey(LinxSkillRef.fields.contentHash),
});
export type LinxImportSkillInput = typeof LinxImportSkillInput.Type;

export const LinxArchiveSkillInput = Schema.Struct({
  packageId: TrimmedNonEmptyString,
  expectedRevision: NonNegativeInt,
  schemaVersion: Schema.optionalKey(Schema.Literal(2)),
});
export type LinxArchiveSkillInput = typeof LinxArchiveSkillInput.Type;

export const LinxSuiteMemberInput = Schema.Struct({
  memberKey: TrimmedNonEmptyString,
  expertId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  title: Schema.optionalKey(TrimmedNonEmptyString),
});
export type LinxSuiteMemberInput = typeof LinxSuiteMemberInput.Type;

export const LinxSuitePolicy = Schema.Struct({
  maxActiveDelegations: NonNegativeInt,
  sandbox: Schema.optionalKey(Schema.Literals(["read-only", "workspace-write"])),
  workspaceIsolation: Schema.optionalKey(Schema.Literals(["shared", "worktree"])),
  approval: Schema.optionalKey(Schema.Literals(["never", "on-request"])),
});
export type LinxSuitePolicy = typeof LinxSuitePolicy.Type;

const suiteV2ModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: LinxExpertV2Identifier,
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: LinxExpertV2Identifier,
        value: Schema.Union([LinxExpertV2Identifier, Schema.Boolean]),
      }),
    ),
  ),
});

const suiteSeatFields = {
  memberKey: LinxExpertV2Identifier,
  expertId: LinxExpertV2Identifier,
  expertRevision: LinxExpertV2Revision,
  title: LinxExpertV2Identifier,
  responsibilities: LinxExpertV2Identifier,
  modelSelection: Schema.optionalKey(suiteV2ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  sandbox: Schema.optionalKey(Schema.Literals(["read-only", "workspace-write"])),
} as const;

const suiteSeatRuntimeMode = Schema.Literals(["approval-required", "auto-accept-edits"]);

export const LinxSuiteV2Coordinator = Schema.Struct({
  ...suiteSeatFields,
  runtimeMode: Schema.optionalKey(suiteSeatRuntimeMode),
  roleType: Schema.Literal("coordinator"),
  enabled: Schema.Literal(true),
}).check(
  Schema.makeFilter(
    (seat) =>
      seat.sandbox !== "read-only" ||
      seat.runtimeMode !== "auto-accept-edits" ||
      "A read-only seat cannot accept edits automatically.",
  ),
);
export const LinxSuiteV2Specialist = Schema.Struct({
  ...suiteSeatFields,
  runtimeMode: Schema.optionalKey(suiteSeatRuntimeMode),
  roleType: Schema.Literal("specialist"),
  enabled: Schema.Boolean,
}).check(
  Schema.makeFilter(
    (seat) =>
      seat.sandbox !== "read-only" ||
      seat.runtimeMode !== "auto-accept-edits" ||
      "A read-only seat cannot accept edits automatically.",
  ),
);
export type LinxSuiteV2Seat =
  | typeof LinxSuiteV2Coordinator.Type
  | typeof LinxSuiteV2Specialist.Type;

const LinxSuiteV2Policy = Schema.Struct({
  maxActiveDelegations: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(4),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(4))),
  sandbox: Schema.optionalKey(Schema.Literals(["read-only", "workspace-write"])),
  workspaceIsolation: Schema.optionalKey(Schema.Literals(["shared", "worktree"])),
  approval: Schema.optionalKey(Schema.Literals(["never", "on-request"])),
}).check(
  Schema.makeFilter(
    (policy) =>
      policy.sandbox !== "workspace-write" ||
      (policy.workspaceIsolation ?? "shared") === "worktree" ||
      "Workspace writes require an isolated worktree.",
  ),
);

const suiteSelectorPath = LinxExpertV2Text.check(
  Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\/\/)(?!.*\/$)[^\\:\x00-\x1f]+$/u),
);

export const LinxSuiteProjectRelativePath = suiteSelectorPath.check(
  Schema.makeFilter(
    (value) =>
      !value.startsWith("~/") &&
      !/[\u2028\u2029]/u.test(value) &&
      value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
  ),
);

const LinxSuiteV2ReferenceSelector = Schema.Struct({
  key: LinxExpertV2Identifier,
  base: Schema.Literals(["project", "workScope"]),
  relativePath: suiteSelectorPath,
  versionPolicy: Schema.Literals(["pinAtOpen", "follow"]),
  requiredFor: Schema.Array(LinxExpertV2Identifier).check(
    uniqueBy((key: string) => key, "Required seat keys must be unique."),
  ),
});

const workflowIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export const LinxSuiteV2Workflow = Schema.Struct({
  workflowId: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(workflowIdPattern)),
  title: LinxExpertV2Identifier,
  description: LinxExpertV2Text,
  skillRef: LinxSkillRef,
});
export type LinxSuiteV2Workflow = typeof LinxSuiteV2Workflow.Type;

const suiteV2ConfigurationFields = {
  name: LinxExpertV2Identifier,
  coordinator: Schema.optionalKey(LinxSuiteV2Coordinator),
  specialists: Schema.Array(LinxSuiteV2Specialist).check(Schema.isMaxLength(8)),
  workflows: Schema.optionalKey(
    Schema.Array(LinxSuiteV2Workflow).check(
      Schema.isMaxLength(32),
      uniqueBy(
        (workflow: LinxSuiteV2Workflow) => workflow.workflowId,
        "Workflow ids must be unique.",
      ),
    ),
  ),
  instructions: LinxExpertV2Text,
  policy: LinxSuiteV2Policy,
  referenceSelectors: Schema.Array(LinxSuiteV2ReferenceSelector).check(
    uniqueBy(
      (selector: typeof LinxSuiteV2ReferenceSelector.Type) => selector.key,
      "Reference selector keys must be unique.",
    ),
  ),
} as const;

export const LinxSuiteV2Configuration = Schema.Struct(suiteV2ConfigurationFields).check(
  Schema.makeFilter((configuration) => {
    const seats = [
      ...(configuration.coordinator === undefined ? [] : [configuration.coordinator]),
      ...configuration.specialists,
    ];
    if (seats.length === 0) return "A Suite requires at least one Expert member.";
    const rank = (sandbox: "read-only" | "workspace-write") =>
      sandbox === "workspace-write" ? 1 : 0;
    const policySandbox = configuration.policy.sandbox ?? "read-only";
    if (
      seats.some((seat) => seat.sandbox !== undefined && rank(seat.sandbox) > rank(policySandbox))
    ) {
      return "A Suite seat sandbox cannot be wider than the Suite sandbox.";
    }
    return seats.some(
      (seat) =>
        (seat.sandbox ?? policySandbox) === "read-only" && seat.runtimeMode === "auto-accept-edits",
    )
      ? "A read-only seat cannot accept edits automatically."
      : undefined;
  }),
);
export type LinxSuiteV2Configuration = typeof LinxSuiteV2Configuration.Type;

const { workflows: _suiteV2Workflows, ...legacySuiteV2ConfigurationFields } =
  suiteV2ConfigurationFields;

/** Historical Suite snapshots persisted `gates[]` instead of governed `workflows[]`. */
export const LinxLegacySuiteV2Configuration = Schema.Struct({
  ...legacySuiteV2ConfigurationFields,
  gates: Schema.Array(Schema.Unknown),
});
export type LinxLegacySuiteV2Configuration = typeof LinxLegacySuiteV2Configuration.Type;

export const LinxPublishSuiteV2Input = Schema.Struct({
  suiteId: Schema.optionalKey(LinxExpertV2Identifier),
  expectedRevision: Schema.optionalKey(LinxExpertV2Revision),
  clientRequestId: LinxExpertV2Identifier,
  configuration: LinxSuiteV2Configuration,
});
export type LinxPublishSuiteV2Input = typeof LinxPublishSuiteV2Input.Type;

const { skillRef: _manualRef, ...manualFields } = LinxSuiteV2Workflow.fields;
const draftedManualFields = {
  ...manualFields,
  logicalName: Schema.String.check(Schema.isMaxLength(64), Schema.isPattern(workflowIdPattern)),
  entryText: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1048576)),
};
export const LinxSuiteManual = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("bind"), ...LinxSuiteV2Workflow.fields }),
  Schema.Struct({ kind: Schema.Literal("create"), ...draftedManualFields }),
  Schema.Struct({ kind: Schema.Literal("fork"), ...draftedManualFields, sourceRef: LinxSkillRef }),
]);
export type LinxSuiteManual = typeof LinxSuiteManual.Type;
export const LinxPreviewSuiteManualsInput = Schema.Struct({
  suiteId: LinxPublishSuiteV2Input.fields.suiteId,
  expectedRevision: LinxPublishSuiteV2Input.fields.expectedRevision,
  configuration: Schema.Struct(legacySuiteV2ConfigurationFields),
  manuals: Schema.Array(LinxSuiteManual).check(Schema.isMaxLength(32)),
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxPreviewSuiteManualsInput = typeof LinxPreviewSuiteManualsInput.Type;
export const LinxSuiteManualsPreview = Schema.Struct({
  configuration: LinxSuiteV2Configuration,
  previewHash: Sha256Hex,
  meta: Schema.Array(LinxSkillCatalogEntry),
  details: Schema.Array(
    Schema.Struct({
      ...LinxSuiteV2Workflow.fields,
      logicalName: Schema.String,
      dependencies: Schema.Array(LinxSkillRef),
      assemblyHash: Sha256Hex,
    }),
  ),
});
export type LinxSuiteManualsPreview = typeof LinxSuiteManualsPreview.Type;
export const LinxPublishSuiteManualsInput = Schema.Struct({
  ...LinxPreviewSuiteManualsInput.fields,
  reviewedMeta: Schema.optionalKey(Schema.Boolean),
  previewHash: Sha256Hex,
  clientRequestId: LinxExpertV2Identifier,
});
export type LinxPublishSuiteManualsInput = typeof LinxPublishSuiteManualsInput.Type;

export const LinxArchiveSuiteV2Input = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  action: Schema.optionalKey(Schema.Literals(["restore", "delete"])),
  expectedArchivedAt: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  suiteId: LinxExpertV2Identifier,
  expectedRevision: LinxExpertV2Revision,
});
export type LinxArchiveSuiteV2Input = typeof LinxArchiveSuiteV2Input.Type;

export const LinxSuiteV2Summary = Schema.Struct({
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
  archivedAt: Schema.optionalKey(TrimmedNonEmptyString),
  deleted: Schema.optionalKey(Schema.Boolean),
  suiteId: LinxExpertV2Identifier,
  name: LinxExpertV2Identifier,
  currentRevision: LinxExpertV2Revision,
  archived: Schema.Boolean,
});
export type LinxSuiteV2Summary = typeof LinxSuiteV2Summary.Type;

export const LinxSuiteV2Revision = Schema.Struct({
  legacyGates: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  schemaVersion: Schema.Literal(2),
  suiteId: LinxExpertV2Identifier,
  revision: LinxExpertV2Revision,
  configuration: LinxSuiteV2Configuration,
  createdAt: LinxExpertV2Identifier,
});
export type LinxSuiteV2Revision = typeof LinxSuiteV2Revision.Type;

export const LinxSuiteWorkScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("project") }),
  Schema.Struct({ kind: Schema.Literal("initiative"), initiativeId: LinxExpertV2Identifier }),
  Schema.Struct({
    kind: Schema.Literal("task"),
    taskId: LinxExpertV2Identifier,
    initiativeId: Schema.optionalKey(LinxExpertV2Identifier),
  }),
]);
export type LinxSuiteWorkScope = typeof LinxSuiteWorkScope.Type;

/**
 * A Suite Context may target an existing project work scope or the environment's managed
 * Scratch container. Scratch keeps the real `projectId`, but never carries project file rights.
 */
export const LinxSuiteContextScope = Schema.Union([
  LinxSuiteWorkScope,
  Schema.Struct({ kind: Schema.Literal("scratch") }),
]);
export type LinxSuiteContextScope = typeof LinxSuiteContextScope.Type;

/** Version of the new Suite session request contract. It never grants access by itself. */
export const LinxSuiteSessionProtocol = Schema.Literal(1);
export type LinxSuiteSessionProtocol = typeof LinxSuiteSessionProtocol.Type;

/**
 * User-requested capabilities for one thread task. This is an intent ceiling, not a grant:
 * the server intersects it with live session scopes, the frozen Expert snapshot, Suite
 * policy, project scope and host isolation before any tool or write is allowed.
 */
export const LinxTaskPermission = Schema.Struct({
  chat: Schema.optionalKey(Schema.Boolean),
  read: Schema.optionalKey(Schema.Boolean),
  scratchWrite: Schema.optionalKey(Schema.Boolean),
  projectWrite: Schema.optionalKey(Schema.Boolean),
  delegate: Schema.optionalKey(Schema.Boolean),
  worktree: Schema.optionalKey(Schema.Boolean),
  mcpTools: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        connectionId: LinxExpertV2Identifier,
        tools: Schema.Array(LinxExpertV2Identifier).check(
          Schema.isMinLength(1),
          uniqueBy((tool: string) => tool, "Task MCP tool names must be unique."),
        ),
      }),
    ).check(uniqueBy((grant) => grant.connectionId, "Task MCP connection IDs must be unique.")),
  ),
  nativeTools: Schema.optionalKey(
    Schema.Array(LinxExpertV2Identifier).check(
      uniqueBy((tool: string) => tool, "Task native tool names must be unique."),
    ),
  ),
});
export type LinxTaskPermission = typeof LinxTaskPermission.Type;

export interface LinxResolvedTaskPermission {
  readonly chat: boolean;
  readonly read: boolean;
  readonly scratchWrite: boolean;
  readonly projectWrite: boolean;
  readonly delegate?: boolean;
  readonly worktree?: boolean;
  readonly mcpTools: ReadonlyArray<{
    readonly connectionId: string;
    readonly tools: ReadonlyArray<string>;
  }>;
  readonly nativeTools: ReadonlyArray<string>;
}

const suiteReaders = Schema.NullOr(
  Schema.Array(LinxExpertV2Identifier).check(
    uniqueBy((actor: string) => actor, "Reader identities must be unique."),
  ),
);

const suiteWorkFolder = {
  root: LinxSuiteProjectRelativePath,
  readers: suiteReaders,
  definition: LinxSuiteProjectRelativePath,
  index: LinxSuiteProjectRelativePath,
};

export const LinxSuiteProjectRegistry = Schema.Struct({
  readers: suiteReaders,
  projectEntry: LinxSuiteProjectRelativePath,
  projectIndex: LinxSuiteProjectRelativePath,
  initiatives: Schema.Array(
    Schema.Struct({ initiativeId: LinxExpertV2Identifier, ...suiteWorkFolder }),
  ).check(uniqueBy((item) => item.initiativeId, "Initiative IDs must be unique.")),
  tasks: Schema.Array(
    Schema.Struct({
      taskId: LinxExpertV2Identifier,
      initiativeId: Schema.optionalKey(LinxExpertV2Identifier),
      ...suiteWorkFolder,
    }),
  ).check(uniqueBy((item) => item.taskId, "Task IDs must be unique.")),
  collaboration: Schema.optionalKey(
    Schema.Struct({
      reviewers: Schema.Array(LinxExpertV2Identifier).check(
        uniqueBy((actor: string) => actor, "Reviewer identities must be unique."),
      ),
      writers: Schema.Array(LinxExpertV2Identifier).check(
        uniqueBy((actor: string) => actor, "Writer identities must be unique."),
      ),
      decisionOwners: Schema.Array(
        Schema.Struct({
          documentPath: LinxSuiteProjectRelativePath,
          factScope: LinxExpertV2Identifier,
          actor: LinxExpertV2Identifier,
        }),
      ).check(
        uniqueBy(
          ({ documentPath, factScope }) => JSON.stringify([documentPath, factScope]),
          "Decision ownership must be unambiguous.",
        ),
      ),
    }),
  ),
  referenceLinks: Schema.optionalKey(
    Schema.Struct({
      outbound: Schema.Array(
        Schema.Struct({
          alias: LinxSuiteProjectRelativePath,
          targetProjectId: ProjectId,
          targetPath: LinxSuiteProjectRelativePath,
        }),
      ).check(uniqueBy((item) => item.alias.toLowerCase(), "Reference aliases must be unique.")),
      inbound: Schema.Array(
        Schema.Struct({
          sourceProjectId: ProjectId,
          alias: LinxSuiteProjectRelativePath,
          targetPath: LinxSuiteProjectRelativePath,
          targetScope: LinxSuiteWorkScope,
        }),
      ).check(
        uniqueBy(
          (item) =>
            JSON.stringify([
              item.sourceProjectId,
              item.alias.toLowerCase(),
              item.targetPath.toLowerCase(),
            ]),
          "Inbound reference links must be unambiguous.",
        ),
      ),
    }),
  ),
  references: Schema.Array(
    Schema.Struct({
      relativePath: LinxSuiteProjectRelativePath,
      readers: suiteReaders,
      seats: Schema.NullOr(
        Schema.Array(
          Schema.Struct({ suiteId: LinxExpertV2Identifier, memberKey: LinxExpertV2Identifier }),
        ).check(
          uniqueBy(
            (seat) => JSON.stringify([seat.suiteId, seat.memberKey]),
            "Seats must be unique.",
          ),
        ),
      ),
    }),
  ).check(uniqueBy((item) => item.relativePath, "Reference paths must be unique.")),
});
export type LinxSuiteProjectRegistry = typeof LinxSuiteProjectRegistry.Type;

export const LinxSuiteProjectRegistryRecord = Schema.Struct({
  revision: LinxExpertV2Revision,
  configuration: LinxSuiteProjectRegistry,
});
export type LinxSuiteProjectRegistryRecord = typeof LinxSuiteProjectRegistryRecord.Type;

export const LinxSetSuiteProjectRegistryInput = Schema.Struct({
  projectId: ProjectId,
  expectedRevision: NonNegativeInt,
  configuration: LinxSuiteProjectRegistry,
});
export type LinxSetSuiteProjectRegistryInput = typeof LinxSetSuiteProjectRegistryInput.Type;

export const LinxOpenSuiteContextInput = Schema.Struct({
  suiteId: LinxExpertV2Identifier,
  revision: LinxExpertV2Revision,
  projectId: ProjectId,
  scope: LinxSuiteContextScope,
  sessionProtocol: Schema.optionalKey(LinxSuiteSessionProtocol),
  clientRequestId: LinxExpertV2Identifier,
  modelSelection: Schema.optionalKey(suiteV2ModelSelection),
  taskPermission: Schema.optionalKey(LinxTaskPermission),
});
export type LinxOpenSuiteContextInput = typeof LinxOpenSuiteContextInput.Type;

export const LinxOpenSuiteContextResult = Schema.Struct({
  suiteContextId: LinxExpertV2Identifier,
  suiteSnapshotId: LinxExpertV2Identifier,
  contextRevision: LinxExpertV2Revision,
  references: Schema.Array(
    Schema.Struct({
      key: LinxExpertV2Identifier,
      relativePath: LinxExpertV2Text,
      versionPolicy: Schema.Literals(["pinAtOpen", "follow"]),
      sha256: Schema.NullOr(Sha256Hex),
    }),
  ),
});
export type LinxOpenSuiteContextResult = typeof LinxOpenSuiteContextResult.Type;

export const LinxSuiteDelegationWorkspaceMode = Schema.Literals([
  "read-only",
  "serial",
  "parallel",
]);
export type LinxSuiteDelegationWorkspaceMode = typeof LinxSuiteDelegationWorkspaceMode.Type;

export const LinxSuiteDelegationMergeStatus = Schema.Literals([
  "none",
  "pending",
  "merged",
  "conflict",
  "discarded",
]);
export type LinxSuiteDelegationMergeStatus = typeof LinxSuiteDelegationMergeStatus.Type;

export const LinxSuiteContextStateInput = Schema.Struct({
  suiteContextId: LinxExpertV2Identifier,
});
export type LinxSuiteContextStateInput = typeof LinxSuiteContextStateInput.Type;

export const LinxSuiteContextState = Schema.Struct({
  ...LinxSuiteContextStateInput.fields,
  status: Schema.Literals(["open", "draining", "closed"]),
  pendingRuns: NonNegativeInt,
  pendingDelegations: NonNegativeInt,
  contextWorktreePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  contextBranch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  contextHeadSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  writeLeaseThreadId: Schema.optionalKey(Schema.NullOr(ThreadId)),
  mainWorkspaceDirty: Schema.optionalKey(Schema.Boolean),
  pendingParallelMerges: Schema.optionalKey(NonNegativeInt),
  delegations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        taskId: Schema.String,
        parentThreadId: ThreadId,
        memberKey: Schema.String,
        status: Schema.String,
        updatedAt: Schema.String,
        childThreadId: Schema.optionalKey(ThreadId),
        delivery: Schema.optionalKey(Schema.String),
        workspaceMode: Schema.optionalKey(LinxSuiteDelegationWorkspaceMode),
        baseCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
        resultCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
        mergeStatus: Schema.optionalKey(LinxSuiteDelegationMergeStatus),
        changedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  nextCursor: Schema.optionalKey(Schema.String),
});
export type LinxSuiteContextState = typeof LinxSuiteContextState.Type;

export const LinxSuiteWorkspaceSeat = Schema.Struct({
  memberKey: LinxExpertV2Identifier,
  title: Schema.String,
  roleType: Schema.Literals(["coordinator", "specialist"]),
});
export type LinxSuiteWorkspaceSeat = typeof LinxSuiteWorkspaceSeat.Type;

export const LinxSuiteWorkspaceCatalog = Schema.Struct({
  enabled: Schema.Boolean,
  suites: Schema.Array(
    Schema.Struct({
      suiteId: LinxExpertV2Identifier,
      revision: LinxExpertV2Revision,
      name: Schema.String,
      seats: Schema.Array(LinxSuiteWorkspaceSeat),
      workflows: Schema.Array(
        Schema.Struct({
          workflowId: Schema.String.check(Schema.isMaxLength(64)),
          title: LinxExpertV2Identifier,
        }),
      ),
    }),
  ),
  contexts: Schema.Array(
    Schema.Struct({
      suiteContextId: LinxExpertV2Identifier,
      suiteId: LinxExpertV2Identifier,
      name: Schema.String,
      status: LinxSuiteContextState.fields.status,
      canClose: Schema.Boolean,
      seats: Schema.Array(LinxSuiteWorkspaceSeat),
      threads: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          title: Schema.String,
          memberKey: LinxExpertV2Identifier,
          active: Schema.Boolean,
          entryKind: Schema.Literals(["coordinator-root", "direct-member-root", "delegated-child"]),
          parentThreadId: Schema.optionalKey(ThreadId),
          taskId: Schema.optionalKey(Schema.String),
          status: Schema.optionalKey(Schema.String),
          failureReason: Schema.optionalKey(Schema.String),
          result: Schema.optionalKey(Schema.NullOr(Schema.String)),
          workspaceMode: Schema.optionalKey(LinxSuiteDelegationWorkspaceMode),
          mergeStatus: Schema.optionalKey(LinxSuiteDelegationMergeStatus),
          changedFiles: Schema.optionalKey(Schema.Array(Schema.String)),
          baseCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
          resultCommitSha: Schema.optionalKey(Schema.NullOr(Schema.String)),
          updatedAt: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
export type LinxSuiteWorkspaceCatalog = typeof LinxSuiteWorkspaceCatalog.Type;

export const LinxSuiteWorkspaceCatalogInput = Schema.Struct({
  projectId: ProjectId,
  scope: Schema.optionalKey(LinxSuiteContextScope),
  sessionProtocol: Schema.optionalKey(LinxSuiteSessionProtocol),
});
export type LinxSuiteWorkspaceCatalogInput = typeof LinxSuiteWorkspaceCatalogInput.Type;

/** First user input shared by Expert launches, Suite launches and Suite member openings. */
export const LinxInitialMessage = Schema.Struct({
  text: Schema.String,
  attachments: Schema.optionalKey(Schema.Array(ChatAttachment)),
  context: Schema.optionalKey(OrchestrationMessageContext),
});
export type LinxInitialMessage = typeof LinxInitialMessage.Type;

export const LinxOpenSuiteMemberInput = Schema.Struct({
  suiteContextId: LinxExpertV2Identifier,
  memberKey: LinxExpertV2Identifier,
  workflowId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  sessionProtocol: Schema.optionalKey(LinxSuiteSessionProtocol),
  clientRequestId: Schema.optionalKey(LinxExpertV2Identifier),
  expectedGeneration: Schema.optionalKey(LinxExpertV2Revision),
  modelSelection: Schema.optionalKey(suiteV2ModelSelection),
  taskPermission: Schema.optionalKey(LinxTaskPermission),
  initialMessage: Schema.optionalKey(
    Schema.Struct({
      clientRequestId: LinxExpertV2Identifier,
      ...LinxInitialMessage.fields,
    }),
  ),
});
export type LinxOpenSuiteMemberInput = typeof LinxOpenSuiteMemberInput.Type;

export const LinxOpenSuiteMemberResult = Schema.Struct({
  threadId: ThreadId,
  memberKey: LinxExpertV2Identifier,
  generation: LinxExpertV2Revision,
  reused: Schema.Boolean,
});
export type LinxOpenSuiteMemberResult = typeof LinxOpenSuiteMemberResult.Type;

export const LinxSaveSuiteInput = Schema.Struct({
  suiteId: Schema.optionalKey(TrimmedNonEmptyString),
  expectedRevision: Schema.optionalKey(NonNegativeInt),
  name: TrimmedNonEmptyString,
  leadExpertId: TrimmedNonEmptyString,
  leadExpertRevision: NonNegativeInt,
  members: Schema.Array(LinxSuiteMemberInput),
  policy: LinxSuitePolicy,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxSaveSuiteInput = typeof LinxSaveSuiteInput.Type;

export const LinxArchiveSuiteInput = Schema.Struct({
  suiteId: TrimmedNonEmptyString,
  expectedRevision: NonNegativeInt,
});
export type LinxArchiveSuiteInput = typeof LinxArchiveSuiteInput.Type;

export const LinxSuiteMember = Schema.Struct({
  memberKey: TrimmedNonEmptyString,
  expertId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  snapshotId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxSuiteMember = typeof LinxSuiteMember.Type;

export const LinxSuiteSummary = Schema.Struct({
  suiteId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  currentRevision: NonNegativeInt,
  leadExpertId: TrimmedNonEmptyString,
  memberCount: NonNegativeInt,
  archived: Schema.Boolean,
  updatedAt: TrimmedNonEmptyString,
  icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
});
export type LinxSuiteSummary = typeof LinxSuiteSummary.Type;

export const LinxSuiteDetail = Schema.Struct({
  ...LinxSuiteSummary.fields,
  leadExpertRevision: NonNegativeInt,
  leadSnapshotId: TrimmedNonEmptyString,
  members: Schema.Array(LinxSuiteMember),
  policy: LinxSuitePolicy,
});
export type LinxSuiteDetail = typeof LinxSuiteDetail.Type;

export const LinxLaunchSuiteInput = Schema.Struct({
  clientRequestId: TrimmedNonEmptyString,
  suiteId: TrimmedNonEmptyString,
  suiteRevision: Schema.optionalKey(NonNegativeInt),
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  taskPermission: Schema.optionalKey(LinxTaskPermission),
  initialMessage: LinxInitialMessage,
});
export type LinxLaunchSuiteInput = typeof LinxLaunchSuiteInput.Type;

export const LinxSuiteLaunchResult = Schema.Struct({
  threadId: ThreadId,
  suiteSnapshotId: TrimmedNonEmptyString,
  leadSnapshotId: TrimmedNonEmptyString,
  resumed: Schema.Boolean,
});
export type LinxSuiteLaunchResult = typeof LinxSuiteLaunchResult.Type;

export const LinxSuiteBinding = Schema.Struct({
  threadId: ThreadId,
  suiteId: TrimmedNonEmptyString,
  suiteRevision: NonNegativeInt,
  suiteSnapshotId: TrimmedNonEmptyString,
  leadExpertId: TrimmedNonEmptyString,
  leadRevision: NonNegativeInt,
  projectId: ProjectId,
  createdAt: TrimmedNonEmptyString,
});
export type LinxSuiteBinding = typeof LinxSuiteBinding.Type;

export const LinxSuiteDelegateInput = Schema.Struct({
  memberKey: TrimmedNonEmptyString,
  clientRequestId: TrimmedNonEmptyString,
  objective: TrimmedNonEmptyString,
  acceptance: Schema.String,
  workspaceMode: Schema.optionalKey(LinxSuiteDelegationWorkspaceMode),
  taskPermission: Schema.optionalKey(LinxTaskPermission),
  references: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        refId: LinxExpertV2Identifier,
        version: Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)),
      }),
    ).check(
      Schema.isMaxLength(16),
      uniqueBy(({ refId }) => refId, "Reference IDs must be unique."),
    ),
  ),
  gateReceiptIds: Schema.optionalKey(
    Schema.Array(LinxExpertV2Identifier).check(Schema.isMaxLength(32)),
  ),
});
export type LinxSuiteDelegateInput = typeof LinxSuiteDelegateInput.Type;

export const LinxSuiteDelegateResult = Schema.Struct({
  memberKey: TrimmedNonEmptyString,
  taskId: TrimmedNonEmptyString,
  workspaceMode: Schema.optionalKey(LinxSuiteDelegationWorkspaceMode),
});
export type LinxSuiteDelegateResult = typeof LinxSuiteDelegateResult.Type;

export const LinxSuiteWorktreeStatusResult = Schema.Struct({
  suiteContextId: LinxExpertV2Identifier,
  contextWorktreePath: Schema.NullOr(Schema.String),
  contextBranch: Schema.NullOr(Schema.String),
  contextHeadSha: Schema.NullOr(Schema.String),
  writeLeaseThreadId: Schema.NullOr(ThreadId),
  mainWorkspaceDirty: Schema.Boolean,
  delegations: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      childThreadId: ThreadId,
      memberKey: Schema.String,
      state: Schema.String,
      workspaceMode: LinxSuiteDelegationWorkspaceMode,
      baseCommitSha: Schema.NullOr(Schema.String),
      resultCommitSha: Schema.NullOr(Schema.String),
      mergeStatus: LinxSuiteDelegationMergeStatus,
      changedFiles: Schema.Array(Schema.String),
      worktreePath: Schema.NullOr(Schema.String),
      worktreeBranch: Schema.NullOr(Schema.String),
    }),
  ),
});
export type LinxSuiteWorktreeStatusResult = typeof LinxSuiteWorktreeStatusResult.Type;

export const LinxSuiteMergeWorktreeInput = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  strategy: Schema.optionalKey(Schema.Literals(["merge", "squash"])),
});
export type LinxSuiteMergeWorktreeInput = typeof LinxSuiteMergeWorktreeInput.Type;

export const LinxSuiteMergeWorktreeResult = Schema.Struct({
  status: Schema.Literals(["merged", "noop", "conflict"]),
  taskId: TrimmedNonEmptyString,
  targetBranch: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  conflictingFiles: Schema.Array(Schema.String),
  summary: Schema.String,
});
export type LinxSuiteMergeWorktreeResult = typeof LinxSuiteMergeWorktreeResult.Type;

export const LinxSuiteDiscardWorktreeInput = Schema.Struct({
  taskId: TrimmedNonEmptyString,
});
export type LinxSuiteDiscardWorktreeInput = typeof LinxSuiteDiscardWorktreeInput.Type;

export const LinxSuiteDiscardWorktreeResult = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  discarded: Schema.Boolean,
});
export type LinxSuiteDiscardWorktreeResult = typeof LinxSuiteDiscardWorktreeResult.Type;

export const LinxSuiteMergeContextToMainInput = Schema.Struct({
  suiteContextId: LinxExpertV2Identifier,
  strategy: Schema.optionalKey(Schema.Literals(["squash", "merge"])),
});
export type LinxSuiteMergeContextToMainInput = typeof LinxSuiteMergeContextToMainInput.Type;

export const LinxSuiteMergeContextToMainResult = Schema.Struct({
  status: Schema.Literals(["merged", "noop", "conflict", "dirty-main"]),
  targetBranch: Schema.NullOr(Schema.String),
  sourceBranch: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  conflictingFiles: Schema.Array(Schema.String),
  summary: Schema.String,
});
export type LinxSuiteMergeContextToMainResult = typeof LinxSuiteMergeContextToMainResult.Type;

export const LinxLaunchThreadInput = Schema.Struct({
  clientRequestId: TrimmedNonEmptyString,
  snapshotId: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  taskPermission: Schema.optionalKey(LinxTaskPermission),
  initialMessage: LinxInitialMessage,
});
export type LinxLaunchThreadInput = typeof LinxLaunchThreadInput.Type;

export const LinxLaunchThreadResult = Schema.Struct({
  threadId: ThreadId,
  snapshotId: TrimmedNonEmptyString,
  resumed: Schema.Boolean,
});
export type LinxLaunchThreadResult = typeof LinxLaunchThreadResult.Type;

export const LinxThreadBinding = Schema.Struct({
  threadId: ThreadId,
  snapshotId: TrimmedNonEmptyString,
  expertId: TrimmedNonEmptyString,
  revision: NonNegativeInt,
  projectId: ProjectId,
  contentHash: Sha256Hex,
  frozenSkills: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        packageId: TrimmedNonEmptyString,
        name: TrimmedNonEmptyString,
        description: Schema.optionalKey(Schema.String),
        category: Schema.optionalKey(Schema.NullOr(LinxSkillCategory)),
      }),
    ),
  ),
  expertTitle: Schema.optionalKey(TrimmedNonEmptyString),
  expertIcon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
  suite: Schema.optionalKey(
    Schema.Struct({
      suiteId: Schema.optionalKey(TrimmedNonEmptyString),
      name: TrimmedNonEmptyString,
      revision: NonNegativeInt,
      role: Schema.Literals(["lead", "member"]),
      memberTitle: Schema.optionalKey(TrimmedNonEmptyString),
      icon: Schema.optionalKey(Schema.NullOr(LinxIdentityIcon)),
      suiteContextId: Schema.optionalKey(LinxExpertV2Identifier),
      suiteSnapshotId: Schema.optionalKey(LinxExpertV2Identifier),
      memberKey: Schema.optionalKey(LinxExpertV2Identifier),
      lockedDriver: Schema.optionalKey(Schema.NullOr(Schema.String)),
      lockedProviderInstanceId: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
      entryKind: Schema.optionalKey(
        Schema.Literals([
          "coordinator-root",
          "direct-member-root",
          "delegated-child",
          "isolated-replay",
        ]),
      ),
      workflowId: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
  /** The server-resolved Expert execution gate, when the thread projection is available. */
  execution: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literals(["native", "toolkit"]),
      requestedRuntimeMode: RuntimeMode,
      effectiveRuntimeMode: RuntimeMode,
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
  createdAt: TrimmedNonEmptyString,
});
export type LinxThreadBinding = typeof LinxThreadBinding.Type;

export const LinxAuditRunInput = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
});
export type LinxAuditRunInput = typeof LinxAuditRunInput.Type;

export const LinxRunNativeCallEvidence = Schema.Struct({
  nativeCallId: Schema.NullOr(TrimmedNonEmptyString),
  providerTurnId: Schema.NullOr(TrimmedNonEmptyString),
  kind: Schema.Literals(["command", "tool"]),
  driver: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  cwd: Schema.NullOr(Schema.String),
  commandSha256: Schema.NullOr(Sha256Hex),
  exitCode: Schema.NullOr(Schema.Int),
  binding: Schema.Literals(["verified", "rejected"]),
  classification: Schema.Literals(["not_verified", "commandResult", "frozenSkillDelivery"]),
  reasons: Schema.Array(Schema.String),
});
export type LinxRunNativeCallEvidence = typeof LinxRunNativeCallEvidence.Type;

export const LinxRunArtifactEvidence = Schema.Struct({
  nativeCallId: TrimmedNonEmptyString,
  relativePath: LinxSuiteProjectRelativePath,
  expectedSha256: Schema.NullOr(Sha256Hex),
  recordedSha256: Sha256Hex,
  observedSha256: Schema.NullOr(Sha256Hex),
  producedOrUpdated: Schema.Boolean,
  verification: Schema.Literals(["verified", "unavailable", "mismatch", "rejected"]),
  classification: Schema.Literals(["not_verified", "commandResult", "frozenSkillDelivery"]),
  reasons: Schema.Array(Schema.String),
});
export type LinxRunArtifactEvidence = typeof LinxRunArtifactEvidence.Type;

/** Digest of the exact original user input, including attachments and Composer context. */
export const LinxMessageInputDigest = Schema.Struct({
  textSha256: Sha256Hex,
  attachmentsSha256: Sha256Hex,
  contextSha256: Sha256Hex,
  inputSha256: Sha256Hex,
});
export type LinxMessageInputDigest = typeof LinxMessageInputDigest.Type;

export const LinxRunAudit = Schema.Struct({
  ...LinxAuditRunInput.fields,
  workflowId: Schema.optionalKey(LinxSuiteV2Workflow.fields.workflowId),
  workflowSkillRef: Schema.optionalKey(LinxSkillRef),
  workflowAssemblyHash: Schema.optionalKey(Sha256Hex),
  replayOf: Schema.optionalKey(LinxAuditRunInput),
  runStatus: Schema.String,
  conclusion: Schema.Literals(["reconstructible", "partial", "integrity_failure"]),
  snapshotId: Schema.String,
  assemblyHash: Schema.NullOr(Schema.String),
  suiteContextId: Schema.NullOr(Schema.String),
  suiteSnapshotId: Schema.NullOr(Schema.String),
  memberKey: Schema.NullOr(Schema.String),
  sandbox: Schema.NullOr(Schema.Literals(["read-only", "workspace-write"])),
  providerVersion: Schema.NullOr(Schema.String),
  modelSelection: Schema.NullOr(ModelSelection),
  continuationOfRunId: Schema.NullOr(RunId),
  inputDigest: Schema.optionalKey(LinxMessageInputDigest),
  turns: Schema.Array(
    Schema.Struct({
      turnId: Schema.String,
      driver: Schema.optionalKey(Schema.String),
      instanceId: Schema.String,
      model: Schema.String,
      status: Schema.String,
    }),
  ),
  items: Schema.Array(Schema.Struct({ type: Schema.String, status: Schema.String })),
  references: Schema.Array(
    Schema.Struct({
      refId: Schema.String,
      version: Schema.String,
      sha256: Schema.String,
      verification: Schema.Literals(["verified", "unavailable"]),
    }),
  ),
  providerInputEvidence: Schema.optionalKey(
    Schema.Struct({
      invocations: NonNegativeInt,
      turns: NonNegativeInt,
    }),
  ),
  artifactEvidence: Schema.optionalKey(
    Schema.Struct({
      deliveryClassification: Schema.Literals([
        "not_verified",
        "commandResult",
        "frozenSkillDelivery",
      ]),
      calls: Schema.Array(LinxRunNativeCallEvidence),
      artifacts: Schema.Array(LinxRunArtifactEvidence),
      reasons: Schema.Array(Schema.String),
      truncated: Schema.Boolean,
    }),
  ),
  gaps: Schema.Array(Schema.String),
});
export type LinxRunAudit = typeof LinxRunAudit.Type;

export const LinxReplayRunResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("not_available"), audit: LinxRunAudit }),
  Schema.Struct({
    status: Schema.Literal("started"),
    audit: LinxRunAudit,
    replayThreadId: ThreadId,
    replayRunId: RunId,
  }),
]);
export type LinxReplayRunResult = typeof LinxReplayRunResult.Type;

export const LinxFailureCode = Schema.Literals([
  "invalid_request",
  "idempotency_conflict",
  "not_found",
  "revision_conflict",
  "dependency_missing",
  "limit_exceeded",
  "snapshot_missing",
  "snapshot_integrity",
  "binding_missing",
  "launch_failed",
  "provider_unavailable",
  "incompatible",
  "unsupported",
  "forbidden",
]);
export type LinxFailureCode = typeof LinxFailureCode.Type;

export const LinxFailure = Schema.Struct({
  code: LinxFailureCode,
  message: TrimmedNonEmptyString,
  threadId: Schema.optionalKey(ThreadId),
});
export type LinxFailure = typeof LinxFailure.Type;

export const LinxExpertSkillFailure = Schema.Struct({
  ...LinxFailure.fields,
  preview: Schema.optionalKey(LinxExpertSkillPreview),
  resolution: Schema.optionalKey(LinxSkillResolutionDetail),
});
export type LinxExpertSkillFailure = typeof LinxExpertSkillFailure.Type;
export type ExternalAgentId = typeof ExternalAgentId.Type;
export type McpTransportKind = typeof McpTransportKind.Type;
export type McpDiscoveryStatus = typeof McpDiscoveryStatus.Type;
export type SyncHealthStatus = typeof SyncHealthStatus.Type;
export type SideEffectClass = typeof SideEffectClass.Type;
export type SkillGroup = typeof SkillGroup.Type;
export type BoundExpertBadge = typeof BoundExpertBadge.Type;
export type AgentPathCandidate = typeof AgentPathCandidate.Type;
