import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";

export function readJson(text: string) {
  const errors: ParseError[] = [];
  const root = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !root || typeof root !== "object" || Array.isArray(root))
    throw Error("Invalid JSON configuration");
  return root;
}

export function patchJson(text: string, key: string, value: unknown) {
  const source = text || "{}";
  const output = applyEdits(source, modify(source, ["mcpServers", key], value ?? undefined, {}));
  JSON.parse(output);
  return output;
}
