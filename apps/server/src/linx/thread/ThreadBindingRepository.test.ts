import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { LinxSqlClient, layer as linxSqliteLayer } from "../persistence/LinxSqlite.ts";
import { runLinxMigrations } from "../persistence/Migrations.ts";
import { layer as bindingLayer, ThreadBindingRepository } from "./ThreadBindingRepository.ts";

const input = {
  idempotencyKey: "linx:launch:abc",
  kind: "launch",
  requestHash: "hash-1",
  commandId: "linx:launch:abc",
  threadId: "linx:launch:abc",
  projectId: "project-1",
  snapshotId: "snap_1",
} as const;

const withRepository = <A, E>(
  run: () => Effect.Effect<A, E, ThreadBindingRepository | LinxSqlClient>,
) =>
  Effect.gen(function* () {
    yield* runLinxMigrations;
    const sql = yield* LinxSqlClient;
    yield* sql`
      INSERT INTO expert_snapshots
        (snapshot_id, expert_id, revision, content_json, content_hash, created_at)
      VALUES ('snap_1', 'expert-1', 1, '{}', ${"a".repeat(64)}, '2026-01-01T00:00:00.000Z')
    `;
    return yield* run();
  }).pipe(
    Effect.provide(
      bindingLayer.pipe(
        Layer.provideMerge(linxSqliteLayer(":memory:")),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );

it.effect("commits the binding and the outbox together and resumes by key", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const repository = yield* ThreadBindingRepository;
      const first = yield* repository.bindAndEnqueue(input);
      assert.isFalse(first.resumed);
      assert.equal(first.binding.threadId, input.threadId);
      assert.equal(first.outbox.state, "pending");
      const second = yield* repository.bindAndEnqueue(input);
      assert.isTrue(second.resumed);
      assert.equal(second.binding.threadId, input.threadId);
    }),
  ),
);

it.effect("rejects the same key with a different request hash", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const repository = yield* ThreadBindingRepository;
      yield* repository.bindAndEnqueue(input);
      const error = yield* Effect.flip(
        repository.bindAndEnqueue({ ...input, requestHash: "hash-2" }),
      );
      assert.equal(error._tag, "LinxIdempotencyConflictError");
    }),
  ),
);

it.effect("keeps legacy bindings locked and records the first explicit unlock", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const repository = yield* ThreadBindingRepository;
      const legacy = yield* repository.bindAndEnqueue(input);
      assert.equal(legacy.binding.commandPolicyVersion, 1);
      assert.isNull(legacy.binding.nativeExecutionUnlockedAt);

      yield* repository.unlockNativeExecution(input.threadId, "2026-12-14T01:00:00.000Z");
      yield* repository.unlockNativeExecution(input.threadId, "2026-12-14T02:00:00.000Z");
      const unlocked = yield* repository.getBinding(input.threadId);
      assert.equal(unlocked?.nativeExecutionUnlockedAt, "2026-12-14T01:00:00.000Z");

      const current = yield* repository.bindAndEnqueue({
        ...input,
        idempotencyKey: "linx:launch:current",
        commandId: "linx:launch:current",
        threadId: "linx:launch:current",
        commandPolicyVersion: 2,
      });
      assert.equal(current.binding.commandPolicyVersion, 2);
      assert.isNull(current.binding.nativeExecutionUnlockedAt);
    }),
  ),
);

it.effect("rolls back the binding when the command id is already used", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const repository = yield* ThreadBindingRepository;
      yield* repository.bindAndEnqueue(input);
      yield* Effect.flip(
        repository.bindAndEnqueue({
          ...input,
          idempotencyKey: "linx:launch:other",
          threadId: "linx:launch:other",
        }),
      );
      assert.isNull(yield* repository.getBinding("linx:launch:other"));
      assert.isNull(yield* repository.getOutbox("linx:launch:other"));
    }),
  ),
);

it.effect("a late failure cannot downgrade a sent launch", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const repository = yield* ThreadBindingRepository;
      yield* repository.bindAndEnqueue(input);
      yield* repository.markSent(input.idempotencyKey, "run-1");
      const sent = yield* repository.getOutbox(input.idempotencyKey);
      assert.equal(sent?.state, "sent");
      assert.equal((yield* repository.getBinding(input.threadId))?.runId, "run-1");
      yield* repository.markFailed(input.idempotencyKey, "invalid_request");
      assert.deepEqual(yield* repository.getOutbox(input.idempotencyKey), sent);
    }),
  ),
);

it.effect(
  "rejects incomplete Workflow identity and mismatched retries with an unchanged request hash",
  () =>
    withRepository(() =>
      Effect.gen(function* () {
        const repository = yield* ThreadBindingRepository;
        for (const patch of [
          { workflowId: "review" },
          { workflowSkillRefJson: "{}" },
          { workflowAssemblyHash: "a".repeat(64) },
        ]) {
          assert.equal(
            (yield* Effect.flip(repository.bindAndEnqueue({ ...input, ...patch })))._tag,
            "LinxIdempotencyConflictError",
          );
        }
        assert.isNull(yield* repository.getBinding(input.threadId));
        yield* repository.bindAndEnqueue(input);
        for (const patch of [
          { snapshotId: "other" },
          { memberKey: "other" },
          { threadId: "other" },
        ]) {
          assert.equal(
            (yield* Effect.flip(repository.bindAndEnqueue({ ...input, ...patch })))._tag,
            "LinxIdempotencyConflictError",
          );
        }
      }),
    ),
);

it.effect("binds only the selected frozen seat and exact Workflow revision", () =>
  withRepository(() =>
    Effect.gen(function* () {
      const sql = yield* LinxSqlClient;
      const repository = yield* ThreadBindingRepository;
      const ref = {
        packageId: "skill_" + "a".repeat(24),
        contentHash: "b".repeat(64),
        revision: 1,
      };
      const workflow = { ...ref, workflowId: "review", assemblyHash: "c".repeat(64) };
      const content = JSON.stringify({
        resolvedSeats: [{ memberKey: "lead", snapshotId: input.snapshotId }],
        resolvedWorkflows: [workflow],
      });
      yield* sql`INSERT INTO suite_snapshots (suite_snapshot_id,suite_id,revision,content_hash,content_json,created_at) VALUES ('s','suite',1,'hash',${content},CURRENT_TIMESTAMP)`;
      yield* sql`INSERT INTO suite_contexts (suite_context_id,environment_id,project_id,owner_actor,suite_snapshot_id,scope_json,created_at) VALUES ('ctx','env',${input.projectId},'actor','s','{}',CURRENT_TIMESTAMP)`;
      yield* sql`INSERT INTO skill_assembly_locks (assembly_hash,assembly_json) VALUES (${workflow.assemblyHash},'[2,[],[],[]]')`;
      const request = {
        ...input,
        suiteContextId: "ctx",
        suiteSnapshotId: "s",
        memberKey: "lead",
        workflowId: "review",
        workflowAssemblyHash: workflow.assemblyHash,
        workflowSkillRefJson: JSON.stringify(ref),
      };
      for (const patch of [
        { memberKey: "other" },
        { workflowSkillRefJson: JSON.stringify({ ...ref, revision: 2 }) },
        { workflowAssemblyHash: "d".repeat(64) },
      ]) {
        assert.equal(
          (yield* Effect.flip(repository.bindAndEnqueue({ ...request, ...patch })))._tag,
          "LinxIdempotencyConflictError",
        );
      }
      assert.isFalse((yield* repository.bindAndEnqueue(request)).resumed);
      assert.isTrue((yield* repository.bindAndEnqueue(request)).resumed);
    }),
  ),
);
