// @effect-diagnostics globalJsonInEffect:off - persisted transport settings are JSON.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { LinxMcpTransportError } from "../persistence/Errors.ts";
import type { SecretStore } from "../secret/SecretStore.ts";
import type { ExternalMcpTransportOptions } from "./ExternalMcpClient.ts";

type Fields = Record<string, string>;
type Slot =
  | { kind: "literal" | "secret_set"; value: string }
  | { kind: "env_ref"; envVarName: string }
  | { kind: "secret_keep"; slotKey: string };
type Slots = Record<string, Slot>;
type Store = typeof SecretStore.Service;
export interface Draft {
  connectionId?: string;
  expectedRevision?: number;
  name: string;
  logicalServerKey?: string;
  transportKind: ExternalMcpTransportOptions["transportKind"];
  endpointUrl?: string;
  stdioConfig?: { command: string; args?: string[]; cwd?: string };
  envSlots?: Slots;
  headerSlots?: Slots;
  bearerSlot?: Slot;
  skipDiscovery?: boolean;
  sourceAgent?: string;
  sourceLocator?: string;
}
export interface Settings {
  transport_kind: Draft["transportKind"];
  endpoint: string | null;
  http_config_json: string | null;
  stdio_config_json: string | null;
  env_secret_bindings_json: string | null;
  header_secret_bindings_json: string | null;
  secret_ref: string | null;
}
export const invalidConfig = (category: string) =>
  new LinxMcpTransportError({ endpoint: "mcp", category });
const parse = (json: string | null): Fields => JSON.parse(json ?? "{}");
export const references = (row: Settings) => [
  ...Object.values(parse(row.header_secret_bindings_json)),
  ...Object.values(parse(row.env_secret_bindings_json)),
  ...(row.secret_ref ? [row.secret_ref] : []),
];
const variable = /^[A-Za-z_][A-Za-z_0-9]*$/;
const reserved = /^(LINX_|T3_|ELECTRON_|(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE)_API_KEY$)/i;
const sensitive =
  /authorization|cookie|key|password|passwd|token|secret|credential|auth|signature/i;
const empty = (): Fields => Object.create(null);

export const buildSettings = Effect.fn("McpSlots.build")(function* (
  draft: Draft,
  endpoint: string | null,
  old: Settings | undefined,
  store: Store,
  created: string[],
  temporary: Map<string, string> | undefined,
) {
  const kind = draft.transportKind;
  const stdio = kind === "stdio";
  const cfg = draft.stdioConfig;
  if (
    !["stdio", "sse", "streamable_http"].includes(kind) ||
    (stdio
      ? !cfg || (draft.headerSlots && Object.keys(draft.headerSlots).length) || draft.bearerSlot
      : cfg || (draft.envSlots && Object.keys(draft.envSlots).length))
  )
    return yield* invalidConfig("invalid-transport");
  if (
    stdio &&
    (typeof cfg?.command !== "string" ||
      !cfg.command.trim() ||
      (cfg.cwd !== undefined && typeof cfg.cwd !== "string") ||
      !Array.isArray(cfg.args ?? []) ||
      cfg.args?.some(
        (a) =>
          typeof a !== "string" ||
          /(?:--?(?:token|password|secret|api[-_]?key|authorization)\b|Bearer\s)/i.test(a),
      ))
  )
    return yield* invalidConfig("invalid-stdio");
  const command = cfg ? { command: cfg.command, args: cfg.args ?? [], cwd: cfg.cwd } : undefined;
  const literals = empty(),
    placeholders = empty(),
    bindings = empty();
  const slots = { ...(stdio ? draft.envSlots : draft.headerSlots) };
  if (draft.bearerSlot) {
    if (Object.keys(slots).some((k) => k.toLowerCase() === "authorization"))
      return yield* invalidConfig("duplicate-authorization");
    slots.Authorization = draft.bearerSlot;
  }
  const seen = new Set<string>();
  for (const [raw, slot] of Object.entries(slots)) {
    const key = !stdio && raw.toLowerCase() === "authorization" ? "Authorization" : raw;
    const normalized = stdio ? key : key.toLowerCase();
    if (
      !slot ||
      seen.has(normalized) ||
      !(stdio ? variable : /^[a-zA-Z0-9_-]+$/).test(key) ||
      key === "__proto__"
    )
      return yield* invalidConfig("invalid-slot");
    seen.add(normalized);
    const prefix = draft.bearerSlot && key === "Authorization" ? "Bearer " : "";
    let value: string;
    if (slot.kind === "secret_keep") {
      if (!old || slot.slotKey !== key || old.endpoint !== endpoint || old.transport_kind !== kind)
        return yield* invalidConfig("invalid-keep");
      if (stdio) {
        const previous = JSON.parse(old.stdio_config_json!);
        if (
          previous.command !== command?.command ||
          previous.cwd !== command?.cwd ||
          JSON.stringify(previous.args) !== JSON.stringify(command?.args)
        )
          return yield* invalidConfig("invalid-keep");
      }
      const refs = parse(stdio ? old.env_secret_bindings_json : old.header_secret_bindings_json);
      if (Object.hasOwn(refs, key)) {
        bindings[key] = refs[key]!;
        continue;
      }
      if (stdio || key !== "Authorization" || !old.secret_ref)
        return yield* invalidConfig("invalid-keep");
      const token = yield* store.resolve(old.secret_ref);
      if (!token) return yield* invalidConfig("missing-secret");
      value = "Bearer " + token;
    } else if (slot.kind === "env_ref") {
      if (
        typeof slot.envVarName !== "string" ||
        !variable.test(slot.envVarName) ||
        reserved.test(slot.envVarName)
      )
        return yield* invalidConfig("McpEnvVarUnavailable");
      placeholders[key] = prefix + "${" + slot.envVarName + "}";
      continue;
    } else {
      if (
        !["literal", "secret_set"].includes(slot.kind) ||
        typeof slot.value !== "string" ||
        /[\0\r\n]/.test(slot.value)
      )
        return yield* invalidConfig("invalid-slot");
      value = prefix + slot.value;
      if (slot.kind === "literal" && !sensitive.test(key)) {
        literals[key] = value;
        continue;
      }
    }
    if (temporary) {
      const ref = "temporary:" + key;
      temporary.set(ref, value);
      bindings[key] = ref;
    } else {
      const ref = yield* store.put(value);
      created.push(ref);
      bindings[key] = ref;
    }
  }
  return {
    transport_kind: kind,
    endpoint,
    secret_ref: null,
    stdio_config_json: stdio
      ? JSON.stringify({ ...command, envLiterals: literals, envPlaceholders: placeholders })
      : null,
    http_config_json: stdio
      ? null
      : JSON.stringify({ headersLiterals: literals, headersPlaceholders: placeholders }),
    env_secret_bindings_json: stdio ? JSON.stringify(bindings) : null,
    header_secret_bindings_json: stdio ? null : JSON.stringify(bindings),
  } satisfies Settings;
});

