import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { prepareExpertCodex } from "./CodexExpertRuntime.ts";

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
      "SuiteExecutionRefused",
    );
    const first = yield* prepare();
    yield* fs.writeFileString(first.settings.homePath + "/config.toml", "");
    assert.equal((yield* Effect.flip(prepare()))._tag, "SuiteExecutionRefused");
    const other = yield* prepare("other");
    yield* fs.symlink(dir + "/missing", other.cwd + "/.agents");
    assert.equal((yield* Effect.flip(prepare("other")))._tag, "SuiteExecutionRefused");
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("rejects hooks and instruction overrides introduced between managed turns", () =>
  Effect.gen(function* () {
    const { prepare, fs } = yield* fixture;
    for (const name of ["hooks.json", "instructions.md", "rules", "hooks"]) {
      const first = yield* prepare(name);
      yield* fs.writeFileString(first.settings.homePath + "/" + name, "foreign");
      assert.equal((yield* Effect.flip(first.verify))._tag, "SuiteExecutionRefused");
      assert.equal((yield* Effect.flip(prepare(name)))._tag, "SuiteExecutionRefused");
    }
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
