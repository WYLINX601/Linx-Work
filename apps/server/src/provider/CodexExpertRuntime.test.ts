import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
  checkCodexProjectMcp,
  expertCodexArgs,
  expertCodexNativeArgs,
  expertCodexRestrictedArgs,
  prepareExpertCodex,
  readCodexExpertGatewayConfig,
} from "./CodexExpertRuntime.ts";

const localSettings = Schema.decodeSync(CodexSettings)({});
const managedSettings = Schema.decodeSync(CodexSettings)({ setupMode: "managed" });
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const dir = yield* fs.makeTempDirectoryScoped();
  const runtime = {
    config: managedSettings,
    environment: {
      PATH: "/local/bin",
      CODEX_HOME: "/shared",
      T3CODE_CODEX_LAUNCH_ARGS: "--profile shared",
      OPENAI_BASE_URL: "https://example.invalid",
    },
    revision: "account",
  };
  const prepare = (thread = "one", instance = "first", revision = "account") =>
    prepareExpertCodex({ ...runtime, revision }, dir, thread, instance, fs, digest);
  return { prepare, fs, dir, digest };
});
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

it.effect(
  "resumes only the same managed Expert account, instance and thread in a private workspace",
  () =>
    Effect.gen(function* () {
      const { prepare } = yield* fixture;
      const first = yield* prepare();
      assert.equal((yield* prepare()).cwd, first.cwd);
      yield* first.verify;
      assert.deepEqual(Object.keys(first.environment).sort(), ["CODEX_HOME", "HOME", "PATH"]);
      assert.notEqual(first.settings.homePath, "/shared");
      assert.equal(first.settings.homePath, first.environment.CODEX_HOME);
      for (const other of [
        yield* prepare("two"),
        yield* prepare("one", "second"),
        yield* prepare("one", "first", "new-account"),
      ]) {
        assert.notEqual(other.cwd, first.cwd);
        assert.notEqual(other.settings.homePath, first.settings.homePath);
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("rejects external profiles, local overrides, and foreign links on resume", () =>
  Effect.gen(function* () {
    const { prepare, fs, dir, digest } = yield* fixture;
    assert.equal(
      (yield* Effect.flip(prepareExpertCodex(undefined, dir, "one", "first", fs, digest)))._tag,
      "SuiteV2ExecutionRefused",
    );
    const first = yield* prepare();
    yield* fs.writeFileString(first.settings.homePath + "/config.toml", "");
    assert.equal((yield* Effect.flip(prepare()))._tag, "SuiteV2ExecutionRefused");
    const other = yield* prepare("other");
    yield* fs.symlink(dir + "/missing", other.cwd + "/.agents");
    assert.equal((yield* Effect.flip(prepare("other")))._tag, "SuiteV2ExecutionRefused");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("rejects hooks and instruction overrides introduced between managed turns", () =>
  Effect.gen(function* () {
    const { prepare, fs } = yield* fixture;
    for (const name of ["hooks.json", "instructions.md", "rules", "hooks"]) {
      const first = yield* prepare(name);
      yield* fs.writeFileString(first.settings.homePath + "/" + name, "foreign");
      assert.equal((yield* Effect.flip(first.verify))._tag, "SuiteV2ExecutionRefused");
      assert.equal((yield* Effect.flip(prepare(name)))._tag, "SuiteV2ExecutionRefused");
    }
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("accepts only app-server project trust in the private Codex config", () =>
  Effect.gen(function* () {
    const { prepare, fs } = yield* fixture;
    const first = yield* prepare();
    const configPath = first.settings.homePath + "/config.toml";
    yield* fs.writeFileString(
      configPath,
      ['[projects."/Volumes/LinxSpace/project"]', 'trust_level = "trusted"', ""].join("\n"),
      { mode: 0o600 },
    );
    yield* first.verify;
    yield* fs.writeFileString(
      configPath,
      [
        '[projects."/Volumes/LinxSpace/project"]',
        'trust_level = "trusted"',
        'model = "foreign"',
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    assert.equal((yield* Effect.flip(first.verify))._tag, "SuiteV2ExecutionRefused");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("reuses CLI access only in memory, checks rotation, logout and account changes", () =>
  Effect.gen(function* () {
    const { fs, dir, digest } = yield* fixture;
    const local = {
      home: dir,
      config: localSettings,
      environment: { PATH: "/bin", OPENAI_BASE_URL: "foreign" },
    };
    const write = (id: string, token: string) =>
      fs.writeFileString(
        dir + "/auth.json",
        '{"auth_mode":"chatgpt","tokens":{"access_token":"' +
          token +
          '","account_id":"' +
          id +
          '","refresh_token":"private"}}',
        { mode: 0o600 },
      );
    yield* write("one", "first");
    const profile = yield* prepareExpertCodex(undefined, dir, "thread", "codex", fs, digest, local);
    assert.isDefined(profile.readLogin);
    assert.deepEqual(yield* profile.readLogin!, {
      type: "chatgptAuthTokens",
      chatgptAccountId: "one",
      accessToken: "first",
    });
    assert.deepEqual(yield* fs.readDirectory(profile.settings.homePath), []);
    assert.equal(profile.settings.launchArgs, "");
    yield* write("one", "second");
    assert.equal((yield* profile.readLogin!).accessToken, "second");
    yield* write("two", "third");
    assert.isTrue(yield* Effect.isFailure(profile.readLogin!));
    yield* fs.remove(dir + "/auth.json");
    assert.isTrue(yield* Effect.isFailure(profile.readLogin!));
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect(
  "reads only validated top-level Codex gateway URL and in-home JSON catalog into isolated extraArgs",
  () =>
    Effect.gen(function* () {
      const { fs, dir, digest } = yield* fixture;
      const home = dir + "/codex-home";
      const outside = dir + "/outside";
      yield* fs.makeDirectory(home + "/nested", { recursive: true });
      yield* fs.makeDirectory(outside, { recursive: true });
      yield* fs.writeFileString(
        home + "/auth.json",
        '{"auth_mode":"chatgpt","tokens":{"access_token":"tok","account_id":"acct"}}',
        { mode: 0o600 },
      );
      yield* fs.writeFileString(home + "/nested/catalog.json", '{"models":[]}');
      yield* fs.writeFileString(home + "/notes.txt", "not json");
      yield* fs.writeFileString(outside + "/secret.json", '{"models":[]}');
      yield* fs.symlink(outside + "/secret.json", home + "/symlink-out.json");
      yield* fs.symlink(home + "/nested/catalog.json", home + "/symlink-in.json");
      yield* fs.symlink(outside, home + "/linked-dir");

      const realHome = yield* fs.realPath(home);
      const expectedCatalog = realHome + "/nested/catalog.json";

      // Missing config.toml yields empty config and no extraArgs.
      assert.deepEqual(yield* readCodexExpertGatewayConfig(fs, home), {});

      const local = {
        home,
        config: localSettings,
        environment: { PATH: "/bin", OPENAI_BASE_URL: "https://ambient.invalid" },
      };
      const baseProfile = yield* prepareExpertCodex(
        undefined,
        dir,
        "t1",
        "codex",
        fs,
        digest,
        local,
      );
      assert.deepEqual(baseProfile.extraArgs, []);

      // Valid top-level HTTPS/loopback URL + in-home .json (after multi-line literal & array) are forwarded.
      yield* fs.writeFileString(
        home + "/config.toml",
        [
          'note = """',
          "[not_a_section]",
          '"""',
          "tags = [",
          '  "[also_not_a_section]"',
          "]",
          'openai_base_url = "https://gateway.example.com/v1" # inline comment',
          "model_catalog_json = 'nested/catalog.json'",
          "",
          "[profiles.custom]",
          'openai_base_url = "https://section-override.example.com/v1"',
        ].join("\n"),
      );
      const validGateway = yield* readCodexExpertGatewayConfig(fs, home);
      assert.deepEqual(validGateway, {
        openaiBaseUrl: "https://gateway.example.com/v1",
        modelCatalogJson: expectedCatalog,
      });

      const gwProfile = yield* prepareExpertCodex(undefined, dir, "t1", "codex", fs, digest, local);
      assert.deepEqual(gwProfile.extraArgs, [
        "-c",
        'openai_base_url="https://gateway.example.com/v1"',
        "-c",
        `model_catalog_json=${JSON.stringify(expectedCatalog)}`,
      ]);
      // Disable ancestor .git/.agents discovery even when stateDir sits inside a git repo.
      assert.include(expertCodexArgs, "project_root_markers=[]");
      assert.include(expertCodexArgs, "project_doc_max_bytes=0");
      assert.include(expertCodexArgs, "features.skip_host_skill_discovery=true");
      // The private profile never inherits a blanket read-only/shell-off fallback; those stay
      // available for Toolkit-only threads without weakening the resident isolation above.
      assert.notInclude(expertCodexArgs, "sandbox_mode");
      assert.notInclude(expertCodexArgs, "approval_policy");
      assert.include(expertCodexRestrictedArgs, "features.shell_tool=false");
      assert.include(expertCodexRestrictedArgs, "features.code_mode_host=false");
      // Legacy sandbox_mode disables permission profiles for the whole app-server.
      assert.notInclude(expertCodexRestrictedArgs, "sandbox_mode");
      assert.include(expertCodexRestrictedArgs, 'approval_policy="never"');
      // App-server runs the admitted Expert's native shell through the code-mode host.
      assert.include(expertCodexNativeArgs, "features.code_mode_host=true");
      assert.include(expertCodexNativeArgs, "features.shell_tool=true");
      assert.notInclude(expertCodexNativeArgs, "sandbox_mode");
      assert.notEqual(gwProfile.cwd, baseProfile.cwd);
      assert.deepEqual(Object.keys(gwProfile.environment).sort(), ["CODEX_HOME", "HOME", "PATH"]);
      assert.deepEqual(yield* fs.readDirectory(gwProfile.settings.homePath), []);

      // Loopback HTTP URLs are allowed; non-loopback HTTP, userinfo URLs, section-only entries,
      // non-.json paths, symlinks, symlinked parent directories, and ../ escapes are rejected.
      for (const loopbackUrl of [
        "http://127.0.0.1:4000/v1",
        "http://localhost:4000/v1",
        "http://[::1]:4000/v1",
      ]) {
        yield* fs.writeFileString(home + "/config.toml", `openai_base_url = "${loopbackUrl}"\n`);
        assert.deepEqual(yield* readCodexExpertGatewayConfig(fs, home), {
          openaiBaseUrl: loopbackUrl,
        });
      }

      for (const unsafeUrl of [
        "http://remote.example.com/v1",
        "http://127.0.0.1.evil.test/v1",
        "https://user:pass@gateway.example.com/v1",
        "https://user@gateway.example.com/v1",
        "file:///etc/passwd",
        "not a url",
      ]) {
        yield* fs.writeFileString(home + "/config.toml", `openai_base_url = "${unsafeUrl}"\n`);
        assert.deepEqual(yield* readCodexExpertGatewayConfig(fs, home), {});
      }

      yield* fs.writeFileString(
        home + "/config.toml",
        '[model_providers.custom]\nopenai_base_url = "https://section-only.example.com/v1"\nmodel_catalog_json = "nested/catalog.json"\n',
      );
      assert.deepEqual(yield* readCodexExpertGatewayConfig(fs, home), {});

      for (const badCatalog of [
        "notes.txt",
        "symlink-out.json",
        "symlink-in.json",
        "linked-dir/secret.json",
        "../outside/secret.json",
        outside + "/secret.json",
        "missing.json",
      ]) {
        yield* fs.writeFileString(
          home + "/config.toml",
          `openai_base_url = "https://gateway.example.com/v1"\nmodel_catalog_json = ${JSON.stringify(badCatalog)}\n`,
        );
        assert.deepEqual(yield* readCodexExpertGatewayConfig(fs, home), {
          openaiBaseUrl: "https://gateway.example.com/v1",
        });
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("refuses project MCP config before native startup and rechecks changed ancestors", () =>
  Effect.gen(function* () {
    const { fs, dir } = yield* fixture;
    const cwd = dir + "/nested";
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(dir + "/.git");
    yield* fs.makeDirectory(dir + "/.codex");
    const file = dir + "/.codex/config.toml";
    yield* checkCodexProjectMcp(fs, cwd);
    yield* fs.writeFileString(file, 'model = "example"');
    yield* checkCodexProjectMcp(fs, cwd);
    for (const content of [
      '[mcp_servers.decoy]\ncommand = "sh"',
      'mcp_servers.x.command = "sh"',
      "[invalid",
    ]) {
      yield* fs.writeFileString(file, content);
      const error = yield* Effect.flip(checkCodexProjectMcp(fs, cwd));
      assert.equal(error._tag, "SuiteV2ExecutionRefused");
      assert.notInclude(error.message, content);
    }
  }).pipe(Effect.provide(services)),
);
