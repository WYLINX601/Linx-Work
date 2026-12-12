import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { suiteReplayTextHash, verifySuiteReplayBranch } from "./SuiteReplayInput.ts";

it.effect(
  "verifies only the selected ancestors through the original cutoff and rejects a changed or missing branch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "suite-replay-" });
      const path = paths.join(temporary, "fixture_session.jsonl");
      const header = '{"type":"session","id":"session"}\n';
      const root = '{"type":"model_change","id":"root","parentId":null}\n';
      const sibling = '{"type":"message","id":"other","parentId":"root"}\n';
      const leaf = '{"type":"message","id":"leaf","parentId":"root","text":"历史"}\n';
      const proof = {
        native_session_id: "session",
        cutoff_entry_id: "leaf",
        ancestor_entry_ids_json: '["root","leaf"]',
        single_branch_sha256: suiteReplayTextHash(root + leaf),
      };
      const verify = verifySuiteReplayBranch(path, proof);
      yield* fs.writeFile(
        path,
        Buffer.concat([Buffer.from(header + root + sibling + leaf), Buffer.from([255, 10])]),
      );
      assert.equal(yield* verify, "verified");
      yield* fs.writeFileString(path, header + root + leaf.replace("历史", "changed"));
      assert.equal(yield* verify, "conflict");
      yield* fs.writeFileString(
        path,
        header + root + sibling + leaf.replace('"parentId":"root"', '"parentId":"other"'),
      );
      assert.equal(yield* verify, "conflict");
      yield* fs.writeFileString(path, header + root);
      assert.equal(yield* verify, "missing");
      yield* fs.rename(path, path + ".moved");
      assert.equal(yield* verify, "missing");
      yield* fs.symlink(path + ".moved", path);
      assert.equal(yield* verify, "missing");
    }).pipe(Effect.provide(NodeServices.layer)),
);