export const materialize = Effect.fn("McpSlots.materialize")(function* (
  row: Settings,
  store: Store,
  expand: boolean,
  temporary?: Map<string, string>,
) {
  const stdio = row.transport_kind === "stdio";
  const cfg = JSON.parse((stdio ? row.stdio_config_json : row.http_config_json) ?? "{}");
  const fields: Fields = { ...(stdio ? cfg.envLiterals : cfg.headersLiterals) };
  const protectedValues: string[] = [];
  for (const [key, pattern] of Object.entries<string>(
    (stdio ? cfg.envPlaceholders : cfg.headersPlaceholders) ?? {},
  )) {
    const match = /^(Bearer )?\$\{([A-Za-z_][A-Za-z_0-9]*)\}$/.exec(pattern);
    if (!match || reserved.test(match[2]!)) return yield* invalidConfig("McpEnvVarUnavailable");
    if (!expand) {
      fields[key] = pattern;
      continue;
    }
    const token = yield* Config.String(match[2]!).pipe(
      Effect.mapError(() => invalidConfig("McpEnvVarUnavailable")),
    );
    if (!token) return yield* invalidConfig("McpEnvVarUnavailable");
    fields[key] = (match[1] ?? "") + token;
    protectedValues.push(token);
  }
  for (const [key, ref] of Object.entries(
    parse(stdio ? row.env_secret_bindings_json : row.header_secret_bindings_json),
  )) {
    const secret = temporary?.get(ref) ?? (yield* store.resolve(ref));
    if (secret === null) return yield* invalidConfig("missing-secret");
    fields[key] = secret;
    protectedValues.push(secret);
  }
  if (!stdio && row.secret_ref && !Object.hasOwn(fields, "Authorization")) {
    const token = yield* store.resolve(row.secret_ref);
    if (!token) return yield* invalidConfig("missing-secret");
    fields.Authorization = "Bearer " + token;
    protectedValues.push(token);
  }
  const command = {
    command: cfg.command as string,
    args: cfg.args as string[],
    ...(cfg.cwd ? { cwd: cfg.cwd as string } : {}),
    env: fields,
  };
  const options: ExternalMcpTransportOptions = {
    transportKind: row.transport_kind,
    ...(stdio ? { stdio: command } : { headers: fields }),
  };
  return {
    options,
    protectedValues,
    native: stdio
      ? { type: "stdio", ...command }
      : { type: row.transport_kind === "sse" ? "sse" : "http", url: row.endpoint, headers: fields },
  };
});

export const containsCredential = (value: unknown, secrets: readonly string[]) => {
  const serialized = JSON.stringify(value) ?? "";
  return secrets.some((secret) =>
    [secret, secret.replace(/^(Bearer|Basic|Token) /i, "")].some(
      (token) =>
        token.length >= 6 &&
        [
          token,
          JSON.stringify(token).slice(1, -1),
          encodeURIComponent(token),
          Buffer.from(token).toString("base64"),
        ].some((variant) => serialized.includes(variant)),
    ),
  );
};
