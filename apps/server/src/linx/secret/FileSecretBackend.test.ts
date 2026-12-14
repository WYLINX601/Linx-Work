import * as HostProcess from "@t3tools/shared/HostProcess";
import { it, expect } from "vite-plus/test";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native fixture for transport or filesystem integration tests.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Native fixture for transport or filesystem integration tests.
import * as NodePath from "node:path";
import { fileSecretBackend } from "./FileSecretBackend.ts";

it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "serializes vault updates, enforces modes and rejects tampering",
  async () => {
    const state = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "linx-secrets-"));
    try {
      const vault = fileSecretBackend(state, false);
      const refs = await Promise.all(
        Array.from({ length: 8 }, (_, i) => vault.put("fixture-secret-" + i)),
      );
      const dir = NodePath.join(state, "linx", "secrets"),
        file = NodePath.join(dir, "vault.v1.enc");
      expect((await NodeFSP.stat(dir)).mode & 0o777).toBe(0o700);
      for (const name of [file, NodePath.join(dir, ".vault-key")])
        expect((await NodeFSP.stat(name)).mode & 0o777).toBe(0o600);
      const persisted = fileSecretBackend(state, false);
      for (const [i, ref] of refs.entries())
        expect(await persisted.resolve(ref)).toBe("fixture-secret-" + i);
      await persisted.remove(refs[0]!);
      expect(await vault.resolve(refs[0]!)).toBeNull();
      expect(await vault.resolve("vault:../escape")).toBeNull();
      const bytes = await NodeFSP.readFile(file);
      expect(bytes.includes("fixture-secret")).toBe(false);
      bytes[0] = bytes[0]! ^ 1;
      await NodeFSP.writeFile(file, bytes);
      await expect(vault.put("other")).rejects.toThrow();
      expect(await NodeFSP.readFile(file)).toEqual(bytes);
    } finally {
      await NodeFSP.rm(state, { force: true, recursive: true });
    }
  },
);
