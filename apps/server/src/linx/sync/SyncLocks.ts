import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { SyncError, timestamp, encodeKey } from "./SyncValues.ts";
// @effect-diagnostics nodeBuiltinImport:off - Native filesystem and digest operations for Studio sync.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";

const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const serializeReceipt = (result: unknown) =>
  JSON.stringify(result, (field, value) =>
    /^(secretRef|secret_ref|patSecretRef|bearerToken|rawText|envSlots|headerSlots|nativeConfig)$/i.test(
      field,
    )
      ? undefined
      : value,
  ) ?? "null";
const locks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
function locked<A, E, R>(key: string, operation: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const entry = locks.get(key) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0 };
      entry.users++;
      locks.set(key, entry);
      return entry;
    }),
    (entry) => entry.semaphore.withPermits(1)(operation),
    (entry) =>
      Effect.sync(() => {
        if (--entry.users === 0) locks.delete(key);
      }),
  );
}

// Sort and deduplicate within each tier. Release in reverse order, including on interruption.
export function withSyncLocks<A, E, R>(
  entityKeys: readonly string[],
  targetPaths: readonly string[],
  backupKeys: readonly string[],
  operation: Effect.Effect<A, E, R>,
) {
  const tiers = [entityKeys, targetPaths.map((p) => NodePath.resolve(p)), backupKeys];
  const keys = tiers.flatMap((tier, i) => [...new Set(tier)].sort().map((key) => i + ":" + key));
  return keys.reduceRight((effect, key) => locked(key, effect), operation);
}

type Input = Readonly<Record<string, unknown>>;
type Actor = { readonly environmentId: string; readonly actor: string };
// Resync expands its omitted targets from live state. Give each resulting cell its own receipt.
export const repairRequest = Context.Reference<
  { method: string; input: Input; actor: Actor } | undefined
>("linx/sync/repairRequest", { defaultValue: () => undefined });
function committed(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  const item = value as Input;
  if (
    item.error ||
    item.ok === false ||
    [
      "path_confirmation_required",
      "conflict",
      "SyncContentConflict",
      "incompatible",
      "failed",
      "error",
      "skipped",
    ].includes(String(item.status))
  )
    return false;
  return !Array.isArray(item.results) || (item.results.length > 0 && item.results.every(committed));
}
function requestHash(method: string, input: Input) {
  const json = JSON.stringify([method, input], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return NodeCrypto.createHash("sha256").update(json).digest("hex");
}

export const withReceipt = Effect.fn("StudioSync.withReceipt")(function* <A, E, R>(
  method: string,
  input: Input,
  actor: Actor,
  itemKey: string,
  operation: Effect.Effect<A, E, R>,
) {
  const request = input.clientRequestId;
  if (
    typeof request !== "string" ||
    !request.trim() ||
    !itemKey ||
    !actor.actor ||
    !actor.environmentId ||
    (input.environmentId !== undefined && input.environmentId !== actor.environmentId)
  )
    return yield* new SyncError({ message: "Invalid receipt identity" });
  if (
    input.dryRunPreview ||
    method.endsWith(".test") ||
    method.endsWith(".previewWriteback") ||
    (method.endsWith("archiveActive") && input.confirm !== true)
  )
    return yield* operation;
  if (method.endsWith(".resync") && itemKey === "__single__")
    return yield* Effect.provideService(operation, repairRequest, { method, input, actor });
  const sql = yield* LinxSqlClient;
  const hash = requestHash(method, input);
  const key = encodeKey([actor.environmentId, actor.actor, request, itemKey]);
  return yield* locked(
    "receipt:" + key,
    Effect.gen(function* () {
      const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 7 }));
      yield* sql`DELETE FROM studio_sync_receipts WHERE created_at < ${cutoff}`;
      const [previous] = yield* sql<{
        request_hash: string;
        response_json: string;
      }>`SELECT request_hash,response_json FROM studio_sync_receipts WHERE environment_id=${actor.environmentId} AND actor=${actor.actor} AND client_request_id=${request} AND item_key=${itemKey}`;
      if (previous) {
        if (previous.request_hash !== hash)
          return yield* new SyncError({ message: "IdempotencyConflict" });
        return (yield* decodeReceipt(previous.response_json)) as A;
      }
      const result = yield* operation;
      if (committed(result)) {
        // Persist only the public DTO. Never serialize inputs, native configs or secret handles.
        const response = serializeReceipt(result);
        yield* sql`INSERT INTO studio_sync_receipts(environment_id,actor,client_request_id,item_key,operation_kind,request_hash,response_json,created_at) VALUES(${actor.environmentId},${actor.actor},${request},${itemKey},${method},${hash},${response},${yield* timestamp})`;
      }
      return result;
    }),
  );
});
