import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SecretStore, systemKeyringLayer } from "./SecretStore.ts";

it.effect("round-trips native keyring bytes through a scoped opaque reference", () => {
  const entries = new Map<string, Uint8Array>();
  let accesses = 0;
  return Effect.gen(function* () {
    const store = yield* SecretStore;
    const sample = "\uFEFFfixture secret • 隔离";
    const reference = yield* store.put(sample);
    assert.match(reference, /^keyring:com\.linx\.work\.mcp:[a-f0-9-]{36}$/);
    assert.notInclude(reference, sample);
    assert.equal(yield* store.resolve(reference), sample);
    const beforeForeign = accesses;
    assert.isNull(yield* store.resolve("keyring:another.service:" + reference.split(":").at(-1)));
    yield* store.remove("keyring:com.linx.work.mcp:../../invalid");
    assert.equal(accesses, beforeForeign);
    yield* store.remove(reference);
    yield* store.remove(reference);
    assert.isNull(yield* store.resolve(reference));
  }).pipe(
    Effect.provide(
      systemKeyringLayer((account) => {
        accesses++;
        return {
          setSecret: async (value) => {
            entries.set(account, value.slice());
          },
          getSecret: async () => entries.get(account),
          deleteCredential: async () => entries.delete(account),
        };
      }),
    ),
  );
});

it.effect("fails closed if the native credential store is unavailable", () =>
  Effect.gen(function* () {
    const store = yield* SecretStore;
    const error = yield* Effect.flip(store.put("fixture secret"));
    assert.equal(error.category, "system-keyring");
    assert.notInclude(JSON.stringify(error), "fixture secret");
  }).pipe(
    Effect.provide(
      systemKeyringLayer(() => {
        throw new Error("native backend unavailable");
      }),
    ),
  ),
);

it.effect("handles Linux keyring arrays, missing records and invalid bytes", () => {
  let bytes: number[] | null = Array.from(new TextEncoder().encode("\uFEFF隔离"));
  return Effect.gen(function* () {
    const store = yield* SecretStore;
    const reference = yield* store.put("\uFEFF隔离");
    assert.equal(yield* store.resolve(reference), "\uFEFF隔离");
    bytes = [256];
    assert.equal((yield* Effect.flip(store.resolve(reference))).category, "system-keyring");
    bytes = null;
    assert.isNull(yield* store.resolve(reference));
  }).pipe(
    Effect.provide(
      systemKeyringLayer(() => ({
        setSecret: async () => {},
        getSecret: async () => bytes,
        deleteCredential: async () => false,
      })),
    ),
  );
});
