import { TomlDocument } from "@decimalturn/toml-patch";
import * as NodeUtil from "node:util";

export function readToml(text: string) {
  return new TomlDocument(text, { integersAsBigInt: false }).toJsObject;
}

export function patchToml(text: string, key: string, value: unknown) {
  const doc = new TomlDocument(text, { integersAsBigInt: false });
  const root = doc.toJsObject;
  const servers = (root.mcp_servers ??= {});
  if (value === null) delete servers[key];
  else servers[key] = value;
  if (!Object.keys(servers).length) delete root.mcp_servers;
  doc.patch(root);
  const output = doc.toTomlString;
  if (!NodeUtil.isDeepStrictEqual(readToml(output), root)) throw Error("TOML patch mismatch");
  return output;
}
