// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - endpoint checks resolve DNS and JSON holds our own tool catalog.
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlError from "effect/sql/SqlError";

import type {
  LinxMcpConnectionDetail,
  LinxMcpConnectionSummary,
  LinxMcpTool,
  LinxSaveMcpConnectionInput,
  LinxTestMcpConnectionInput,
} from "@t3tools/contracts";

import {
  LinxDependencyMissingError,
  LinxDefinitionMissingError,
  LinxMcpTransportError,
  LinxRevisionConflictError,
  LinxSecretStoreError,
  LinxStorageError,
} from "../persistence/Errors.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SecretStore } from "../secret/SecretStore.ts";
import { ExternalMcpClient, type ExternalMcpTool } from "./ExternalMcpClient.ts";

import {
  buildSettings,
  containsCredential,
  invalidConfig,
  materialize,
  references,
  type Draft,
  type Settings,
} from "./McpSlots.ts";
import type { ExternalMcpTransportOptions } from "./ExternalMcpClient.ts";

interface ConnectionRow {
  readonly logical_server_key: string | null;
  readonly connection_id: string;
  readonly name: string;
  readonly current_revision: number;
  readonly disabled_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RevisionRow extends Settings {
  discovery_status: "verified" | "pending" | "failed";
  discovery_error: string | null;
  readonly connection_id: string;
  readonly revision: number;
  readonly config_hash: string;
  readonly tools_json: string;
  readonly auth_kind: "none" | "bearer";
  readonly secret_ref: string | null;
  readonly created_at: string;
}

interface StoredMcpTool extends ExternalMcpTool {
  readonly readOnly?: true;
}

export interface ResolvedMcpConnection {
  readonly connectionId: string;
  readonly name: string;
  readonly revision: number;
  readonly endpoint: string;
  readonly authKind: "none" | "bearer";
  readonly secretRef: string | null;
  readonly disabled: boolean;
  readonly tools: ReadonlyArray<ExternalMcpTool>;
  readonly readOnlyTools: ReadonlyArray<string>;
}

export interface EffectiveMcpGrant extends ResolvedMcpConnection {
  readonly policyRevision: number;
  readonly revokedGeneration: number;
}

const sha256 = (value: string): string =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const canonicalJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input !== null && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
};

const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" ||
  hostname === "127.0.0.1" ||
  hostname === "::1" ||
  hostname === "[::1]";

const isPrivateV4 = (address: string): boolean => {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const a = parts[0]!;
  const b = parts[1]!;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
};

const isPrivateV6 = (address: string): boolean => {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9")) return true;
  if (normalized.startsWith("fea") || normalized.startsWith("feb")) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  return mapped !== null && isPrivateV4(mapped[1]!);
};

const isPrivateAddress = (address: string): boolean =>
  address.includes(":") ? isPrivateV6(address) : isPrivateV4(address);

const validateMcpEndpoint = Effect.fn("validateMcpEndpoint")(function* (
  raw: string,
  resolve = true,
) {
  const failure = (category: string) =>
    Effect.fail(new LinxMcpTransportError({ endpoint: "mcp", category }));
  const url = yield* Effect.try({
    try: () => new URL(raw),
    catch: () => new LinxMcpTransportError({ endpoint: "mcp", category: "invalid-url" }),
  });
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return yield* failure("unsupported-protocol");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return yield* failure("credentials-in-url");
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return yield* failure("query-not-supported");
  }
  if (url.pathname.length > 512) return yield* failure("path-too-long");
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    return yield* failure("http-requires-loopback");
  }
  if (resolve && !loopback) {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = yield* Effect.tryPromise({
      try: () => NodeDnsPromises.lookup(host, { all: true }),
      catch: () => new LinxMcpTransportError({ endpoint: "mcp", category: "dns" }),
    });
    if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
      return yield* failure("private-address");
    }
  }
  const path = url.pathname.length === 0 ? "/" : url.pathname.replace(/\/+$/, "") || "/";
  return `${url.protocol}//${url.host}${path}`;
});

const toTools = (row: RevisionRow): ReadonlyArray<StoredMcpTool> =>
  JSON.parse(row.tools_json) as ReadonlyArray<StoredMcpTool>;

const toContractTools = (tools: ReadonlyArray<ExternalMcpTool>): ReadonlyArray<LinxMcpTool> =>
  tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    schemaHash: tool.schemaHash,
  }));

