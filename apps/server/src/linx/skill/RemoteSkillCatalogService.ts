import { Clock, DateTime, Schema } from "effect";
// @effect-diagnostics nodeBuiltinImport:off - isolated staging and package hashes.
// @effect-diagnostics globalJsonInEffect:off - upstream metadata is serialized locally.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import { parse } from "yaml";
import { LinxSkillInputError } from "../persistence/Errors.ts";
import { LinxSqlClient } from "../persistence/LinxSqlite.ts";
import { SecretStore } from "../secret/SecretStore.ts";
import { SkillPackageService } from "./SkillPackageService.ts";

type Source = {
  source_id: string;
  provider: "github" | "skills_sh";
  label: string;
  repo_slug: string | null;
  branch: string | null;
  base_path: string | null;
  enabled: number;
  is_builtin: number;
  pat_secret_ref: string | null;
};
type Active = {
  logical_name_key: string;
  remote_source_id: string;
  source_locator: string;
  remote_version_or_sha: string;
  active_package_id: string;
  active_revision: number;
  active_content_hash: string;
  last_upstream_checked_at: string | null;
  available_upstream_sha: string | null;
};
type Entry = { path: string; type: string; mode: string; sha: string; size: number };
type Tree = { sha: string; tree: Entry[]; truncated: boolean };
type FileData = { path: string; data: Buffer };
type Hit = { skillLocator: string; name: string; installs?: number };
const limit = 50 * 1024 * 1024;
const repoPattern = /^[\w-]+\/[\w.-]+$/;
const invalid = (reason: string) => new LinxSkillInputError({ location: "remote", reason });
const safe = (p: string) =>
  typeof p === "string" &&
  !/[\\:\0]/.test(p) &&
  p.split("/").every((part) => part && !/[. ]$/.test(part));
