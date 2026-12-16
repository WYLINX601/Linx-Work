import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentId,
  LinxExpertSkillFailure,
  LinxImportSkillInput,
  LinxSkillPackageDetail,
  LinxWsRpcGroup,
  ProviderDriverKind,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WS_METHODS,
  type LinxRunAudit,
  type LinxSuiteV2Summary,
  type LinxSuiteWorkspaceCatalog,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as RpcTest from "effect/rpc/RpcTest";

import { WorkspaceAssetImport } from "../assets/WorkspaceAssetImport.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import {
  ExpertDefinitionService,
  layer as expertDefinitions,
} from "./expert/ExpertDefinitionService.ts";
import { ExpertSnapshotService, layer as expertSnapshots } from "./expert/ExpertSnapshotService.ts";
import { McpConnectionService } from "./mcp/McpConnectionService.ts";
import { LinxSecretStoreError } from "./persistence/Errors.ts";
import * as LinxResourceStore from "./persistence/LinxResourceStore.ts";
import * as LinxSqlite from "./persistence/LinxSqlite.ts";
import { runLinxMigrations } from "./persistence/Migrations.ts";
import * as LinxRpc from "./rpc.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { SuiteV2ExecutionPolicy } from "./suite/SuiteV2ExecutionPolicy.ts";
import { expertAdmissionFromEligibility } from "./expert/ExpertAdmission.ts";
import { makeExpertAvailabilitySnapshot } from "./expert/ExpertAvailabilitySnapshot.ts";
import { makeExpertModelCatalog } from "./expert/ExpertModelCatalog.ts";
import { evaluateExpertModelPolicy } from "./expert/ExpertModelPolicy.ts";
import { SuiteWorktreeManager } from "./suite/SuiteWorktreeManager.ts";
import * as SkillPackageService from "./skill/SkillPackageService.ts";
import { SuiteContextService } from "./suite/SuiteContextService.ts";
import { SuiteLaunchService } from "./suite/SuiteLaunchService.ts";
import { SuiteMemberService } from "./suite/SuiteMemberService.ts";
import { SuiteSessionAdmission } from "./suite/SuiteSessionAdmission.ts";
import { SuiteService } from "./suite/SuiteService.ts";
import { SuiteV2Service } from "./suite/SuiteV2Service.ts";
import { LinxLaunchService } from "./thread/LinxLaunchService.ts";
import { LinxRunAuditService } from "./thread/LinxRunAuditService.ts";
import { ThreadBindingRepository } from "./thread/ThreadBindingRepository.ts";

const decodeImport = Schema.decodeUnknownSync(LinxImportSkillInput);
const encodeExpertSkillFailure = Schema.encodeSync(LinxExpertSkillFailure);
const encodePackageDetail = Schema.encodeSync(LinxSkillPackageDetail);

