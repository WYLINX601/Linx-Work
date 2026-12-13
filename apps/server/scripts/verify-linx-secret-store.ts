// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Explicit native host check with a second Node process.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { layer, SecretStore } from "../src/linx/secret/SecretStore.ts";

// Opt-in only. The child receives an opaque reference and a digest, never the test secret.
const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const store = await Effect.runPromise(Effect.service(SecretStore).pipe(Effect.provide(layer)));
if (process.argv[2] === "--check") {
  const reference = process.argv[3];
  const expected = process.argv[4];
  NodeAssert.ok(reference && expected);
  const value = await Effect.runPromise(store.resolve(reference));
  NodeAssert.ok(value === null ? expected === "absent" : digest(value) === expected);
} else {
  const sample = "\uFEFF测试 • " + NodeCrypto.randomUUID();
  const reference = await Effect.runPromise(store.put(sample));
  const check = (expected: string) =>
    NodeChildProcess.execFileSync(
      process.execPath,
      [import.meta.filename, "--check", reference, expected],
      {
        timeout: 30_000,
        stdio: "ignore",
      },
    );
  try {
    NodeAssert.match(reference, /^(keychain|keyring):com\.linx\.work\.mcp:[a-f0-9-]{36}$/);
    check(digest(sample));
  } finally {
    await Effect.runPromise(store.remove(reference));
  }
  check("absent");
  await Effect.runPromise(store.remove(reference));
  console.log(
    await Effect.runPromise(HostProcess.Platform),
    await Effect.runPromise(HostProcess.Architecture),
    "put, independent read, delete, absence and repeat delete passed",
  );
}