const summarize = (row: ConnectionRow, revision: RevisionRow) => ({
  connectionId: row.connection_id,
  name: row.name,
  endpoint: revision.endpoint ?? "stdio",
  logicalServerKey: row.logical_server_key ?? row.name,
  transportKind: revision.transport_kind,
  discoveryStatus: revision.discovery_status,
  discoveryError: revision.discovery_error,
  authKind: revision.auth_kind,
  currentRevision: row.current_revision,
  disabled: row.disabled_at !== null,
  updatedAt: row.updated_at,
  toolCount: toTools(revision).length,
  readOnlyTools: toTools(revision)
    .filter((tool) => tool.readOnly === true)
    .map((tool) => tool.name),
});

const detailFrom = (row: ConnectionRow, revision: RevisionRow) => ({
  ...summarize(row, revision),
  tools: toContractTools(toTools(revision)),
});

const configHashFor = (
  endpoint: string,
  tools: ReadonlyArray<StoredMcpTool>,
  authKind: "none" | "bearer",
  token: string | undefined,
): string =>
  sha256(
    canonicalJson({
      endpoint,
      authKind,
      secretHash: token === undefined ? null : sha256(token),
      tools: tools.map((tool) => ({
        name: tool.name,
        schemaHash: tool.schemaHash,
        ...(tool.readOnly === true ? { readOnly: true } : {}),
      })),
    }),
  );

export class McpConnectionService extends Context.Service<
  McpConnectionService,
  {
    readonly command: (
      action: string,
      input: any,
    ) => Effect.Effect<
      any,
      | LinxMcpTransportError
      | LinxSecretStoreError
      | LinxRevisionConflictError
      | LinxDefinitionMissingError
      | LinxStorageError
      | SqlError.SqlError
    >;
    readonly nativeConfig: (
      id: string,
    ) => Effect.Effect<
      Record<string, unknown>,
      LinxMcpTransportError | LinxSecretStoreError | LinxRevisionConflictError | SqlError.SqlError
    >;
    readonly runtimeConfig: (
      id: string,
      revision: number,
    ) => Effect.Effect<
      { options: ExternalMcpTransportOptions; protectedValues: string[] },
      LinxMcpTransportError | LinxSecretStoreError | LinxRevisionConflictError | SqlError.SqlError
    >;
    readonly test: (
      input: LinxTestMcpConnectionInput,
    ) => Effect.Effect<
      { readonly endpoint: string; readonly tools: ReadonlyArray<LinxMcpTool> },
      LinxMcpTransportError | LinxDependencyMissingError | LinxSecretStoreError | SqlError.SqlError
    >;
    readonly save: (
      input: LinxSaveMcpConnectionInput,
    ) => Effect.Effect<
      LinxMcpConnectionDetail,
      | LinxDefinitionMissingError
      | LinxDependencyMissingError
      | LinxRevisionConflictError
      | LinxMcpTransportError
      | LinxSecretStoreError
      | LinxStorageError
      | SqlError.SqlError
    >;
    readonly list: () => Effect.Effect<
      ReadonlyArray<LinxMcpConnectionSummary>,
      LinxStorageError | SqlError.SqlError
    >;
    readonly get: (
      connectionId: string,
    ) => Effect.Effect<LinxMcpConnectionDetail | null, LinxStorageError | SqlError.SqlError>;
    readonly disable: (
      connectionId: string,
      expectedRevision: number,
    ) => Effect.Effect<
      LinxMcpConnectionSummary,
      LinxDefinitionMissingError | LinxRevisionConflictError | LinxStorageError | SqlError.SqlError
    >;
    readonly resolveCurrentGrant: (
      connectionId: string,
      revision: number,
    ) => Effect.Effect<ResolvedMcpConnection | null, LinxStorageError | SqlError.SqlError>;
    readonly resolveEffectiveGrant: (
      connectionId: string,
      revision: number,
    ) => Effect.Effect<EffectiveMcpGrant | null, LinxStorageError | SqlError.SqlError>;
    readonly resolveRevision: (
      connectionId: string,
      revision: number,
    ) => Effect.Effect<ResolvedMcpConnection | null, LinxStorageError | SqlError.SqlError>;
  }
>()("t3/linx/mcp/McpConnectionService") {}