const digest = (data: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const cache = new Map<string, { etag: string; tree: Tree }>();
const isSkillInputError = Schema.is(LinxSkillInputError);
const remote = <T>(fn: () => Promise<T>) =>
  Effect.tryPromise({
    try: fn,
    catch: (e) => (isSkillInputError(e) ? e : invalid("RemoteSourceUnavailable")),
  });

function adapter(source: Source, token: string | null) {
  const github = source.provider === "github";
  const root = github
    ? "https://api.github.com/repos/" + source.repo_slug
    : "https://skills.sh/api";
  async function request(endpoint: string, signal: AbortSignal, etag?: string) {
    // @effect-diagnostics-next-line globalFetch:off - This Promise adapter streams bounded response bytes with a combined abort signal.
    const response = await fetch(root + endpoint, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: {
        ...(github && token ? { Authorization: "Bearer " + token } : {}),
        ...(etag ? { "If-None-Match": etag } : {}),
      },
    });
    if (response.status === 304 && etag) return null;
    if (!response.ok || !response.body) throw invalid("RemoteSourceUnavailable");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 2 * limit) throw invalid("Response too large");
      chunks.push(chunk);
    }
    return {
      body: JSON.parse(Buffer.concat(chunks).toString()),
      etag: response.headers.get("etag"),
    };
  }
  let pending: Promise<Tree> | undefined;
  async function load(signal: AbortSignal): Promise<Tree> {
    const branch = source.branch || (await request("", signal))?.body.default_branch;
    if (!safe(branch)) throw invalid("Invalid branch");
    const endpoint = "/git/trees/" + encodeURIComponent(branch) + "?recursive=1";
    const key = digest(root + endpoint + "#" + (source.pat_secret_ref ?? ""));
    const previous = cache.get(key);
    const result = await request(endpoint, signal, previous?.etag);
    if (!result && previous) return previous.tree;
    const tree: Tree = result?.body;
    if (tree.truncated || !tree.sha || !Array.isArray(tree.tree))
      throw invalid("RemoteSourceUnavailable");
    if (result?.etag) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value!);
      cache.set(key, { etag: result.etag, tree });
    }
    return tree;
  }
  const tree = (signal: AbortSignal) => (pending ??= load(signal));
  const inside = (p: string) =>
    !source.base_path || p === source.base_path || p.startsWith(source.base_path + "/");
  async function search(query: string): Promise<Hit[]> {
    const signal = AbortSignal.timeout(10000);
    if (!github) {
      const response = await request(
        "/search?q=" + encodeURIComponent(query) + "&limit=100",
        signal,
      );
      const hits: { id: string; name: string; installs: number }[] = response?.body.skills;
      return hits
        .filter((h) => marketId(h.id))
        .slice(0, 100)
        .map((h) => ({ skillLocator: h.id, name: h.name, installs: h.installs }));
    }
    return (await tree(signal)).tree
      .filter(
        (e) =>
          e.type === "blob" && inside(e.path) && /(^|\/)SKILL\.md$/.test(e.path) && safe(e.path),
      )
      .map((e) => {
        const dir = NodePath.posix.dirname(e.path);
        return {
          skillLocator: dir,
          name: dir === "." ? source.repo_slug!.split("/")[1]! : NodePath.posix.basename(dir),
        };
      })
      .filter((h) =>
        (h.skillLocator + " " + h.name + " " + source.repo_slug)
          .toLowerCase()
          .includes(query.toLowerCase()),
      );
  }
  async function download(locator: string, preview = false) {
    const signal = AbortSignal.timeout(preview ? 10000 : 30000);
    let files: FileData[] = [];
    let sha: string | undefined;
    if (github) {
      const dir = locator === "." ? "" : locator;
      if (((dir !== "" || locator !== ".") && !safe(dir)) || !inside(dir))
        throw invalid("Invalid locator");
      const repo = await tree(signal);
      sha = dir ? repo.tree.find((e) => e.type === "tree" && e.path === dir)?.sha : repo.sha;
      const prefix = dir ? dir + "/" : "";
      const entries = repo.tree.filter((e) => e.type !== "tree" && e.path.startsWith(prefix));
      if (!sha || !entries.some((e) => e.path === prefix + "SKILL.md"))
        throw invalid("Missing SKILL.md");
      if (entries.length > 500 || entries.reduce((n, e) => n + e.size, 0) > limit)
        throw invalid("Package too large");
      for (const e of entries)
        if (
          !safe(e.path) ||
          e.type !== "blob" ||
          !["100644", "100755"].includes(e.mode) ||
          !Number.isSafeInteger(e.size) ||
          !/^[a-f0-9]{40}$/i.test(e.sha)
        )
          throw invalid("Unsafe entry: " + e.path);
      const read = async (e: Entry) => {
        const blob = (await request("/git/blobs/" + e.sha, signal))?.body;
        const data = Buffer.from(blob.content, "base64");
        if (blob.encoding !== "base64" || data.length !== e.size) throw invalid("Invalid blob");
        return { path: e.path.slice(prefix.length), data };
      };
      if (preview) {
        const entry = entries.find((e) => e.path === prefix + "SKILL.md")!;
        files = [await read(entry)];
        return describe(
          files,
          sha,
          entries.map((e) => e.path.slice(prefix.length)),
        );
      }
      for (let i = 0; i < entries.length; i += 6)
        files.push(...(await Promise.all(entries.slice(i, i + 6).map(read))));
    } else {
      if (!marketId(locator)) throw invalid("Invalid marketplace locator");
      const payload = (await request("/download/" + locator, signal))?.body;
      const items: { path: string; contents: string; type?: string; mode?: string }[] =
        payload.files ?? payload;
      if (!Array.isArray(items) || items.length > 500) throw invalid("Invalid package");
      files = items.map((f) => {
        if (
          typeof f.contents !== "string" ||
          (f.type && f.type !== "file") ||
          String(f.mode) === "120000"
        )
          throw invalid("Unsafe entry: " + f.path);
        return { path: f.path, data: Buffer.from(f.contents) };
      });
    }
    return describe(
      files,
      sha,
      files.map((f) => f.path),
    );
  }
  return { search, download };
}
function marketId(id: string) {
  return safe(id) && /^[\w-]+\/[\w.-]+\/[\w.-]+$/.test(id);
}
function describe(files: FileData[], sha: string | undefined, paths: string[]) {
  const seen = new Set<string>();
  for (const p of paths) {
    const key = p.normalize().toLowerCase();
    if (!safe(p) || seen.has(key)) throw invalid("Unsafe entry: " + p);
    seen.add(key);
  }
  if (files.reduce((n, f) => n + f.data.length, 0) > limit) throw invalid("Package too large");
  const entry = files.find((f) => f.path === "SKILL.md");
  if (!entry) throw invalid("Missing SKILL.md");
  const skillMdBody = new TextDecoder("utf-8", { fatal: true }).decode(entry.data);
  const metadata = parse(
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(skillMdBody)?.[1] ?? "",
    { logLevel: "silent" },
  );
  if (typeof metadata?.name !== "string" || !metadata.name.trim())
    throw invalid("Missing skill name");
  const hashes = files
    .map((f) => [f.path, digest(f.data)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    files,
    hashes,
    summary: {
      name: metadata.name as string,
      skillMdBody,
      files: paths,
      remoteVersionOrSha: sha ?? digest(JSON.stringify(hashes)),
    },
  };
}
function dto(s: Source) {
  return {
    sourceId: s.source_id,
    provider: s.provider,
    label: s.label,
    repoSlug: s.repo_slug,
    branch: s.branch,
    basePath: s.base_path,
    enabled: !!s.enabled,
    isBuiltin: !!s.is_builtin,
    hasPat: !!s.pat_secret_ref,
  };
}
export const remoteCommand = Effect.fn("RemoteSkillCatalog.command")(function* (
  action: string,
  input: any,
) {
  const sql = yield* LinxSqlClient;
  const secrets = yield* SecretStore;
  const skills = yield* SkillPackageService;
  const sources =
    yield* sql<Source>`SELECT * FROM remote_skill_sources ORDER BY is_builtin DESC, source_id`;
  const current = sources.find((s) => s.source_id === input.sourceId);
  if (action === "remoteSources.list") return { sources: sources.map(dto) };
  if (action === "remoteSources.save" || action === "remoteSources.delete") {
    const old = current?.pat_secret_ref;
    const id = current?.source_id ?? NodeCrypto.randomUUID();
    if (input.sourceId && !current) return yield* invalid("Unknown source");
    let ref: string | null = null;
    if (action === "remoteSources.delete") {
      if (!current || current.is_builtin) return yield* invalid("Cannot delete source");
      yield* sql`DELETE FROM remote_skill_sources WHERE source_id=${id}`;
    } else {
      const repo = input.repoSlug ?? current?.repo_slug;
      const branch = input.branch === undefined ? (current?.branch ?? null) : input.branch || null;
      const base = input.basePath ?? current?.base_path ?? "";
      const label = input.label ?? current?.label ?? repo;
      const enabled = Number(input.enabled ?? current?.enabled ?? true);
      if (
        (input.provider ?? "github") !== "github" ||
        typeof repo !== "string" ||
        !repoPattern.test(repo) ||
        !safe(repo) ||
        (branch && !safe(branch)) ||
        (base && !safe(base)) ||
        typeof label !== "string" ||
        !label.trim() ||
        (current?.is_builtin &&
          (repo !== current.repo_slug ||
            branch !== current.branch ||
            base !== current.base_path ||
            !enabled))
      )
        return yield* invalid("Invalid GitHub source");
      const slot = input.patSlot;
      if (
        slot &&
        !(slot.kind === "secret_keep" && slot.slotKey === "pat" && old) &&
        !(slot.kind === "secret_set" && typeof slot.value === "string")
      )
        return yield* invalid("Invalid PAT slot");
      ref =
        slot?.kind === "secret_set" && slot.value.trim()
          ? yield* secrets.put(slot.value)
          : (old ?? null);
      const now = DateTime.formatIso(yield* DateTime.now);
      const created = ref && ref !== old ? ref : null;
      yield* sql`INSERT INTO remote_skill_sources(source_id,provider,label,repo_slug,branch,base_path,enabled,pat_secret_ref,created_at,updated_at)
 VALUES(${id},'github',${label},${repo},${branch},${base},${enabled},${ref},${now},${now})
 ON CONFLICT(source_id) DO UPDATE SET label=excluded.label,repo_slug=excluded.repo_slug,branch=excluded.branch,base_path=excluded.base_path,enabled=excluded.enabled,pat_secret_ref=excluded.pat_secret_ref,updated_at=excluded.updated_at`.pipe(
        Effect.onError(() => (created ? secrets.remove(created).pipe(Effect.ignore) : Effect.void)),
      );
    }
    if (old && old !== ref) {
      const used = yield* sql`SELECT 1 FROM remote_skill_sources WHERE pat_secret_ref=${old}
 UNION ALL SELECT 1 FROM mcp_connection_revisions r JOIN mcp_connections c ON c.connection_id=r.connection_id AND c.current_revision=r.revision
 WHERE c.disabled_at IS NULL AND (r.secret_ref=${old} OR EXISTS (SELECT 1 FROM json_each(r.env_secret_bindings_json) WHERE value=${old}) OR EXISTS (SELECT 1 FROM json_each(r.header_secret_bindings_json) WHERE value=${old})) LIMIT 1`;
      if (!used.length) yield* secrets.remove(old);
    }
    return { sourceId: id, hasPat: !!ref };
  }
  const active =
    yield* sql<Active>`SELECT * FROM skill_active_projections WHERE remote_source_id IS NOT NULL AND source_kind IN ('github','skills_sh')`;
  const open = Effect.fn("RemoteSkillCatalog.open")(function* (s: Source) {
    const token = s.pat_secret_ref ? yield* secrets.resolve(s.pat_secret_ref) : null;
    if (s.pat_secret_ref && !token) return yield* invalid("RemoteSourceUnavailable");
    return adapter(s, token);
  });
  if (action === "remoteSearch") {
    const hits: Array<Hit & { sourceId: string; installed: boolean; provider: string }> = [];
    const errors: string[] = [];
    for (const s of sources.filter((s) => s.enabled && (!input.sourceId || s === current))) {
      const result = yield* Effect.gen(function* () {
        const client = yield* open(s);
        return yield* remote(() => client.search(input.query ?? ""));
      }).pipe(Effect.option);
      if (result._tag === "None") {
        errors.push(s.source_id);
        continue;
      }
      for (const hit of result.value)
        hits.push({
          ...hit,
          sourceId: s.source_id,
          provider: s.provider,
          installed: active.some(
            (a) => a.remote_source_id === s.source_id && a.source_locator === hit.skillLocator,
          ),
        });
    }
    if (!hits.length && errors.length) return yield* invalid("RemoteSourceUnavailable");
    const offset = Math.max(0, Number.parseInt(input.cursor, 10) || 0);
    return {
      items: hits.slice(offset, offset + 50),
      nextCursor: hits.length > offset + 50 ? String(offset + 50) : null,
      errors,
    };
  }
  if (action === "checkUpdates") {
    const nowMs = yield* Clock.currentTimeMillis;
    const updates = [];
    const errors: string[] = [];
    for (const s of sources.filter((s) => s.enabled)) {
      const rows = active.filter(
        (a) =>
          a.remote_source_id === s.source_id &&
          (!input.logicalNameKeys || input.logicalNameKeys.includes(a.logical_name_key)) &&
          (!input.passive || !(Date.parse(a.last_upstream_checked_at ?? "") + 1800000 > nowMs)),
      );
      if (!rows.length) continue;
      const opened = yield* open(s).pipe(Effect.option);
      if (opened._tag === "None") {
        errors.push(s.source_id);
        continue;
      }
      for (const row of rows) {
        const key = row.logical_name_key;
        const fetched = yield* remote(() => opened.value.download(row.source_locator)).pipe(
          Effect.option,
        );
        if (fetched._tag === "None") {
          errors.push(key);
          continue;
        }
        const pkg = fetched.value;
        const sha =
          pkg.summary.remoteVersionOrSha === row.remote_version_or_sha
            ? null
            : pkg.summary.remoteVersionOrSha;
        let diff = null;
        if (sha) {
          const ref = {
            packageId: row.active_package_id,
            revision: row.active_revision,
            contentHash: row.active_content_hash,
          };
          const files = yield* skills.filesFor(ref.packageId, ref.revision, ref.contentHash);
          const before = yield* skills.readFile({ ...ref, relativePath: "SKILL.md" });
          const old = new Map(files.map((f) => [f.path, f.sha256]));
          const next = new Map(pkg.hashes);
          diff = {
            added: [...next.keys()].filter((p) => !old.has(p)),
            removed: [...old.keys()].filter((p) => !next.has(p)),
            modified: [...next.keys()].filter((p) => old.has(p) && old.get(p) !== next.get(p)),
            before: before.content,
            after: pkg.summary.skillMdBody,
          };
        }
        const changed =
          yield* sql`UPDATE skill_active_projections SET available_upstream_sha=${sha},available_upstream_summary_json=${diff ? JSON.stringify(diff) : null},last_upstream_checked_at=${DateTime.formatIso(yield* DateTime.now)} WHERE logical_name_key=${key} AND active_content_hash=${row.active_content_hash} AND remote_source_id=${s.source_id} RETURNING logical_name_key`;
        if (changed.length && sha)
          updates.push({
            logicalNameKey: key,
            sourceId: s.source_id,
            skillLocator: row.source_locator,
            availableUpstreamSha: sha,
            diff,
          });
      }
    }
    return { updates, errors };
  }
  const applying = action === "applyUpdate";
  const target = applying
    ? active.find((a) => a.logical_name_key === input.logicalNameKey)
    : undefined;
  if (applying && !target?.available_upstream_sha) return yield* invalid("No reviewed update");
  const s = target ? sources.find((s) => s.source_id === target.remote_source_id) : current;
  const locator = target?.source_locator ?? input.skillLocator;
  if (
    !s?.enabled ||
    typeof locator !== "string" ||
    !["remoteInstall", "remotePreview", "applyUpdate"].includes(action)
  )
    return yield* invalid("Invalid source or action");
  const client = yield* open(s);
  const pkg = yield* remote(() => client.download(locator, action === "remotePreview"));
  if (action === "remotePreview")
    return {
      ...pkg.summary,
      sourceId: s.source_id,
      skillLocator: locator,
      installed: active.some(
        (a) => a.remote_source_id === s.source_id && a.source_locator === locator,
      ),
    };
  if (
    target &&
    (target.available_upstream_sha !== pkg.summary.remoteVersionOrSha ||
      (input.availableUpstreamSha && input.availableUpstreamSha !== target.available_upstream_sha))
  )
    return yield* invalid("Upstream changed, review again");
  const name = target?.logical_name_key ?? pkg.summary.name;
  return yield* Effect.acquireUseRelease(
    remote(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "linx-remote-"))),
    (dir) =>
      Effect.gen(function* () {
        yield* remote(async () => {
          for (const file of pkg.files) {
            const dest = NodePath.join(dir, file.path);
            await NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true });
            await NodeFSP.writeFile(dest, file.data, { flag: "wx" });
          }
        });
        const batch = yield* skills.command("importBatch", {
          items: [
            {
              path: dir,
              name,
              conflictResolution: applying ? "upgrade_revision" : input.conflictResolution,
              newName: applying ? undefined : input.newName,
              sourceKind: s.provider,
              sourceLocator: locator,
              remoteSourceId: s.source_id,
              remoteVersionOrSha: pkg.summary.remoteVersionOrSha,
            },
          ],
        });
        const result = batch.results[0];
        if (!result?.ref) return yield* invalid(result?.error ?? "Import failed");
        return result;
      }),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});
