import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration001 from "./Migrations/001_Initial.ts";
import Migration002 from "./Migrations/002_ExpertDefinitionsSkills.ts";
import Migration003 from "./Migrations/003_McpConnections.ts";
import Migration004 from "./Migrations/004_McpConnectionAuth.ts";
import Migration005 from "./Migrations/005_Suites.ts";
import Migration006 from "./Migrations/006_SuiteDelegationRecovery.ts";
import Migration007 from "./Migrations/007_IdentityIcons.ts";
import Migration008 from "./Migrations/008_SkillV2Sources.ts";
import Migration009 from "./Migrations/009_ExpertSkillAssemblies.ts";
import Migration010 from "./Migrations/010_ExpertV2Publication.ts";
import Migration011 from "./Migrations/011_ExpertRunIdentity.ts";
import Migration012 from "./Migrations/012_SuiteSchemaVersion.ts";
import Migration013 from "./Migrations/013_SuiteV2Publication.ts";
import Migration014 from "./Migrations/014_SuiteContexts.ts";
import Migration015 from "./Migrations/015_SuiteFrontstageSlots.ts";
import Migration016 from "./Migrations/016_SuiteProjectRegistry.ts";
import Migration017 from "./Migrations/017_SuiteReferenceReceipts.ts";
import Migration018 from "./Migrations/018_SuiteDrafts.ts";
import Migration019 from "./Migrations/019_SuiteGates.ts";
import Migration020 from "./Migrations/020_SuiteDelegatedChildren.ts";
import Migration021 from "./Migrations/021_SuitePublications.ts";
import Migration022 from "./Migrations/022_SuiteReferenceLinks.ts";
import Migration023 from "./Migrations/023_SuiteProjectIndexRefresh.ts";
import Migration024 from "./Migrations/024_SuiteContextLifecycle.ts";
import Migration025 from "./Migrations/025_SuiteRecovery.ts";
import Migration028 from "./Migrations/028_ExpertDriver.ts";
import Migration029 from "./Migrations/029_SuiteSession.ts";
import Migration030 from "./Migrations/030_SuiteScratchReclaim.ts";
import Migration031 from "./Migrations/031_ExpertMetadataRevision.ts";
import Migration032 from "./Migrations/032_SuiteWorkflows.ts";
import Migration034 from "./Migrations/034_SkillUnifiedSync.ts";
import Migration035 from "./Migrations/035_McpMultiTransportAndSecrets.ts";
import Migration036 from "./Migrations/036_SuiteContextWorktreeAndMerge.ts";
import Migration037 from "./Migrations/037_LinxInputParity.ts";
import Migration038 from "./Migrations/038_TaskPermissions.ts";
import Migration039 from "./Migrations/039_StudioTrash.ts";
import Migration033 from "./Migrations/033_ExpertNativeCommandPolicy.ts";
import Migration027 from "./Migrations/027_SuiteIsolatedReplay.ts";
import Migration026 from "./Migrations/026_SuiteProviderInputEvidence.ts";
import { LinxSqlClient } from "./LinxSqlite.ts";

const migrationRecord = {
  "001_Initial": Migration001,
  "002_ExpertDefinitionsSkills": Migration002,
  "003_McpConnections": Migration003,
  "004_McpConnectionAuth": Migration004,
  "005_Suites": Migration005,
  "006_SuiteDelegationRecovery": Migration006,
  "007_IdentityIcons": Migration007,
  "008_SkillV2Sources": Migration008,
  "009_ExpertSkillAssemblies": Migration009,
  "010_ExpertV2Publication": Migration010,
  "011_ExpertRunIdentity": Migration011,
  "012_SuiteSchemaVersion": Migration012,
  "013_SuiteV2Publication": Migration013,
  "014_SuiteContexts": Migration014,
  "015_SuiteFrontstageSlots": Migration015,
  "016_SuiteProjectRegistry": Migration016,
  "017_SuiteReferenceReceipts": Migration017,
  "018_SuiteDrafts": Migration018,
  "019_SuiteGates": Migration019,
  "020_SuiteDelegatedChildren": Migration020,
  "021_SuitePublications": Migration021,
  "022_SuiteReferenceLinks": Migration022,
  "023_SuiteProjectIndexRefresh": Migration023,
  "024_SuiteContextLifecycle": Migration024,
  "025_SuiteRecovery": Migration025,
  "026_SuiteProviderInputEvidence": Migration026,
  "027_SuiteIsolatedReplay": Migration027,
  "028_ExpertDriver": Migration028,
  "029_SuiteSession": Migration029,
  "030_SuiteScratchReclaim": Migration030,
  "031_ExpertMetadataRevision": Migration031,
  "032_SuiteWorkflows": Migration032,
  "033_ExpertNativeCommandPolicy": Migration033,
  "034_SkillUnifiedSync": Migration034,
  "035_McpMultiTransportAndSecrets": Migration035,
  "036_SuiteContextWorktreeAndMerge": Migration036,
  "037_LinxInputParity": Migration037,
  "038_TaskPermissions": Migration038,
  "039_StudioTrash": Migration039,
};

const migrations = Migrator.fromRecord(migrationRecord);

const run = Migrator.make({});

/** Migrations up to and including `last`, for upgrade fixtures that pin a historical ledger. */
export const migrationsThrough = (
  last: keyof typeof migrationRecord,
): ReturnType<typeof Migrator.fromRecord> =>
  Migrator.fromRecord(
    Object.fromEntries(Object.entries(migrationRecord).filter(([name]) => name <= last)),
  );

export const runLinxMigrations = Effect.gen(function* () {
  const client = yield* LinxSqlClient;
  return yield* Effect.provideService(
    run({ loader: migrations, table: "linx_migrations" }),
    SqlClient.SqlClient,
    client,
  );
});