it.effect("enforces the approved preview hash through the registered Skill RPC handlers", () =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* files.makeTempDirectoryScoped();
    const directory = path.join(root, "reviewer");
    const storage = path.join(root, "resources");
    yield* files.makeDirectory(directory);
    yield* files.makeDirectory(storage);
    yield* files.writeFileString(
      path.join(directory, "linx-skill.json"),
      '{"schemaVersion":2,"name":"reviewer","version":"1","category":"professional","entry":"SKILL.md"}',
    );
    const entryPath = path.join(directory, "SKILL.md");
    const entry = "---\nname: reviewer\ndescription: Review the evidence.\n---\n";
    yield* files.writeFileString(entryPath, entry);

    const resources = LinxResourceStore.layer(storage);
    const database = Layer.effectDiscard(runLinxMigrations).pipe(
      Layer.provideMerge(LinxSqlite.layer(":memory:")),
    );
    const skills = SkillPackageService.layer.pipe(Layer.provide(resources));
    const services = Layer.mergeAll(
      expertDefinitions.pipe(Layer.provide(Layer.mergeAll(resources, skills, expertSnapshots))),
      skills,
      resources,
      expertSnapshots,
      Layer.mock(ProviderRegistry)({
        getExpertAvailabilitySnapshots: (instanceIds) =>
          Effect.sync(() => {
            const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
            const admission = expertAdmissionFromEligibility(
              {
                version: 1,
                revision: "v1",
                byEntry: {
                  standalone: { state: "ready" },
                  "direct-member-root": { state: "ready" },
                  "delegated-child": { state: "ready" },
                  "coordinator-root": { state: "ready" },
                  "isolated-replay": { state: "ready" },
                },
              },
              selection.instanceId,
              ProviderDriverKind.make("codex"),
            );
            const snapshot = makeExpertAvailabilitySnapshot({
              admission,
              catalog: makeExpertModelCatalog({
                instanceId: selection.instanceId,
                models: [
                  {
                    slug: "test",
                    name: "Test",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                retainedSlugs: new Set(),
              }),
            });
            const selected = instanceIds ?? [selection.instanceId];
            return new Map(
              selected
                .filter((instanceId) => instanceId === selection.instanceId)
                .map((instanceId) => [instanceId, snapshot] as const),
            );
          }),
      }),
      Layer.mock(SuiteV2ExecutionPolicy)({
        evaluateModel: (_project, selection, entry, snapshot) =>
          Effect.sync(() => {
            assert.equal(entry, "standalone");
            return evaluateExpertModelPolicy({ snapshot, entry, selection });
          }),
      }),
      Layer.mock(McpConnectionService)({}),
      Layer.mock(SuiteLaunchService)({}),
      Layer.mock(SuiteService)({}),
      Layer.mock(LinxLaunchService)({}),
      Layer.mock(ThreadBindingRepository)({}),
      Layer.mock(WorkspaceAssetImport)({}),
    ).pipe(Layer.provide(database));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(LinxWsRpcGroup);
      const approved = yield* client[WS_METHODS.linxSkillsPreview]({ path: directory });
      const original = yield* client[WS_METHODS.linxSkillsImport](
        decodeImport({
          path: directory,
          expectedContentHash: approved.contentHash,
        }),
      );
      assert.equal(original.importedRef?.revision, 1);

      yield* files.writeFileString(entryPath, `${entry}\nNew revision.\n`);
      const stale = yield* Effect.flip(
        client[WS_METHODS.linxSkillsImport](
          decodeImport({
            path: directory,
            expectedContentHash: approved.contentHash,
          }),
        ),
      );
      assert.propertyVal(stale, "code", "revision_conflict");
      const preserved = yield* client[WS_METHODS.linxSkillsGet]({
        packageId: approved.packageId,
      });
      assert.equal(preserved?.currentRevision, 1);

      const revised = yield* client[WS_METHODS.linxSkillsPreview]({ path: directory });
      const published = yield* client[WS_METHODS.linxSkillsImport]({
        path: directory,
        expectedContentHash: revised.contentHash,
      });
      const wire = encodePackageDetail(published);
      assert.deepEqual(wire.importedRef, {
        packageId: approved.packageId,
        revision: 2,
        contentHash: revised.contentHash,
      });

      assert.isDefined(wire.importedRef);
      const legacyWrite = yield* Effect.flip(
        client[WS_METHODS.linxExpertsCreateSnapshot]({
          expertId: "legacy",
          revision: 1,
          persona: "Review carefully.",
          references: [],
          skillSelection: [wire.importedRef],
          mcpGrants: [],
          connectionRevisions: {},
        }),
      );
      assert.propertyVal(legacyWrite, "code", "invalid_request");
      const reader = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
        Effect.provide(RpcAuthorization.layer([AuthOrchestrationReadScope])),
      );
      const searched = yield* reader[WS_METHODS.linxSkillsSearch]({
        query: "evidence",
        category: "professional",
        source: "directory",
      });
      assert.deepEqual(
        searched.map((entry) => entry.ref),
        [wire.importedRef],
      );
      const draft = {
        title: "Reviewer",
        persona: "Review carefully.",
        references: [],
        mcpGrants: [],
        skillRoots: [wire.importedRef],
      };
      const preview = yield* client[WS_METHODS.linxExpertsPreviewSkills]({
        skillRoots: draft.skillRoots,
      });
      const request = { ...draft, approvedAssemblyHash: preview.assembly.assemblyHash };
      const denied = yield* Effect.flip(reader[WS_METHODS.linxExpertsPublishSkills](request));
      assert.propertyVal(denied, "_tag", "EnvironmentAuthorizationError");
      const mismatch = yield* Effect.flip(
        client[WS_METHODS.linxExpertsPublishSkills]({
          ...request,
          approvedAssemblyHash: "0".repeat(64),
        }),
      );
      assert.propertyVal(mismatch, "code", "revision_conflict");
      if (!("code" in mismatch)) throw new Error("Expected domain error");
      assert.deepEqual(encodeExpertSkillFailure(mismatch).preview, preview);
      const expert = yield* client[WS_METHODS.linxExpertsPublishSkills](request);
      assert.equal(expert.assemblyHash, request.approvedAssemblyHash);
      assert.deepEqual(expert.skillRoots, draft.skillRoots);

      const publishV2 = {
        clientRequestId: "publish-expert-v2",
        approvedAssemblyHash: request.approvedAssemblyHash,
        configuration: {
          title: draft.title,
          description: "Review a change.",
          roleType: "specialist" as const,
          persona: draft.persona,
          instructions: "Check the frozen Skill.",
          roleSource: null,
          skillRoots: draft.skillRoots,
          references: [],
          nativeTools: [],
          mcpGrants: [],
        },
        preferredModel: null,
      };
      const v2 = yield* client[WS_METHODS.linxExpertsPublishV2](publishV2);
      assert.deepEqual(yield* client[WS_METHODS.linxExpertsPublishV2](publishV2), v2);
      const selection = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
      const requestPreview = {
        projectId: ProjectId.make("fixture-project"),
        target: { kind: "expert" as const, snapshotId: v2.snapshotId },
        explicit: selection,
        candidates: [
          { selection, revision: "v1" },
          { selection, revision: "stale" },
        ],
      };
      const previewResult = yield* client[WS_METHODS.linxExpertPreviewModels](requestPreview);
      assert.deepEqual(
        previewResult.frozenSkills?.map((s) => [s.packageId, s.name]),
        [[wire.importedRef.packageId, "reviewer"]],
      );
      assert.deepEqual(previewResult.selected, selection);
      assert.equal(previewResult.source, "explicit");
      assert.deepEqual(
        previewResult.results.map((r) => r.allowed),
        [true, false],
      );
      assert.equal(previewResult.results[1]?.reason, "CATALOG_CHANGED");
      assert.isDefined(previewResult.snapshotRevision);
      assert.isDefined(previewResult.catalogRevision);
      yield* Effect.flip(
        client[WS_METHODS.linxExpertPreviewModels]({
          ...requestPreview,
          target: { kind: "expert", snapshotId: "absent" },
        }),
      );
      const legacyList = yield* client[WS_METHODS.linxExpertsList]({});
      assert.isFalse(legacyList.some((summary) => summary.expertId === v2.expertId));
      const picker = yield* client[WS_METHODS.linxExpertsList]({ includeV2: true });
      const listed = picker.find((summary) => summary.expertId === v2.expertId);
      assert.equal(listed?.schemaVersion, 2);
      assert.equal(listed?.snapshotId, v2.snapshotId);
      assert.deepEqual(listed?.preferredModel, v2.preferredModel);
      assert.deepEqual(yield* reader[WS_METHODS.linxExpertsGetV2]({ expertId: v2.expertId }), v2);
      const historical = yield* reader[WS_METHODS.linxExpertsGetRevisionV2]({
        expertId: v2.expertId,
        revision: v2.currentRevision,
      });
      assert.equal(historical?.snapshotId, v2.snapshotId);
      assert.deepEqual(historical?.configuration, v2.configuration);
      const replayWithoutWriteScope = yield* Effect.flip(
        reader[WS_METHODS.linxExpertsPublishV2](publishV2),
      );
      assert.propertyVal(replayWithoutWriteScope, "_tag", "EnvironmentAuthorizationError");
      const legacyV2Write = yield* Effect.flip(
        client[WS_METHODS.linxExpertsCreateSnapshot]({
          expertId: v2.expertId,
          revision: v2.currentRevision + 1,
          persona: "Legacy write",
          references: [],
          skillSelection: [],
          mcpGrants: [],
          connectionRevisions: {},
        }),
      );
      assert.propertyVal(legacyV2Write, "code", "incompatible");
      const archiveV2 = { expertId: v2.expertId, expectedRevision: v2.currentRevision };
      const archiveWithoutWriteScope = yield* Effect.flip(
        reader[WS_METHODS.linxExpertsArchiveV2](archiveV2),
      );
      assert.propertyVal(archiveWithoutWriteScope, "_tag", "EnvironmentAuthorizationError");
      const v2Archived = yield* client[WS_METHODS.linxExpertsArchiveV2](archiveV2);
      assert.isTrue(v2Archived.archived);
      assert.deepEqual(yield* client[WS_METHODS.linxExpertsPublishV2](publishV2), v2);

      const archive = { packageId: approved.packageId, expectedRevision: 2 };
      const legacyArchive = yield* Effect.flip(client[WS_METHODS.linxSkillsArchive](archive));
      assert.propertyVal(legacyArchive, "code", "invalid_request");
      const archived = yield* client[WS_METHODS.linxSkillsArchive]({
        ...archive,
        schemaVersion: 2,
      });
      assert.isTrue(archived.archived);
      assert.deepEqual(yield* reader[WS_METHODS.linxSkillsSearch]({}), []);
      const history = yield* reader[WS_METHODS.linxSkillsGetByRef](wire.importedRef);
      const unavailable = yield* Effect.flip(
        client[WS_METHODS.linxExpertsPublishSkills]({
          ...request,
          expertId: expert.expertId,
          expectedRevision: expert.currentRevision,
        }),
      );
      if (!("code" in unavailable)) throw new Error("Expected domain error");
      assert.deepEqual(encodeExpertSkillFailure(unavailable).resolution, {
        reason: "archived",
        path: draft.skillRoots,
      });
      assert.deepEqual(yield* client[WS_METHODS.linxExpertsPublishV2](publishV2), v2);
      assert.equal(history?.archived, true);
      assert.deepEqual(history?.ref, wire.importedRef);
    }).pipe(
      Effect.provideService(LinxRpc.ExpertRpcActor, {
        environmentId: "rpc-test-environment",
        actor: "rpc-test-session",
        canManageExperts: true,
        canReadProjectFiles: true,
      }),
      Effect.provide(
        Layer.merge(
          LinxRpc.layer.pipe(Layer.provide(services)),
          RpcAuthorization.layer([
            AuthProvidersManageScope,
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ]),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "keeps Suite context and run history observable and guards mutations with execution enabled (%s)",
  (enabled) =>
    Effect.gen(function* () {
      const payload = { suiteContextId: "suite-context-fixture" };
      const status = {
        ...payload,
        status: "draining",
        pendingRuns: 1,
        pendingDelegations: 2,
      } as const;
      const actor = {
        environmentId: "rpc-test-environment",
        actor: "rpc-test-session",
        canManageExperts: false,
        canReadProjectFiles: false,
      };
      const run = {
        threadId: ThreadId.make("fixture-thread"),
        runId: RunId.make("fixture-run"),
      };
      const audit = {
        ...run,
        runStatus: "completed",
        conclusion: "partial",
        snapshotId: "fixture-snapshot",
        assemblyHash: null,
        suiteContextId: payload.suiteContextId,
        suiteSnapshotId: null,
        memberKey: null,
        sandbox: "read-only",
        providerVersion: null,
        modelSelection: null,
        continuationOfRunId: null,
        turns: [],
        items: [],
        references: [],
        gaps: ["provider_invocation_inputs"],
      } satisfies LinxRunAudit;
      const replay = { status: "not_available", audit } as const;
      const projectId = ProjectId.make("fixture-project");
      const open = {
        suiteId: "suite-fixture",
        revision: 1,
        projectId,
        scope: { kind: "project" },
        clientRequestId: "fixture-open-request",
      } as const;
      const opened = {
        ...payload,
        suiteSnapshotId: "suite-snapshot-fixture",
        contextRevision: 1,
        references: [],
      };
      const member = { ...payload, memberKey: "reviews" };
      const openedMember = {
        threadId: run.threadId,
        memberKey: member.memberKey,
        generation: 1,
        reused: false,
      };
      const seat = {
        memberKey: member.memberKey,
        title: "Review",
        roleType: "specialist",
      } as const;
      const catalog = {
        enabled: true,
        suites: [
          {
            suiteId: open.suiteId,
            revision: open.revision,
            name: "Fixture",
            workflows: [],
            seats: [seat],
          },
        ],
        contexts: [
          {
            ...payload,
            suiteId: open.suiteId,
            name: "Fixture",
            canClose: true,
            status: "open",
            seats: [seat],
            threads: [
              {
                threadId: run.threadId,
                title: "Review",
                memberKey: member.memberKey,
                active: true,
                entryKind: "direct-member-root",
              },
            ],
          },
        ],
      } satisfies LinxSuiteWorkspaceCatalog;
      const studioSuites = [
        { suiteId: open.suiteId, name: "Fixture", currentRevision: 1, archived: false },
        { suiteId: "archived-suite", name: "Archived", currentRevision: 2, archived: true },
      ] satisfies ReadonlyArray<LinxSuiteV2Summary>;
      let catalogReads = 0;
      let openings = 0;
      let memberOpenings = 0;
      let closes = 0;
      let replayAttempts = 0;
      const services = Layer.mergeAll(
        Layer.mock(ExpertDefinitionService)({}),
        Layer.mock(ExpertSnapshotService)({}),
        Layer.mock(ThreadBindingRepository)({}),
        Layer.mock(LinxResourceStore.LinxResourceStore)({}),
        Layer.mock(SkillPackageService.SkillPackageService)({}),
        Layer.mock(SuiteService)({}),
        Layer.mock(SuiteV2Service)({ list: () => Effect.succeed(studioSuites) }),
        Layer.mock(SuiteLaunchService)({}),
        Layer.mock(McpConnectionService)({}),
        Layer.mock(LinxLaunchService)({}),
        Layer.mock(WorkspaceAssetImport)({}),
        Layer.mock(LinxRunAuditService)({
          audit: (input, authority) =>
            Effect.sync(() => {
              assert.deepEqual(input, run);
              assert.deepEqual(authority, actor);
              return audit;
            }),
          replay: (input, authority) =>
            Effect.sync(() => {
              assert.deepEqual(input, run);
              assert.deepEqual(authority, actor);
              replayAttempts++;
              return replay;
            }),
        }),
        Layer.mock(SuiteMemberService)({
          open: (input, authority) =>
            Effect.sync(() => {
              assert.deepEqual(input, member);
              assert.deepEqual(authority, actor);
              memberOpenings++;
              return openedMember;
            }),
        }),
        Layer.mock(SuiteContextService)({
          workspaceCatalog: (id, authority) =>
            Effect.sync(() => {
              assert.equal(id, projectId);
              assert.deepEqual(authority, actor);
              catalogReads++;
              return catalog;
            }),
          open: (input, authority) =>
            Effect.sync(() => {
              assert.deepEqual(input, open);
              assert.deepEqual(authority, actor);
              openings++;
              return opened;
            }),
          getState: (contextId, authority) =>
            Effect.sync(() => {
              assert.equal(contextId, payload.suiteContextId);
              assert.deepEqual(authority, actor);
              return status;
            }),
          close: (contextId, authority) =>
            Effect.sync(() => {
              assert.equal(contextId, payload.suiteContextId);
              assert.deepEqual(authority, actor);
              closes++;
              return status;
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const reader = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
          Effect.provide(RpcAuthorization.layer([AuthOrchestrationReadScope])),
        );
        assert.deepEqual(yield* reader[WS_METHODS.linxSuitesGetContextState](payload), status);
        const denied = yield* Effect.flip(reader[WS_METHODS.linxSuitesCloseContext](payload));
        assert.propertyVal(denied, "_tag", "EnvironmentAuthorizationError");
        assert.equal(closes, 0);
        assert.deepEqual(yield* reader[WS_METHODS.linxThreadsAuditRun](run), audit);
        const replayDenied = yield* Effect.flip(reader[WS_METHODS.linxThreadsReplayRun](run));
        assert.propertyVal(replayDenied, "_tag", "EnvironmentAuthorizationError");
        assert.equal(replayAttempts, 0);
        assert.deepEqual(
          yield* reader[WS_METHODS.linxSuitesWorkspaceCatalog]({ projectId }),
          enabled ? catalog : { enabled: false, suites: [], contexts: [] },
        );
        assert.equal(catalogReads, enabled ? 1 : 0);
        const studioDenied = yield* Effect.flip(reader[WS_METHODS.linxSuitesListV2]({}));
        assert.propertyVal(studioDenied, "_tag", "EnvironmentAuthorizationError");
        assert.deepEqual(
          yield* reader[WS_METHODS.linxSuitesListV2]({ summaryOnly: true }),
          studioSuites,
        );
        assert.propertyVal(
          yield* Effect.flip(
            reader[WS_METHODS.linxSuitesGetRevisionV2]({ suiteId: open.suiteId, revision: 1 }),
          ),
          "_tag",
          "EnvironmentAuthorizationError",
        );
        const studio = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
          Effect.provide(RpcAuthorization.layer([AuthProvidersManageScope])),
        );
        assert.deepEqual(yield* studio[WS_METHODS.linxSuitesListV2]({}), studioSuites);
        yield* Effect.flip(
          reader[WS_METHODS.linxSuitesListV2]({ summaryOnly: true, affectedExpertId: "private" }),
        );
        const openDenied = yield* Effect.flip(reader[WS_METHODS.linxSuitesOpenContext](open));
        assert.propertyVal(openDenied, "_tag", "EnvironmentAuthorizationError");
        const openMemberDenied = yield* Effect.flip(
          reader[WS_METHODS.linxSuitesOpenMember](member),
        );
        assert.propertyVal(openMemberDenied, "_tag", "EnvironmentAuthorizationError");
        assert.equal(openings, 0);
        assert.equal(memberOpenings, 0);

        const operator = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
          Effect.provide(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        );
        if (enabled) {
          assert.deepEqual(yield* operator[WS_METHODS.linxSuitesCloseContext](payload), status);
          assert.deepEqual(yield* operator[WS_METHODS.linxThreadsReplayRun](run), replay);
          assert.deepEqual(yield* operator[WS_METHODS.linxSuitesOpenContext](open), opened);
          assert.deepEqual(yield* operator[WS_METHODS.linxSuitesOpenMember](member), openedMember);
        } else {
          assert.deepEqual(yield* operator[WS_METHODS.linxSuitesCloseContext](payload), status);
          const replayDisabled = yield* Effect.flip(operator[WS_METHODS.linxThreadsReplayRun](run));
          assert.propertyVal(replayDisabled, "code", "unsupported");
          const openDisabled = yield* Effect.flip(operator[WS_METHODS.linxSuitesOpenContext](open));
          assert.propertyVal(openDisabled, "code", "unsupported");
          const openMemberDisabled = yield* Effect.flip(
            operator[WS_METHODS.linxSuitesOpenMember](member),
          );
          assert.propertyVal(openMemberDisabled, "code", "unsupported");
        }
        assert.equal(openings, enabled ? 1 : 0);
        assert.equal(memberOpenings, enabled ? 1 : 0);
        assert.equal(closes, 1);
        assert.equal(replayAttempts, enabled ? 1 : 0);
      }).pipe(
        Effect.provideService(LinxRpc.ExpertRpcActor, actor),
        Effect.provide(
          LinxRpc.layer.pipe(
            Layer.provide(
              Layer.merge(
                services,
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { LINX_ENABLE_SUITE_EXECUTION: String(enabled) },
                  }),
                ),
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }),
);

it.effect(
  "serves the versioned Suite session project and Scratch paths without the legacy switch",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("suite-session-project");
      const actor = {
        environmentId: "rpc-test-environment",
        actor: "rpc-test-session",
        canManageExperts: false,
        canReadProjectFiles: false,
      };
      const contextId = "suite-session-context";
      const opened = {
        suiteContextId: contextId,
        suiteSnapshotId: "suite-session-snapshot",
        contextRevision: 1,
        references: [],
      } as const;
      const catalog = {
        enabled: true,
        suites: [],
        contexts: [],
      } satisfies LinxSuiteWorkspaceCatalog;
      let catalogCalls = 0;
      let contextCalls = 0;
      let memberCalls = 0;
      const services = Layer.mergeAll(
        Layer.mock(ExpertDefinitionService)({}),
        Layer.mock(ExpertSnapshotService)({}),
        Layer.mock(ThreadBindingRepository)({}),
        Layer.mock(LinxResourceStore.LinxResourceStore)({}),
        Layer.mock(SkillPackageService.SkillPackageService)({}),
        Layer.mock(SuiteService)({}),
        Layer.mock(SuiteLaunchService)({}),
        Layer.mock(McpConnectionService)({}),
        Layer.mock(LinxLaunchService)({}),
        Layer.mock(WorkspaceAssetImport)({}),
        SuiteSessionAdmission.layerOf({
          projectLaunch: true,
          scratchLaunch: true,
          replay: false,
          source: "test",
        }),
        Layer.mock(SuiteContextService)({
          workspaceCatalog: (id, authority, scope) =>
            Effect.sync(() => {
              assert.equal(id, projectId);
              assert.deepEqual(authority, actor);
              assert.isTrue(scope?.kind === "project" || scope?.kind === "scratch");
              catalogCalls++;
              return catalog;
            }),
          open: (input, authority) =>
            Effect.sync(() => {
              assert.equal(input.sessionProtocol, 1);
              assert.isTrue(input.scope.kind === "project" || input.scope.kind === "scratch");
              assert.deepEqual(authority, actor);
              contextCalls++;
              return opened;
            }),
          read: () =>
            Effect.succeed({
              scope: { kind: "project" },
            } as never),
        }),
        Layer.mock(SuiteMemberService)({
          open: (input, authority) =>
            Effect.sync(() => {
              assert.equal(input.sessionProtocol, 1);
              assert.deepEqual(authority, actor);
              memberCalls++;
              return {
                threadId: ThreadId.make("suite-session-thread"),
                memberKey: input.memberKey,
                generation: 1,
                reused: false,
              };
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const operator = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
          Effect.provide(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        );
        assert.deepEqual(
          yield* operator[WS_METHODS.linxSuitesWorkspaceCatalog]({
            projectId,
            sessionProtocol: 1,
            scope: { kind: "project" },
          }),
          catalog,
        );
        assert.deepEqual(
          yield* operator[WS_METHODS.linxSuitesOpenContext]({
            suiteId: "suite-session-team",
            revision: 1,
            projectId,
            scope: { kind: "project" },
            sessionProtocol: 1,
            clientRequestId: "suite-session-open",
          }),
          opened,
        );
        assert.deepEqual(
          yield* operator[WS_METHODS.linxSuitesOpenMember]({
            suiteContextId: contextId,
            memberKey: "lead",
            sessionProtocol: 1,
            clientRequestId: "suite-session-member",
          }),
          {
            threadId: ThreadId.make("suite-session-thread"),
            memberKey: "lead",
            generation: 1,
            reused: false,
          },
        );
        assert.deepEqual(
          yield* operator[WS_METHODS.linxSuitesWorkspaceCatalog]({
            projectId,
            sessionProtocol: 1,
            scope: { kind: "scratch" },
          }),
          catalog,
        );
        assert.deepEqual(
          yield* operator[WS_METHODS.linxSuitesOpenContext]({
            suiteId: "suite-session-team",
            revision: 1,
            projectId,
            scope: { kind: "scratch" },
            sessionProtocol: 1,
            clientRequestId: "suite-session-scratch",
          }),
          opened,
        );
        assert.equal(catalogCalls, 2);
        assert.equal(contextCalls, 2);
        assert.equal(memberCalls, 1);
      }).pipe(
        Effect.provideService(LinxRpc.ExpertRpcActor, actor),
        Effect.provide(
          LinxRpc.layer.pipe(
            Layer.provide(
              Layer.merge(
                services,
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { LINX_ENABLE_SUITE_EXECUTION: "false" } }),
                ),
              ),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
    }),
);

it.effect("fails closed for versioned Suite launches without an admission record", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("suite-unadmitted-project");
    const actor = {
      environmentId: "rpc-test-environment",
      actor: "rpc-test-session",
      canManageExperts: false,
      canReadProjectFiles: false,
    };
    const catalog = {
      enabled: true,
      suites: [],
      contexts: [],
    } satisfies LinxSuiteWorkspaceCatalog;
    let catalogCalls = 0;
    let contextCalls = 0;
    let memberCalls = 0;
    const services = Layer.mergeAll(
      Layer.mock(ExpertDefinitionService)({}),
      Layer.mock(ExpertSnapshotService)({}),
      Layer.mock(ThreadBindingRepository)({}),
      Layer.mock(LinxResourceStore.LinxResourceStore)({}),
      Layer.mock(SkillPackageService.SkillPackageService)({}),
      Layer.mock(SuiteService)({}),
      Layer.mock(SuiteLaunchService)({}),
      Layer.mock(McpConnectionService)({}),
      Layer.mock(LinxLaunchService)({}),
      Layer.mock(WorkspaceAssetImport)({}),
      Layer.mock(SuiteContextService)({
        workspaceCatalog: () =>
          Effect.sync(() => {
            catalogCalls++;
            return catalog;
          }),
        open: () =>
          Effect.sync(() => {
            contextCalls++;
            return {
              suiteContextId: "unadmitted-context",
              suiteSnapshotId: "unadmitted-snapshot",
              contextRevision: 1,
              references: [],
            };
          }),
      }),
      Layer.mock(SuiteMemberService)({
        open: () =>
          Effect.sync(() => {
            memberCalls++;
            return {
              threadId: ThreadId.make("unadmitted-thread"),
              memberKey: "lead",
              generation: 1,
              reused: false,
            };
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const operator = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
        Effect.provide(
          RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
        ),
      );
      assert.deepEqual(
        yield* operator[WS_METHODS.linxSuitesWorkspaceCatalog]({
          projectId,
          sessionProtocol: 1,
          scope: { kind: "project" },
        }),
        { enabled: false, suites: [], contexts: [] },
      );
      for (const result of [
        yield* Effect.flip(
          operator[WS_METHODS.linxSuitesOpenContext]({
            suiteId: "unadmitted-team",
            revision: 1,
            projectId,
            scope: { kind: "project" },
            sessionProtocol: 1,
            clientRequestId: "unadmitted-open",
          }),
        ),
        yield* Effect.flip(
          operator[WS_METHODS.linxSuitesOpenContext]({
            suiteId: "unadmitted-team",
            revision: 1,
            projectId,
            scope: { kind: "scratch" },
            sessionProtocol: 1,
            clientRequestId: "unadmitted-scratch-open",
          }),
        ),
        yield* Effect.flip(
          operator[WS_METHODS.linxSuitesOpenMember]({
            suiteContextId: "unadmitted-context",
            memberKey: "lead",
            sessionProtocol: 1,
            clientRequestId: "unadmitted-member",
          }),
        ),
      ]) {
        assert.propertyVal(result, "code", "unsupported");
      }
      assert.equal(catalogCalls, 1);
      assert.equal(contextCalls, 0);
      assert.equal(memberCalls, 0);
    }).pipe(
      Effect.provideService(LinxRpc.ExpertRpcActor, actor),
      Effect.provide(
        LinxRpc.layer.pipe(
          Layer.provide(
            Layer.merge(
              services,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { LINX_ENABLE_SUITE_EXECUTION: "false" } }),
              ),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect.each([
  ["linux", "Linux Secret Service"],
  ["win32", "Windows Credential Manager"],
  ["darwin", "macOS Keychain"],
] as const)(
  "identifies the %s server credential store without disclosing backend details",
  ([platform, label]) =>
    Effect.gen(function* () {
      const unavailable = Effect.fail(
        new LinxSecretStoreError({ operation: "resolve", category: "private-backend-details" }),
      );
      const services = Layer.mergeAll(
        Layer.mock(ExpertDefinitionService)({}),
        Layer.mock(ExpertSnapshotService)({}),
        Layer.mock(ThreadBindingRepository)({}),
        Layer.mock(LinxResourceStore.LinxResourceStore)({}),
        Layer.mock(SkillPackageService.SkillPackageService)({}),
        Layer.mock(SuiteService)({}),
        Layer.mock(SuiteLaunchService)({}),
        Layer.mock(McpConnectionService)({ test: () => unavailable, save: () => unavailable }),
        Layer.mock(LinxLaunchService)({}),
        Layer.mock(WorkspaceAssetImport)({}),
      );
      yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(LinxWsRpcGroup);
        const input = {
          endpoint: "https://example.org/mcp",
          authMode: "keep",
          connectionId: "test",
        } as const;
        for (const error of [
          yield* Effect.flip(client[WS_METHODS.linxConnectionsTest](input)),
          yield* Effect.flip(client[WS_METHODS.linxConnectionsSave]({ ...input, name: "test" })),
        ]) {
          assert.propertyVal(error, "code", "unsupported");
          assert.include(error.message, label);
          assert.notInclude(error.message, "private-backend-details");
        }
      }).pipe(
        Effect.provide(
          Layer.merge(
            LinxRpc.layer.pipe(Layer.provide(services)),
            RpcAuthorization.layer([AuthProvidersManageScope]),
          ),
        ),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provide(NodeServices.layer),
      );
    }),
);

it.effect(
  "enforces owner + write permission on linxSuitesMergeContextToMain and delegates to SuiteWorktreeManager",
  () =>
    Effect.gen(function* () {
      const mergeCalls: Array<{
        readonly suiteContextId: string;
        readonly projectRoot: string;
        readonly strategy?: "squash" | "merge";
      }> = [];
      const services = Layer.mergeAll(
        Layer.mock(ExpertDefinitionService)({}),
        Layer.mock(ExpertSnapshotService)({}),
        Layer.mock(ThreadBindingRepository)({}),
        Layer.mock(LinxResourceStore.LinxResourceStore)({}),
        Layer.mock(SkillPackageService.SkillPackageService)({}),
        Layer.mock(SuiteService)({}),
        Layer.mock(SuiteLaunchService)({}),
        Layer.mock(McpConnectionService)({}),
        Layer.mock(LinxLaunchService)({}),
        Layer.mock(WorkspaceAssetImport)({}),
        Layer.mock(SuiteContextService)({
          authorizeOpenMember: () =>
            Effect.succeed({
              suiteContextId: "ctx-merge-rpc",
              environmentId: EnvironmentId.make("rpc-test-environment"),
              ownerActor: "owner-actor",
              projectId: ProjectId.make("proj-1"),
              suiteSnapshotId: "snap-1",
              scope: { kind: "project" as const },
              scopeRoot: "/workspace/repo",
              workspaceRoot: "/workspace/repo",
              modelSelection: null,
              contextRevision: 1,
              snapshot: {} as never,
            }),
        }),
        Layer.mock(SuiteWorktreeManager)({
          mergeContextToMain: (input) =>
            Effect.sync(() => {
              mergeCalls.push(input);
              return {
                status: "merged" as const,
                targetBranch: "main",
                sourceBranch: "linx/suite-ctx-1",
                commitSha: "a".repeat(40),
                conflictingFiles: [],
                summary: "Merged cleanly.",
              };
            }),
        }),
      );
      const client = yield* RpcTest.makeClient(LinxWsRpcGroup).pipe(
        Effect.provide(
          Layer.merge(
            LinxRpc.layer.pipe(Layer.provide(services)),
            RpcAuthorization.layer([AuthOrchestrationOperateScope]),
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      );

      // Non-owner or missing write access is forbidden.
      const nonOwnerErr = yield* Effect.flip(
        client[WS_METHODS.linxSuitesMergeContextToMain]({
          suiteContextId: "ctx-merge-rpc",
          strategy: "squash",
        }).pipe(
          Effect.provideService(LinxRpc.ExpertRpcActor, {
            environmentId: "rpc-test-environment",
            actor: "other-actor",
            canManageExperts: false,
            canReadProjectFiles: true,
            canWriteProjectFiles: true,
          }),
        ),
      );
      assert.propertyVal(nonOwnerErr, "code", "forbidden");

      const readOnlyOwnerErr = yield* Effect.flip(
        client[WS_METHODS.linxSuitesMergeContextToMain]({
          suiteContextId: "ctx-merge-rpc",
        }).pipe(
          Effect.provideService(LinxRpc.ExpertRpcActor, {
            environmentId: "rpc-test-environment",
            actor: "owner-actor",
            canManageExperts: false,
            canReadProjectFiles: true,
            canWriteProjectFiles: false,
          }),
        ),
      );
      assert.propertyVal(readOnlyOwnerErr, "code", "forbidden");
      assert.equal(mergeCalls.length, 0);

      // Authenticated owner with write permission succeeds.
      const res = yield* client[WS_METHODS.linxSuitesMergeContextToMain]({
        suiteContextId: "ctx-merge-rpc",
        strategy: "squash",
      }).pipe(
        Effect.provideService(LinxRpc.ExpertRpcActor, {
          environmentId: "rpc-test-environment",
          actor: "owner-actor",
          canManageExperts: false,
          canReadProjectFiles: true,
          canWriteProjectFiles: true,
        }),
      );
      assert.equal(res.status, "merged");
      assert.deepEqual(mergeCalls, [
        { suiteContextId: "ctx-merge-rpc", projectRoot: "/workspace/repo", strategy: "squash" },
      ]);
    }),
);