export const layer = Layer.effect(
  McpConnectionService,
  Effect.gen(function* () {
    const sql = yield* LinxSqlClient;
    const client = yield* ExternalMcpClient;
    const secrets = yield* SecretStore;

    const selectConnection = (connectionId: string) =>
      sql<ConnectionRow>`
        SELECT *
        FROM mcp_connections WHERE connection_id = ${connectionId}
      `;

    const selectRevision = (connectionId: string, revision: number) =>
      sql<RevisionRow>`
        SELECT *
        FROM mcp_connection_revisions
        WHERE connection_id = ${connectionId} AND revision = ${revision}
      `;

    const retire = Effect.fn("McpConnectionService.retire")(function* (row: RevisionRow) {
      yield* client.forget(row.endpoint ?? "stdio:" + row.connection_id);
      const refs = references(row);
      if (!refs.length) return;
      const active =
        yield* sql<Settings>`SELECT r.* FROM mcp_connection_revisions r JOIN mcp_connections c ON c.connection_id=r.connection_id AND c.current_revision=r.revision WHERE c.disabled_at IS NULL`;
      const sources = yield* sql<{
        pat_secret_ref: string;
      }>`SELECT pat_secret_ref FROM remote_skill_sources WHERE pat_secret_ref IS NOT NULL`;
      const keep = new Set([
        ...active.flatMap(references),
        ...sources.map((s) => s.pat_secret_ref),
      ]);
      for (const ref of new Set(refs))
        if (!keep.has(ref)) yield* secrets.remove(ref).pipe(Effect.ignore);
    });
    const authFor = Effect.fn("McpConnectionService.authFor")(function* (
      input: LinxSaveMcpConnectionInput,
      current: RevisionRow | undefined,
    ) {
      const mode = input.authMode;
      if (mode === "none") {
        return {
          authKind: "none" as const,
          secretRef: null,
          token: undefined,
          createdRef: null,
        };
      }
      if (mode === "keep") {
        if (current !== undefined && current.auth_kind === "none") {
          return {
            authKind: "none" as const,
            secretRef: null,
            token: undefined,
            createdRef: null,
          };
        }
        if (
          current === undefined ||
          current.auth_kind !== "bearer" ||
          current.secret_ref === null
        ) {
          return yield* new LinxDependencyMissingError({
            entity: "mcp connection",
            id: input.connectionId ?? "new",
            category: "no-token-to-keep",
          });
        }
        const token = yield* secrets.resolve(current.secret_ref);
        if (token === null) {
          return yield* new LinxDependencyMissingError({
            entity: "mcp secret",
            id: "credential",
            category: "missing",
          });
        }
        return {
          authKind: "bearer" as const,
          secretRef: current.secret_ref,
          token,
          createdRef: null,
        };
      }
      if (input.bearerToken === undefined) {
        return yield* new LinxDependencyMissingError({
          entity: "mcp connection",
          id: input.connectionId ?? "new",
          category: "bearer-token-required",
        });
      }
      if (current?.auth_kind === "bearer" && current.secret_ref !== null) {
        const existing = yield* secrets
          .resolve(current.secret_ref)
          .pipe(Effect.orElseSucceed(() => null));
        if (existing === input.bearerToken) {
          return {
            authKind: "bearer" as const,
            secretRef: current.secret_ref,
            token: existing,
            createdRef: null,
          };
        }
      }
      const reference = yield* secrets.put(input.bearerToken);
      return {
        authKind: "bearer" as const,
        secretRef: reference,
        token: input.bearerToken,
        createdRef: reference,
      };
    });

    const test = Effect.fn("McpConnectionService.test")(function* (
      input: LinxTestMcpConnectionInput,
    ) {
      const endpoint = yield* validateMcpEndpoint(input.endpoint);
      const authMode = input.authMode ?? "none";
      if (authMode === "bearer" && input.bearerToken === undefined) {
        return yield* new LinxDependencyMissingError({
          entity: "mcp connection",
          id: "test",
          category: "bearer-token-required",
        });
      }
      let token = input.bearerToken;
      if (authMode === "keep") {
        const unavailable = () =>
          new LinxDependencyMissingError({
            entity: "mcp connection",
            id: input.connectionId ?? "test",
            category: "saved-bearer-required-for-endpoint",
          });
        if (input.connectionId === undefined || token !== undefined) {
          return yield* unavailable();
        }
        const [saved] = yield* sql<{ readonly secret_ref: string }>`
          SELECT revision.secret_ref
          FROM mcp_connections AS connection
          JOIN mcp_connection_revisions AS revision
            ON revision.connection_id = connection.connection_id
            AND revision.revision = connection.current_revision
          WHERE connection.connection_id = ${input.connectionId}
            AND connection.disabled_at IS NULL
            AND revision.endpoint = ${endpoint}
            AND revision.auth_kind = 'bearer'
            AND revision.secret_ref IS NOT NULL
        `;
        if (saved === undefined) return yield* unavailable();
        const kept = yield* secrets.resolve(saved.secret_ref);
        if (kept === null) return yield* unavailable();
        token = kept;
      }
      const tools = yield* client.listTools(endpoint, token);
      return { endpoint, tools: toContractTools(tools) };
    });

    const save = Effect.fn("McpConnectionService.save")(function* (
      input: LinxSaveMcpConnectionInput,
    ) {
      const endpoint = yield* validateMcpEndpoint(input.endpoint);
      const name = input.name.trim();
      const existing =
        input.connectionId === undefined
          ? undefined
          : (yield* selectConnection(input.connectionId))[0];
      if (input.connectionId !== undefined && existing === undefined) {
        return yield* new LinxDefinitionMissingError({
          entity: "mcp connection",
          id: input.connectionId,
        });
      }
      const currentRevision =
        existing === undefined
          ? undefined
          : (yield* selectRevision(existing.connection_id, existing.current_revision))[0];
      if (input.connectionId !== undefined && currentRevision === undefined) {
        return yield* new LinxStorageError({
          operation: "query",
          entity: "mcp_connection_revisions",
          category: "current-revision-missing",
        });
      }
      if (
        existing !== undefined &&
        input.expectedRevision !== undefined &&
        input.expectedRevision !== existing.current_revision
      ) {
        return yield* new LinxRevisionConflictError({
          entity: "mcp connection",
          expectedRevision: input.expectedRevision,
          actualRevision: existing.current_revision,
        });
      }

      if (
        input.authMode === "keep" &&
        currentRevision?.auth_kind === "bearer" &&
        currentRevision.endpoint !== endpoint
      ) {
        return yield* new LinxDependencyMissingError({
          entity: "mcp connection",
          id: currentRevision.connection_id,
          category: "saved-bearer-required-for-endpoint",
        });
      }
      const auth = yield* authFor(input, currentRevision);
      const catalog = yield* client.listTools(endpoint, auth.token).pipe(
        Effect.mapError((error) => error),
        Effect.tapError(() =>
          auth.createdRef === null
            ? Effect.void
            : secrets.remove(auth.createdRef).pipe(Effect.ignore),
        ),
      );
      const explicitReadOnly =
        input.readOnlyTools === undefined ? undefined : new Set(input.readOnlyTools);
      if (
        explicitReadOnly !== undefined &&
        input.readOnlyTools?.some((name) => !catalog.some((tool) => tool.name === name))
      ) {
        if (auth.createdRef !== null) yield* secrets.remove(auth.createdRef).pipe(Effect.ignore);
        return yield* new LinxDependencyMissingError({
          entity: "mcp tool",
          id: input.connectionId ?? "new",
          category: "read-only-tool-missing",
        });
      }
      const trusted =
        currentRevision?.endpoint === endpoint
          ? new Map(
              toTools(currentRevision)
                .filter((tool) => tool.readOnly === true)
                .map((tool) => [tool.name, tool.schemaHash]),
            )
          : undefined;
      const approved = catalog.map((tool): StoredMcpTool =>
        (explicitReadOnly?.has(tool.name) ?? trusted?.get(tool.name) === tool.schemaHash)
          ? { ...tool, readOnly: true }
          : tool,
      );
      const configHash = configHashFor(endpoint, approved, auth.authKind, auth.token);
      const toolsJson = JSON.stringify(approved);

      if (existing === undefined) {
        const connectionId = `mcp_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
        const outcome = yield* Effect.result(
          sql.withTransaction(
            Effect.gen(function* () {
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* sql`
                INSERT INTO mcp_connections
                  (connection_id, name, transport, current_revision, disabled_at,
                   revoked_generation, created_at, updated_at)
                VALUES (${connectionId}, ${name}, 'streamable-http', 1, NULL, 0, ${now}, ${now})
              `;
              yield* sql`
                INSERT INTO mcp_connection_revisions
                  (connection_id, revision, endpoint, config_hash, tools_json, auth_kind,
                   secret_ref, created_at)
                VALUES (${connectionId}, 1, ${endpoint}, ${configHash}, ${toolsJson},
                        ${auth.authKind}, ${auth.secretRef}, ${now})
              `;
              const row = (yield* selectConnection(connectionId))[0];
              const revision = (yield* selectRevision(connectionId, 1))[0];
              if (row === undefined || revision === undefined) {
                return yield* new LinxStorageError({
                  operation: "read",
                  entity: "mcp_connections",
                  category: "missing-after-insert",
                });
              }
              return detailFrom(row, revision);
            }),
          ),
        );
        if (outcome._tag === "Failure") {
          if (auth.createdRef !== null) {
            yield* secrets.remove(auth.createdRef).pipe(Effect.ignore);
          }
          return yield* outcome.failure;
        }
        return outcome.success;
      }

      const connectionId = existing.connection_id;
      const previousRevision = currentRevision!;
      const outcome = yield* Effect.result(
        sql.withTransaction(
          Effect.gen(function* () {
            const row = (yield* selectConnection(connectionId))[0];
            if (row === undefined) {
              return yield* new LinxDefinitionMissingError({
                entity: "mcp connection",
                id: connectionId,
              });
            }
            if (row.current_revision !== previousRevision.revision) {
              return yield* new LinxRevisionConflictError({
                entity: "mcp connection",
                expectedRevision: previousRevision.revision,
                actualRevision: row.current_revision,
              });
            }
            const now = DateTime.formatIso(yield* DateTime.now);
            if (previousRevision.config_hash === configHash) {
              yield* sql`
                UPDATE mcp_connections
                SET name = ${name}, disabled_at = NULL, updated_at = ${now}
                WHERE connection_id = ${connectionId}
              `;
              const fresh = (yield* selectConnection(connectionId))[0];
              if (fresh === undefined) {
                return yield* new LinxStorageError({
                  operation: "read",
                  entity: "mcp_connections",
                  category: "missing-after-update",
                });
              }
              return detailFrom(fresh, previousRevision);
            }
            const nextRevision = row.current_revision + 1;
            yield* sql`
              INSERT INTO mcp_connection_revisions
                (connection_id, revision, endpoint, config_hash, tools_json, auth_kind,
                 secret_ref, created_at)
              VALUES (${connectionId}, ${nextRevision}, ${endpoint}, ${configHash},
                      ${toolsJson}, ${auth.authKind}, ${auth.secretRef}, ${now})
            `;
            const updated = yield* sql<{ readonly revision: number }>`
              UPDATE mcp_connections
              SET name = ${name}, current_revision = ${nextRevision}, disabled_at = NULL,
                  updated_at = ${now}
              WHERE connection_id = ${connectionId} AND current_revision = ${row.current_revision}
              RETURNING current_revision AS revision
            `;
            if (updated.length === 0) {
              return yield* new LinxRevisionConflictError({
                entity: "mcp connection",
                expectedRevision: row.current_revision,
                actualRevision: row.current_revision,
              });
            }
            const fresh = (yield* selectConnection(connectionId))[0];
            const revision = (yield* selectRevision(connectionId, nextRevision))[0];
            if (fresh === undefined || revision === undefined) {
              return yield* new LinxStorageError({
                operation: "read",
                entity: "mcp_connections",
                category: "missing-after-update",
              });
            }
            return detailFrom(fresh, revision);
          }),
        ),
      );
      if (outcome._tag === "Failure") {
        if (auth.createdRef !== null) {
          yield* secrets.remove(auth.createdRef).pipe(Effect.ignore);
        }
        return yield* outcome.failure;
      }
      yield* retire(previousRevision);
      return outcome.success;
    });

    const list = Effect.fn("McpConnectionService.list")(function* () {
      const rows = yield* sql<ConnectionRow & RevisionRow>`
        SELECT c.*,r.* FROM mcp_connections c JOIN mcp_connection_revisions r ON r.connection_id=c.connection_id AND r.revision=c.current_revision ORDER BY c.name,c.connection_id`;
      return rows.map((row) => summarize(row, row));
    });

    const get = Effect.fn("McpConnectionService.get")(function* (connectionId: string) {
      const row = (yield* selectConnection(connectionId))[0];
      if (row === undefined) return null;
      const revision = (yield* selectRevision(connectionId, row.current_revision))[0];
      if (revision === undefined) {
        return yield* new LinxStorageError({
          operation: "query",
          entity: "mcp_connection_revisions",
          category: "current-revision-missing",
        });
      }
      return detailFrom(row, revision);
    });

    const disable = Effect.fn("McpConnectionService.disable")(function* (
      connectionId: string,
      expectedRevision: number,
    ) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const updated = yield* sql<{ readonly revision: number }>`
        UPDATE mcp_connections
        SET disabled_at = ${now}, updated_at = ${now},
            revoked_generation = revoked_generation + 1
        WHERE connection_id = ${connectionId} AND current_revision = ${expectedRevision}
        RETURNING current_revision AS revision
      `;
      if (updated.length === 0) {
        const row = (yield* selectConnection(connectionId))[0];
        if (row === undefined) {
          return yield* new LinxDefinitionMissingError({
            entity: "mcp connection",
            id: connectionId,
          });
        }
        return yield* new LinxRevisionConflictError({
          entity: "mcp connection",
          expectedRevision,
          actualRevision: row.current_revision,
        });
      }
      const row = (yield* selectConnection(connectionId))[0];
      const revision = (yield* selectRevision(connectionId, expectedRevision))[0];
      if (row === undefined || revision === undefined) {
        return yield* new LinxStorageError({
          operation: "read",
          entity: "mcp_connections",
          category: "missing-after-disable",
        });
      }
      yield* retire(revision);
      yield* sql`UPDATE mcp_sync_states SET enabled=0 WHERE connection_id=${connectionId}`;
      return summarize(row, revision);
    });

    const resolveRevision = Effect.fn("McpConnectionService.resolveRevision")(function* (
      connectionId: string,
      revision: number,
    ) {
      const row = (yield* selectConnection(connectionId))[0];
      if (row === undefined) return null;
      const selected = (yield* selectRevision(connectionId, revision))[0];
      if (selected?.discovery_status !== "verified") return null;
      const tools = toTools(selected);
      const current =
        selected.revision === row.current_revision
          ? selected
          : (yield* selectRevision(connectionId, row.current_revision))[0];
      if (current?.discovery_status !== "verified") return null;
      const liveReadOnly =
        current?.endpoint === selected.endpoint
          ? new Map(
              toTools(current)
                .filter((tool) => tool.readOnly === true)
                .map((tool) => [tool.name, tool.schemaHash]),
            )
          : undefined;
      return {
        connectionId: row.connection_id,
        name: row.name,
        revision: selected.revision,
        endpoint: selected.endpoint ?? "stdio:" + connectionId,
        authKind: selected.auth_kind,
        secretRef: selected.secret_ref,
        disabled: row.disabled_at !== null,
        tools,
        readOnlyTools: tools
          .filter(
            (tool) => tool.readOnly === true && liveReadOnly?.get(tool.name) === tool.schemaHash,
          )
          .map((tool) => tool.name),
      } satisfies ResolvedMcpConnection;
    });

    const resolveV2Grant = Effect.fn("McpConnectionService.resolveV2Grant")(function* (
      connectionId: string,
      revision: number,
      currentOnly: boolean,
    ) {
      const [row] = yield* sql<{
        readonly name: string;
        readonly current_revision: number;
        readonly revoked_generation: number;
        readonly endpoint: string;
        readonly auth_kind: "none" | "bearer";
        readonly secret_ref: string | null;
        readonly frozen_tools_json: string;
        readonly current_tools_json: string;
      }>`
        SELECT c.name, c.current_revision, c.revoked_generation, current.endpoint,
               current.auth_kind, current.secret_ref, frozen.tools_json AS frozen_tools_json,
               current.tools_json AS current_tools_json
        FROM mcp_connections AS c
        JOIN mcp_connection_revisions AS frozen
          ON frozen.connection_id = c.connection_id AND frozen.revision = ${revision}
        JOIN mcp_connection_revisions AS current
          ON current.connection_id = c.connection_id AND current.revision = c.current_revision
        WHERE c.connection_id = ${connectionId} AND c.disabled_at IS NULL
          AND (${currentOnly ? 1 : 0} = 0 OR c.current_revision = ${revision})
          AND frozen.discovery_status='verified' AND current.discovery_status='verified'
          AND frozen.transport_kind=current.transport_kind AND frozen.endpoint IS current.endpoint
          AND frozen.stdio_config_json IS current.stdio_config_json
          AND frozen.http_config_json IS current.http_config_json
          AND frozen.auth_kind = current.auth_kind
      `;
      if (row === undefined) return null;
      return yield* Effect.try({
        try: () => {
          const frozen = JSON.parse(row.frozen_tools_json) as ReadonlyArray<StoredMcpTool>;
          const approved = new Map(
            (JSON.parse(row.current_tools_json) as ReadonlyArray<StoredMcpTool>).map((tool) => [
              tool.name,
              tool,
            ]),
          );
          const tools = frozen.filter(
            (tool) => approved.get(tool.name)?.schemaHash === tool.schemaHash,
          );
          return {
            connectionId,
            name: row.name,
            revision,
            policyRevision: row.current_revision,
            revokedGeneration: row.revoked_generation,
            endpoint: row.endpoint ?? "stdio:" + connectionId,
            authKind: row.auth_kind,
            secretRef: row.secret_ref,
            disabled: false,
            tools,
            readOnlyTools: tools
              .filter(
                (tool) => tool.readOnly === true && approved.get(tool.name)?.readOnly === true,
              )
              .map((tool) => tool.name),
          } satisfies EffectiveMcpGrant;
        },
        catch: () =>
          new LinxStorageError({
            operation: "read",
            entity: "mcp_connection_revisions",
            category: "invalid-tool-catalog",
          }),
      });
    });

    const loadHead = Effect.fn("McpConnectionService.head")(function* (
      id: string,
      expected?: number,
    ) {
      const row = (yield* selectConnection(id))[0];
      if (!row || row.disabled_at !== null) return yield* invalidConfig("unavailable");
      if (expected !== undefined && row.current_revision !== expected)
        return yield* new LinxRevisionConflictError({
          entity: "mcp connection",
          expectedRevision: expected,
          actualRevision: row.current_revision,
        });
      const revision = (yield* selectRevision(id, row.current_revision))[0];
      if (!revision) return yield* invalidConfig("missing-revision");
      return { row, revision };
    });

    const runtimeConfig = Effect.fn("McpConnectionService.runtimeConfig")(function* (
      id: string,
      revision: number,
    ) {
      const { revision: head } = yield* loadHead(id, revision);
      if (head.discovery_status !== "verified") return yield* invalidConfig("not-verified");
      const data = yield* materialize(head, secrets, true);
      return {
        options: { ...data.options, poolKey: id + ":" + revision },
        protectedValues: data.protectedValues,
      };
    });

    const nativeConfig = Effect.fn("McpConnectionService.nativeConfig")(function* (id: string) {
      const { revision } = yield* loadHead(id);
      return (yield* materialize(revision, secrets, false)).native;
    });

    const probe = Effect.fn("McpConnectionService.probe")(function* (
      settings: Settings,
      temp?: Map<string, string>,
    ) {
      const data = yield* materialize(settings, secrets, true, temp);
      const tools = yield* client
        .listTools(settings.endpoint ?? "stdio", undefined, data.options)
        .pipe(
          Effect.timeoutOrElse({
            duration: 15000,
            orElse: () => Effect.fail(invalidConfig("timeout")),
          }),
        );
      if (containsCredential(tools, data.protectedValues))
        return yield* invalidConfig("credential-echo");
      return tools.map(({ name, description, inputSchema, schemaHash }) => ({
        name,
        description,
        inputSchema,
        schemaHash,
        sideEffectClass: "unknown" as const,
      }));
    });

    const verify = Effect.fn("McpConnectionService.verify")(function* (
      id: string,
      expected: number,
    ) {
      if (!Number.isInteger(expected)) return yield* invalidConfig("expected-revision-required");
      const { revision: old } = yield* loadHead(id, expected);
      const outcome = yield* Effect.result(probe(old));
      const failed = outcome._tag === "Failure";
      const tools = failed ? "[]" : JSON.stringify(outcome.success);
      const hash = failed ? null : sha256(tools);
      const status = failed ? "failed" : "verified";
      const category = failed ? outcome.failure.category : null;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const { row, revision: current } = yield* loadHead(id, expected);
          const now = DateTime.formatIso(yield* DateTime.now);
          let next = expected;
          if (current.discovery_status === "verified") {
            if (failed) return yield* outcome.failure;
            if (current.tools_json === tools) return detailFrom(row, current);
            next++;
            yield* sql`INSERT INTO mcp_connection_revisions
            (connection_id,revision,endpoint,config_hash,tools_json,auth_kind,secret_ref,created_at,transport_kind,http_config_json,stdio_config_json,env_secret_bindings_json,header_secret_bindings_json,discovery_status,schema_hash,source_agent,source_locator)
            SELECT connection_id,${next},endpoint,config_hash,${tools},auth_kind,secret_ref,${now},transport_kind,http_config_json,stdio_config_json,env_secret_bindings_json,header_secret_bindings_json,'verified',${hash},source_agent,source_locator
            FROM mcp_connection_revisions WHERE connection_id=${id} AND revision=${expected}`;
          } else {
            yield* sql`UPDATE mcp_connection_revisions SET discovery_status=${status},discovery_error=${category},tools_json=${tools},schema_hash=${hash} WHERE connection_id=${id} AND revision=${expected}`;
          }
          yield* sql`UPDATE mcp_connections SET current_revision=${next},updated_at=${now} WHERE connection_id=${id}`;
          return detailFrom(
            { ...row, current_revision: next, updated_at: now },
            (yield* selectRevision(id, next))[0]!,
          );
        }),
      );
    });

    const draftCommand = Effect.fn("McpConnectionService.draft")(function* (
      input: Draft,
      testOnly: boolean,
    ) {
      const previous = input.connectionId
        ? yield* loadHead(input.connectionId, input.expectedRevision)
        : undefined;
      const id =
        previous?.row.connection_id ?? "mcp_" + NodeCrypto.randomUUID().replaceAll("-", "");
      const endpoint =
        input.transportKind === "stdio"
          ? null
          : yield* validateMcpEndpoint(input.endpointUrl ?? "", false);
      const created: string[] = [];
      const temp = testOnly ? new Map<string, string>() : undefined;
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!testOnly && !name) return yield* invalidConfig("missing-name");
      const next = (previous?.row.current_revision ?? 0) + 1;
      const saved = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const settings = yield* buildSettings(
            input,
            endpoint,
            previous?.revision,
            secrets,
            created,
            temp,
          );
          if (testOnly) return { settings };
          const now = DateTime.formatIso(yield* DateTime.now);
          const key = input.logicalServerKey ?? previous?.row.logical_server_key ?? name;
          yield* sql.withTransaction(
            Effect.gen(function* () {
              if (previous) {
                yield* loadHead(id, next - 1);
                yield* sql`UPDATE mcp_connections SET name=${name},logical_server_key=${key},transport=${settings.transport_kind},current_revision=${next},updated_at=${now} WHERE connection_id=${id}`;
              } else {
                yield* sql`INSERT INTO mcp_connections (connection_id,name,logical_server_key,transport,current_revision,created_at,updated_at) VALUES (${id},${name},${key},${settings.transport_kind},1,${now},${now})`;
              }
              yield* sql`INSERT INTO mcp_connection_revisions
            (connection_id,revision,endpoint,config_hash,created_at,transport_kind,http_config_json,stdio_config_json,env_secret_bindings_json,header_secret_bindings_json,discovery_status,source_agent,source_locator)
            VALUES (${id},${next},${endpoint},${sha256(canonicalJson(settings))},${now},${settings.transport_kind},${settings.http_config_json},${settings.stdio_config_json},${settings.env_secret_bindings_json},${settings.header_secret_bindings_json},'pending',${input.sourceAgent ?? null},${input.sourceLocator ?? null})`;
            }),
          );
          return { settings };
        }).pipe(
          Effect.tapError(() =>
            Effect.forEach(created, (ref) => secrets.remove(ref).pipe(Effect.ignore)),
          ),
        ),
      );
      if (testOnly)
        return {
          endpoint: endpoint ?? "stdio",
          tools: toContractTools(yield* probe(saved.settings, temp)),
        };
      if (previous) yield* retire(previous.revision);
      if (input.skipDiscovery !== true) return yield* verify(id, next);
      return yield* get(id);
    });

    const command = Effect.fn("McpConnectionService.command")(function* (
      action: string,
      input: any,
    ) {
      switch (action.split(".").at(-1)) {
        case "test":
          return yield* draftCommand(input, true);
        case "save":
          return yield* draftCommand(input, false);
        case "verify":
          return yield* verify(input.connectionId, input.expectedRevision);
        case "disable": {
          const { row } = yield* loadHead(input.connectionId, input.expectedRevision);
          return yield* disable(row.connection_id, row.current_revision);
        }
        case "importBatch": {
          if (!Array.isArray(input.items)) return yield* invalidConfig("invalid-batch");
          return {
            items: yield* Effect.forEach(input.items as Draft[], (item) =>
              Effect.result(draftCommand(item, false)).pipe(
                Effect.map((result) =>
                  result._tag === "Success"
                    ? { ok: true, connection: result.success }
                    : { ok: false, error: result.failure._tag },
                ),
              ),
            ),
          };
        }
        default:
          return yield* invalidConfig("invalid-action");
      }
    });
    return McpConnectionService.of({
      command,
      nativeConfig,
      runtimeConfig,
      test,
      save,
      list,
      get,
      disable,
      resolveRevision,
      resolveCurrentGrant: Effect.fn("McpConnectionService.resolveCurrentGrant")(
        (connectionId, revision) => resolveV2Grant(connectionId, revision, true),
      ),
      resolveEffectiveGrant: Effect.fn("McpConnectionService.resolveEffectiveGrant")(
        (connectionId, revision) => resolveV2Grant(connectionId, revision, false),
      ),
    });
  }),
);
