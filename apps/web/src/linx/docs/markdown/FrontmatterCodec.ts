import {
  isMap,
  isNode,
  isScalar,
  isSeq,
  parse as yamlParse,
  parseDocument,
  visit,
  type Document,
  type Node,
  type Pair,
  type ParsedNode,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

export type FrontmatterNewline = "\r\n" | "\n";

export type FrontmatterBlockLockReason =
  | "invalid-fence"
  | "syntax-error"
  | "non-map-root"
  | "flow-map-root"
  | "duplicate-key"
  | "unsupported-yaml-feature";

export type FrontmatterQuoteStyle = "plain" | "single" | "double";
export type FrontmatterSeqStyle = "flow" | "block";

export type FrontmatterFieldKind =
  | "text"
  | "number"
  | "date"
  | "boolean"
  | "tags"
  | "link"
  | "complex";

export interface FrontmatterField {
  readonly key: string;
  readonly index: number;
  readonly kind: FrontmatterFieldKind;
  readonly value: string | number | boolean | readonly string[] | null;
  readonly linkSubtype?: "url" | "wikilink" | "path";
  readonly complexReason?:
    | "nested-map"
    | "complex-seq"
    | "commented-seq"
    | "spaced-seq"
    | "multiline-scalar"
    | "non-finite-number"
    | "complex-key";
  readonly quoteStyle?: FrontmatterQuoteStyle;
  readonly seqStyle?: FrontmatterSeqStyle;
  readonly seqIndent?: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export interface FrontmatterFenceInfo {
  readonly openFence: string;
  readonly closeFence: string;
  readonly newline: FrontmatterNewline;
  readonly body: string;
}

export type FrontmatterParseResult =
  | {
      readonly mode: "table";
      readonly openFence: string;
      readonly closeFence: string;
      readonly newline: FrontmatterNewline;
      readonly body: string;
      readonly indentUnit: string;
      readonly fields: readonly FrontmatterField[];
    }
  | {
      readonly mode: "yaml-locked";
      readonly reason: FrontmatterBlockLockReason;
      readonly errorMessage: string | null;
      readonly raw: string;
      readonly fence?: FrontmatterFenceInfo;
    };

export type FrontmatterMutation =
  | {
      readonly type: "set-scalar";
      readonly key: string;
      readonly value: string | number | boolean | null;
    }
  | {
      readonly type: "set-tags";
      readonly key: string;
      readonly items: readonly string[];
    }
  | { readonly type: "delete-field"; readonly key: string }
  | {
      readonly type: "add-field";
      readonly key: string;
      readonly kind: "text" | "number" | "date" | "boolean" | "tags";
      readonly value: string | number | boolean | readonly string[];
    };

const FENCE_LINE_PATTERN = /^---[ \t]*$/u;
const STANDALONE_DOC_MARKER_PATTERN = /^(?:---|\.\.\.)[ \t]*$/u;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const URL_LINK_PATTERN = /^https?:\/\/\S+$/iu;
const WIKILINK_PATTERN = /^\[\[[^\]\n]+\]\]$/u;
const RELATIVE_PATH_PATTERN =
  /^(?:\.\.?\/[^\s]+|[^\s/]+\/[^\s]*\.[A-Za-z0-9]{1,10}(?:#[^\s]+)?|[A-Za-z0-9._-]+\.(?:md|mdx|txt|json|ya?ml|toml|tsx?|jsx?|py|rs|go|pdf|png|jpe?g|webp|gif|svg|csv|html?|excalidraw)(?:#[^\s]+)?)$/iu;
const YAML_INT_LEXEME_PATTERN = /^[+-]?(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*)$/u;
// YAML 1.2 core schema tags are safe language built-ins (e.g. `!!str`), unlike custom tags (`!foo`).
const STANDARD_YAML_CORE_TAGS = new Set([
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:null",
  "tag:yaml.org,2002:seq",
  "tag:yaml.org,2002:map",
]);
// Control chars other than printable ASCII/Unicode cannot live unescaped inside single-quoted YAML.
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;

export function isValidCalendarDate(text: string): boolean {
  if (!DATE_ONLY_PATTERN.test(text)) return false;
  const [yearStr, monthStr, dayStr] = text.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCFullYear(year);
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function classifyFrontmatterLinkSubtype(
  value: string,
): "url" | "wikilink" | "path" | undefined {
  if (URL_LINK_PATTERN.test(value)) return "url";
  if (WIKILINK_PATTERN.test(value)) return "wikilink";
  if (RELATIVE_PATH_PATTERN.test(value)) return "path";
  return undefined;
}

export function hasInteriorFrontmatterFenceMarker(raw: string): boolean {
  const lines = raw.split(/\r\n|\r|\n/u);
  return (
    lines.length >= 3 && lines.slice(1, -1).some((line) => STANDALONE_DOC_MARKER_PATTERN.test(line))
  );
}

interface ParsedPairEntry {
  readonly field: FrontmatterField;
  readonly pair: Pair<ParsedNode, ParsedNode | null>;
}

type AnalyzedFrontmatter =
  | {
      readonly ok: true;
      readonly fence: FrontmatterFenceInfo;
      readonly rootIndent: string;
      readonly indentUnit: string;
      readonly fields: readonly FrontmatterField[];
      readonly allTopLevelStringKeys: ReadonlySet<string>;
      readonly entriesByKey: ReadonlyMap<string, ParsedPairEntry>;
    }
  | {
      readonly ok: false;
      readonly locked: Extract<FrontmatterParseResult, { mode: "yaml-locked" }>;
    };

export function parseFrontmatter(raw: string): FrontmatterParseResult {
  const analyzed = analyzeFrontmatter(raw);
  if (!analyzed.ok) return analyzed.locked;
  return {
    mode: "table",
    openFence: analyzed.fence.openFence,
    closeFence: analyzed.fence.closeFence,
    newline: analyzed.fence.newline,
    body: analyzed.fence.body,
    indentUnit: analyzed.indentUnit,
    fields: analyzed.fields,
  };
}

export function applyFrontmatterMutation(raw: string, mutation: FrontmatterMutation): string {
  const analyzed = analyzeFrontmatter(raw);
  if (!analyzed.ok) return raw;

  switch (mutation.type) {
    case "set-scalar":
      return applySetScalar(raw, analyzed, mutation);
    case "set-tags":
      return applySetTags(raw, analyzed, mutation);
    case "delete-field":
      return applyDeleteField(raw, analyzed, mutation.key);
    case "add-field":
      return applyAddField(raw, analyzed, mutation);
  }
}

export function replaceFrontmatterBody(
  raw: string,
  nextBodyLfOrMixed: string,
):
  | { readonly ok: true; readonly raw: string }
  | { readonly ok: false; readonly reason: "fence-injection" | "invalid-fence" } {
  const fence = splitFrontmatterFences(raw);
  if (fence === null) {
    return { ok: false, reason: "invalid-fence" };
  }
  if (hasStandaloneDocMarker(nextBodyLfOrMixed)) {
    return { ok: false, reason: "fence-injection" };
  }
  return { ok: true, raw: reassembleFrontmatter(fence, nextBodyLfOrMixed) };
}

export function createInitialFrontmatter(
  fields: ReadonlyArray<{ readonly key: string; readonly value: string }>,
  newline: FrontmatterNewline,
): string {
  let current = `---${newline}---`;
  for (const field of fields) {
    current = applyFrontmatterMutation(current, {
      type: "add-field",
      key: field.key,
      kind: "text",
      value: field.value,
    });
  }
  return current;
}

function splitFrontmatterFences(raw: string): FrontmatterFenceInfo | null {
  const firstNl = raw.indexOf("\n");
  if (firstNl === -1) return null;
  const newline: FrontmatterNewline = firstNl > 0 && raw[firstNl - 1] === "\r" ? "\r\n" : "\n";
  const openFenceEnd = newline === "\r\n" ? firstNl - 1 : firstNl;
  const openFence = raw.slice(0, openFenceEnd);
  const lastNl = raw.lastIndexOf("\n");
  const closeFence = raw.slice(lastNl + 1);

  if (!FENCE_LINE_PATTERN.test(openFence) || !FENCE_LINE_PATTERN.test(closeFence)) {
    return null;
  }

  const body = lastNl > firstNl ? raw.slice(firstNl + 1, lastNl + 1) : "";
  return { openFence, closeFence, newline, body };
}

function hasStandaloneDocMarker(body: string): boolean {
  return body.split(/\r\n|\r|\n/u).some((line) => STANDALONE_DOC_MARKER_PATTERN.test(line));
}

function reassembleFrontmatter(fence: FrontmatterFenceInfo, nextBody: string): string {
  const normalizedBody = nextBody.replace(/\r\n|\r|\n/gu, fence.newline);
  const trailing =
    normalizedBody.length > 0 && !normalizedBody.endsWith(fence.newline) ? fence.newline : "";
  return `${fence.openFence}${fence.newline}${normalizedBody}${trailing}${fence.closeFence}`;
}

function reassembleSplicedFrontmatter(fence: FrontmatterFenceInfo, nextBody: string): string {
  const endsWithLineBreak = nextBody.endsWith("\n") || nextBody.endsWith("\r");
  const trailing = nextBody.length > 0 && !endsWithLineBreak ? fence.newline : "";
  return `${fence.openFence}${fence.newline}${nextBody}${trailing}${fence.closeFence}`;
}

function lockedResult(
  raw: string,
  reason: FrontmatterBlockLockReason,
  errorMessage: string | null,
  fence?: FrontmatterFenceInfo,
): AnalyzedFrontmatter {
  return {
    ok: false,
    locked: {
      mode: "yaml-locked",
      reason,
      errorMessage,
      raw,
      ...(fence === undefined ? {} : { fence }),
    },
  };
}

function analyzeFrontmatter(raw: string): AnalyzedFrontmatter {
  const fence = splitFrontmatterFences(raw);
  if (fence === null) {
    return lockedResult(raw, "invalid-fence", null);
  }
  if (hasStandaloneDocMarker(fence.body)) {
    return lockedResult(raw, "unsupported-yaml-feature", null, fence);
  }

  const doc: Document<ParsedNode, boolean> = parseDocument(fence.body, {
    keepSourceTokens: true,
    uniqueKeys: false,
    strict: false,
  });

  if (doc.errors.length > 0) {
    return lockedResult(raw, "syntax-error", doc.errors[0]?.message ?? null, fence);
  }

  if (doc.contents !== null && !isMap(doc.contents)) {
    return lockedResult(raw, "non-map-root", null, fence);
  }

  if (isMap(doc.contents) && doc.contents.flow === true) {
    return lockedResult(raw, "flow-map-root", null, fence);
  }

  if (doc.contents !== null && hasUnsupportedYamlFeatures(doc.contents)) {
    return lockedResult(raw, "unsupported-yaml-feature", null, fence);
  }

  if (doc.contents !== null && hasDuplicateMapKeys(doc.contents)) {
    return lockedResult(raw, "duplicate-key", null, fence);
  }

  if (doc.contents === null) {
    return {
      ok: true,
      fence,
      rootIndent: "",
      indentUnit: "  ",
      fields: [],
      allTopLevelStringKeys: new Set(),
      entriesByKey: new Map(),
    };
  }

  const rootMap = doc.contents as YAMLMap.Parsed<ParsedNode, ParsedNode | null>;
  const rootIndent = detectRootMapIndent(fence.body, rootMap);
  const lineStarts = buildLineStarts(fence.body);
  const fields: FrontmatterField[] = [];
  const allTopLevelStringKeys = new Set<string>();
  const entriesByKey = new Map<string, ParsedPairEntry>();
  let detectedIndentUnit: string | undefined;

  for (let index = 0; index < rootMap.items.length; index += 1) {
    const pair = rootMap.items[index];
    if (pair === undefined) continue;
    if (isScalar(pair.key) && typeof pair.key.value === "string") {
      allTopLevelStringKeys.add(pair.key.value);
    }
    const field = classifyPair(fence.body, lineStarts, pair, index);
    if (field.complexReason !== "complex-key") {
      entriesByKey.set(field.key, { field, pair });
    }
    if (
      detectedIndentUnit === undefined &&
      field.seqIndent !== undefined &&
      field.seqIndent.length > 0
    ) {
      detectedIndentUnit = field.seqIndent;
    }
    fields.push(field);
  }

  return {
    ok: true,
    fence,
    rootIndent,
    indentUnit: detectedIndentUnit ?? "  ",
    fields,
    allTopLevelStringKeys,
    entriesByKey,
  };
}

function mapKeySignature(keyNode: Node): string {
  if (isScalar(keyNode)) {
    const val = keyNode.value;
    if (val === null) return "null";
    if (typeof val === "object") return `scalar-obj\u0000${JSON.stringify(val)}`;
    return `${typeof val}\u0000${String(val)}`;
  }
  try {
    return `complex\u0000${JSON.stringify(keyNode.toJSON())}`;
  } catch {
    return `complex-raw\u0000${String(keyNode.range?.[0] ?? 0)}:${String(keyNode.range?.[1] ?? 0)}`;
  }
}

function hasDuplicateMapKeys(root: ParsedNode): boolean {
  let duplicate = false;
  visit(root, {
    Map(_key, map) {
      const seen = new Set<string>();
      for (const pair of map.items) {
        if (!isNode(pair.key)) continue;
        const sig = mapKeySignature(pair.key);
        if (seen.has(sig)) {
          duplicate = true;
          return visit.BREAK;
        }
        seen.add(sig);
      }
      return undefined;
    },
  });
  return duplicate;
}

function detectRootMapIndent(
  body: string,
  rootMap: YAMLMap.Parsed<ParsedNode, ParsedNode | null>,
): string {
  const firstKeyStart = rootMap.items[0]?.key?.range?.[0];
  if (typeof firstKeyStart !== "number") return "";
  const prevNl = body.lastIndexOf("\n", firstKeyStart - 1);
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const candidate = body.slice(lineStart, firstKeyStart);
  return /^[ \t]*$/u.test(candidate) ? candidate : "";
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let idx = 0; idx < text.length; idx += 1) {
    if (text[idx] === "\n") {
      starts.push(idx + 1);
    }
  }
  return starts;
}

function hasUnsupportedYamlFeatures(root: ParsedNode): boolean {
  let unsupported = false;
  visit(root, {
    Alias() {
      unsupported = true;
      return visit.BREAK;
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === "<<") {
        unsupported = true;
        return visit.BREAK;
      }
      return undefined;
    },
    Node(_key, node) {
      if (hasAnchorOrCustomTag(node)) {
        unsupported = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return unsupported;
}

function hasAnchorOrCustomTag(node: Node): boolean {
  if ("anchor" in node && typeof node.anchor === "string" && node.anchor.length > 0) {
    return true;
  }
  return (
    typeof node.tag === "string" && node.tag.length > 0 && !STANDARD_YAML_CORE_TAGS.has(node.tag)
  );
}

function classifyPair(
  body: string,
  lineStarts: readonly number[],
  pair: Pair<ParsedNode, ParsedNode | null>,
  index: number,
): FrontmatterField {
  const { lineStart, lineEnd } = pairLineSpan(body, lineStarts, pair);
  const key = pairDisplayKey(body, pair.key);
  const hasExplicitKey =
    pair.srcToken?.start?.some((token) => token.type === "explicit-key-ind") ?? false;
  const keyHasExplicitTag = typeof pair.key.tag === "string" && pair.key.tag.length > 0;
  const keyRange = pair.key.range;
  const keyHasNewline = keyRange != null && body.slice(keyRange[0], keyRange[1]).includes("\n");

  if (
    !isScalar(pair.key) ||
    typeof pair.key.value !== "string" ||
    hasExplicitKey ||
    keyHasExplicitTag ||
    keyHasNewline
  ) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: "complex-key",
      lineStart,
      lineEnd,
    };
  }

  const value = pair.value;
  if (
    value !== null &&
    typeof value.tag === "string" &&
    value.tag.length > 0 &&
    value.tag !== "tag:yaml.org,2002:str"
  ) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: isMap(value) ? "nested-map" : isSeq(value) ? "complex-seq" : "complex-key",
      lineStart,
      lineEnd,
    };
  }

  if (value === null) {
    return {
      key,
      index,
      kind: "text",
      value: null,
      quoteStyle: "plain",
      lineStart,
      lineEnd,
    };
  }

  if (isMap(value)) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: "nested-map",
      lineStart,
      lineEnd,
    };
  }

  if (isSeq(value)) {
    return classifySequenceField(body, pair, value, key, index, lineStart, lineEnd);
  }

  if (isScalar(value)) {
    return classifyScalarField(body, value, key, index, lineStart, lineEnd);
  }

  return {
    key,
    index,
    kind: "complex",
    value: null,
    complexReason: "complex-key",
    lineStart,
    lineEnd,
  };
}

function hasBlankLineInSep(sepTokens: readonly { readonly type?: string }[]): boolean {
  let sawNewline = false;
  for (const token of sepTokens) {
    if (token.type === "newline") {
      if (sawNewline) return true;
      sawNewline = true;
      continue;
    }
    if (token.type !== "space" && token.type !== "flow-error-end") {
      sawNewline = false;
    }
  }
  return false;
}

function classifySequenceField(
  body: string,
  pair: Pair<ParsedNode, ParsedNode | null>,
  seq: YAMLSeq.Parsed,
  key: string,
  index: number,
  lineStart: number,
  lineEnd: number,
): FrontmatterField {
  const isFlow = seq.flow === true;
  const sepTokens = pair.srcToken?.sep ?? [];
  if (
    seq.spaceBefore === true ||
    (!isFlow && hasBlankLineInSep(sepTokens)) ||
    seq.items.some((item) => isNode(item) && item.spaceBefore === true)
  ) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: "spaced-seq",
      lineStart,
      lineEnd,
    };
  }

  const firstNlIdx = sepTokens.findIndex((token) => token.type === "newline");
  const hasSepCommentAfterNewline =
    firstNlIdx !== -1 && sepTokens.slice(firstNlIdx + 1).some((token) => token.type === "comment");
  // yaml@2.9.0 places a key-line trailing comment (`stages: # keep`) onto seq.commentBefore.
  // Allow that single key-line comment in block seqs, but degrade inner/item/trailing-block comments.
  const hasOnlyKeyLineComment =
    !isFlow &&
    firstNlIdx !== -1 &&
    sepTokens.slice(0, firstNlIdx).some((token) => token.type === "comment") &&
    !hasSepCommentAfterNewline;

  const hasItemComment = seq.items.some(
    (item) => isNode(item) && (Boolean(item.comment) || Boolean(item.commentBefore)),
  );
  const hasSeqComment =
    Boolean(seq.comment) ||
    (Boolean(seq.commentBefore) && !hasOnlyKeyLineComment) ||
    hasSepCommentAfterNewline;
  const hasMultilineFlow = isFlow && body.slice(seq.range[0], seq.range[1]).includes("\n");

  if (hasItemComment || hasSeqComment || hasMultilineFlow) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: "commented-seq",
      lineStart,
      lineEnd,
    };
  }

  const items: string[] = [];
  for (const item of seq.items) {
    if (!isScalar(item) || typeof item.value !== "string") {
      return {
        key,
        index,
        kind: "complex",
        value: null,
        complexReason: "complex-seq",
        lineStart,
        lineEnd,
      };
    }
    const itemRaw = body.slice(item.range[0], item.range[1]);
    if (itemRaw.includes("\n") || /[\r\n]/u.test(item.value)) {
      return {
        key,
        index,
        kind: "complex",
        value: null,
        complexReason: "complex-seq",
        lineStart,
        lineEnd,
      };
    }
    items.push(item.value);
  }

  const seqIndent = isFlow ? undefined : detectBlockSeqIndent(body, seq.range[0]);
  return {
    key,
    index,
    kind: "tags",
    value: items,
    seqStyle: isFlow ? "flow" : "block",
    ...(seqIndent === undefined ? {} : { seqIndent }),
    lineStart,
    lineEnd,
  };
}

function isLossyYamlNumber(rawSlice: string, val: number): boolean {
  if (!Number.isFinite(val)) return true;
  const trimmed = rawSlice.trim();
  if (YAML_INT_LEXEME_PATTERN.test(trimmed)) {
    const clean = trimmed.replaceAll("_", "");
    const negative = clean.startsWith("-");
    const unsigned = clean.startsWith("-") || clean.startsWith("+") ? clean.slice(1) : clean;
    try {
      const big = BigInt(unsigned);
      const signed = negative ? -big : big;
      if (signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
        return true;
      }
    } catch {
      return true;
    }
    if (!Number.isSafeInteger(val)) return true;
  }
  return val === 0 && /[1-9]/u.test(trimmed.split(/[eE]/u)[0] ?? "");
}

function classifyScalarField(
  body: string,
  scalar: Scalar.Parsed,
  key: string,
  index: number,
  lineStart: number,
  lineEnd: number,
): FrontmatterField {
  const [vStart, vEnd] = scalar.range;
  const rawSlice = body.slice(vStart, vEnd);
  const quoteStyle = scalarQuoteStyle(scalar.type);
  const val = scalar.value;

  if (
    scalar.type === "BLOCK_LITERAL" ||
    scalar.type === "BLOCK_FOLDED" ||
    (typeof val === "string" && val.includes("\n")) ||
    rawSlice.includes("\n")
  ) {
    return {
      key,
      index,
      kind: "complex",
      value: null,
      complexReason: "multiline-scalar",
      lineStart,
      lineEnd,
    };
  }

  if (typeof val === "number") {
    if (isLossyYamlNumber(rawSlice, val)) {
      return {
        key,
        index,
        kind: "complex",
        value: null,
        complexReason: "non-finite-number",
        lineStart,
        lineEnd,
      };
    }
    return { key, index, kind: "number", value: val, lineStart, lineEnd };
  }

  if (typeof val === "boolean") {
    return { key, index, kind: "boolean", value: val, lineStart, lineEnd };
  }

  if (typeof val === "string") {
    if (isValidCalendarDate(val)) {
      return { key, index, kind: "date", value: val, quoteStyle, lineStart, lineEnd };
    }
    const linkSubtype = classifyFrontmatterLinkSubtype(val);
    if (linkSubtype !== undefined) {
      return {
        key,
        index,
        kind: "link",
        linkSubtype,
        value: val,
        quoteStyle,
        lineStart,
        lineEnd,
      };
    }
    return { key, index, kind: "text", value: val, quoteStyle, lineStart, lineEnd };
  }

  if (val === null || val === undefined) {
    return { key, index, kind: "text", value: null, quoteStyle, lineStart, lineEnd };
  }

  return {
    key,
    index,
    kind: "complex",
    value: null,
    complexReason: "complex-key",
    lineStart,
    lineEnd,
  };
}

function scalarQuoteStyle(type: Scalar.Type | undefined): FrontmatterQuoteStyle {
  if (type === "QUOTE_DOUBLE") return "double";
  if (type === "QUOTE_SINGLE") return "single";
  return "plain";
}

function detectBlockSeqIndent(body: string, firstItemDashOffset: number): string {
  const prevNl = body.lastIndexOf("\n", firstItemDashOffset - 1);
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const prefix = body.slice(lineStart, firstItemDashOffset);
  return /^[ \t]*$/u.test(prefix) ? prefix : "  ";
}

function pairDisplayKey(body: string, keyNode: ParsedNode): string {
  if (isScalar(keyNode)) {
    if (typeof keyNode.value === "string") return keyNode.value;
    if (keyNode.value !== null && keyNode.value !== undefined) return String(keyNode.value);
  }
  const range = keyNode.range;
  if (range != null) {
    const raw = body.slice(range[0], range[1]).trim();
    if (raw.length > 0) return raw;
  }
  return "";
}

function pairLineSpan(
  body: string,
  lineStarts: readonly number[],
  pair: Pair<ParsedNode, ParsedNode | null>,
): { readonly lineStart: number; readonly lineEnd: number } {
  const startOffset = pair.key.range[0];
  const rawEnd = Math.max(pair.key.range[2], pair.value?.range?.[2] ?? pair.key.range[2]);
  const endOffset = rawEnd > startOffset && body[rawEnd - 1] === "\n" ? rawEnd - 1 : rawEnd;
  return {
    lineStart: lineNumberAtOffset(lineStarts, startOffset),
    lineEnd: lineNumberAtOffset(lineStarts, Math.max(startOffset, endOffset)),
  };
}

function lineNumberAtOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(1, high + 1);
}

function needsYamlQuoting(
  text: string,
  options: { readonly allowDate?: boolean; readonly inFlowSeq?: boolean; readonly inSeq?: boolean },
): boolean {
  if (text.length === 0) return options.inSeq === true;
  if (/^\s|\s$/u.test(text) || /[\r\n]/u.test(text) || CONTROL_CHAR_PATTERN.test(text)) {
    return true;
  }
  if (/:\s|:$/u.test(text) || /(?:^|\s)#/u.test(text)) return true;
  if (/^[[\]{},>|*&!%@`?-]/u.test(text)) return true;
  if (options.inFlowSeq && /[[\]{},]/u.test(text)) return true;
  if (options.allowDate && DATE_ONLY_PATTERN.test(text)) return false;
  try {
    return yamlParse(text) !== text;
  } catch {
    return true;
  }
}

function formatStringScalar(
  text: string,
  quoteStyle: FrontmatterQuoteStyle,
  options: { readonly allowDate?: boolean; readonly inFlowSeq?: boolean; readonly inSeq?: boolean },
): string {
  if (quoteStyle === "double") {
    return JSON.stringify(text);
  }
  if (quoteStyle === "single") {
    if (CONTROL_CHAR_PATTERN.test(text)) {
      return JSON.stringify(text);
    }
    return `'${text.replaceAll("'", "''")}'`;
  }
  return needsYamlQuoting(text, options) ? JSON.stringify(text) : text;
}

function applySetScalar(
  raw: string,
  analyzed: Extract<AnalyzedFrontmatter, { ok: true }>,
  mutation: Extract<FrontmatterMutation, { type: "set-scalar" }>,
): string {
  const entry = analyzed.entriesByKey.get(mutation.key);
  if (entry === undefined) return raw;
  const { field, pair } = entry;
  if (field.kind === "complex" || field.kind === "tags") return raw;
  if (pair.value === null || !isScalar(pair.value)) return raw;

  if (
    Object.is(field.value, mutation.value) ||
    (field.value === null && mutation.value === "" && pair.value.range[0] === pair.value.range[1])
  ) {
    return raw;
  }

  const encoded = encodeScalarMutationValue(mutation.value, field);
  if (encoded === null) return raw;

  const { body } = analyzed.fence;
  const [vStart, vEnd] = pair.value.range;

  let nextBody: string;
  if (encoded === "") {
    const nextChar = body[vEnd];
    if (
      vStart > 0 &&
      body[vStart - 1] === " " &&
      (nextChar === undefined || nextChar === "\r" || nextChar === "\n")
    ) {
      nextBody = body.slice(0, vStart - 1) + body.slice(vEnd);
    } else if (nextChar === " ") {
      // Remove the single separator space before an inline comment so `key: val # note` becomes `key: # note`.
      nextBody = body.slice(0, vStart) + body.slice(vEnd + 1);
    } else {
      nextBody = body.slice(0, vStart) + body.slice(vEnd);
    }
  } else if (vStart === vEnd) {
    const needLeftSpace = vStart > 0 && body[vStart - 1] !== " " && body[vStart - 1] !== "\t";
    const nextChar = body[vEnd];
    const needRightSpace =
      nextChar !== undefined &&
      nextChar !== " " &&
      nextChar !== "\t" &&
      nextChar !== "\r" &&
      nextChar !== "\n";
    const replacement = `${needLeftSpace ? " " : ""}${encoded}${needRightSpace ? " " : ""}`;
    nextBody = body.slice(0, vStart) + replacement + body.slice(vEnd);
  } else {
    nextBody = body.slice(0, vStart) + encoded + body.slice(vEnd);
  }

  return reassembleSplicedFrontmatter(analyzed.fence, nextBody);
}

function encodeScalarMutationValue(
  value: string | number | boolean | null,
  field: FrontmatterField,
): string | null {
  if (value === null) return "";
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : null;
  }
  if (value.length === 0) return "";
  if (/[\r\n]/u.test(value)) return null;
  return formatStringScalar(value, field.quoteStyle ?? "plain", {
    allowDate: field.kind === "date",
  });
}

function applySetTags(
  raw: string,
  analyzed: Extract<AnalyzedFrontmatter, { ok: true }>,
  mutation: Extract<FrontmatterMutation, { type: "set-tags" }>,
): string {
  const entry = analyzed.entriesByKey.get(mutation.key);
  if (entry === undefined) return raw;
  const { field, pair } = entry;
  if (field.kind !== "tags" || pair.value === null || !isSeq(pair.value)) return raw;
  if (mutation.items.some((item) => /[\r\n]/u.test(item))) return raw;

  const { body, newline } = analyzed.fence;
  const seq = pair.value;

  if (field.seqStyle === "flow") {
    const formatted = mutation.items.map((item) =>
      formatStringScalar(item, "plain", { inFlowSeq: true, inSeq: true }),
    );
    const nextBody =
      body.slice(0, seq.range[0]) + `[${formatted.join(", ")}]` + body.slice(seq.range[1]);
    return reassembleSplicedFrontmatter(analyzed.fence, nextBody);
  }

  const colonIdx = body.indexOf(":", pair.key.range[1]);
  if (colonIdx === -1) return raw;
  const colonEnd = colonIdx + 1;
  const firstKeyNl = body.indexOf("\n", colonEnd);
  if (firstKeyNl === -1) return raw;
  const keyLineNewlineEnd = firstKeyNl + 1;
  const keyLineEndWithoutNewline =
    firstKeyNl > 0 && body[firstKeyNl - 1] === "\r" ? firstKeyNl - 1 : firstKeyNl;
  const afterColon = body.slice(colonEnd, keyLineEndWithoutNewline);
  const blockEnd = seq.range[1];
  const hasTrailingNl = blockEnd > keyLineNewlineEnd && body[blockEnd - 1] === "\n";
  const indent = field.seqIndent ?? analyzed.indentUnit;

  let nextBody: string;
  if (mutation.items.length > 0) {
    const lines = mutation.items.map(
      (item) => `${indent}- ${formatStringScalar(item, "plain", { inSeq: true })}`,
    );
    const replacement = lines.join(newline) + (hasTrailingNl ? newline : "");
    nextBody = body.slice(0, keyLineNewlineEnd) + replacement + body.slice(blockEnd);
  } else {
    const commentPart = afterColon.trim().length > 0 ? ` ${afterColon.trim()}` : "";
    const replacement = ` []${commentPart}${hasTrailingNl ? newline : ""}`;
    nextBody = body.slice(0, colonEnd) + replacement + body.slice(blockEnd);
  }

  return reassembleSplicedFrontmatter(analyzed.fence, nextBody);
}

function applyDeleteField(
  raw: string,
  analyzed: Extract<AnalyzedFrontmatter, { ok: true }>,
  key: string,
): string {
  const entry = analyzed.entriesByKey.get(key);
  if (entry === undefined || entry.field.kind === "complex") return raw;

  const { body } = analyzed.fence;
  const { pair } = entry;
  const keyStart = pair.key.range[0];
  const prevNl = body.lastIndexOf("\n", keyStart - 1);
  const pairLineStart = prevNl === -1 ? 0 : prevNl + 1;

  // Use content range[1] rather than range[2] so standalone indented comments after a scalar stay intact.
  const pairContentEnd = Math.max(pair.key.range[1], pair.value?.range?.[1] ?? pair.key.range[1]);
  let pairLineEnd = pairContentEnd;
  if (pairLineEnd === pairLineStart || body[pairLineEnd - 1] !== "\n") {
    const nextNl = body.indexOf("\n", pairLineEnd);
    pairLineEnd = nextNl === -1 ? body.length : nextNl + 1;
  }

  const nextBody = body.slice(0, pairLineStart) + body.slice(pairLineEnd);
  return reassembleSplicedFrontmatter(analyzed.fence, nextBody);
}

function applyAddField(
  raw: string,
  analyzed: Extract<AnalyzedFrontmatter, { ok: true }>,
  mutation: Extract<FrontmatterMutation, { type: "add-field" }>,
): string {
  const { key, kind, value } = mutation;
  if (
    key.trim().length === 0 ||
    /[\r\n]/u.test(key) ||
    key === "<<" ||
    analyzed.allTopLevelStringKeys.has(key)
  ) {
    return raw;
  }

  const encodedKey = needsYamlQuoting(key, { inSeq: true }) ? JSON.stringify(key) : key;
  const encodedValue = encodeAddedFieldValue(kind, value);
  if (encodedValue === null) return raw;

  const pairText = encodedValue.length === 0 ? `${encodedKey}:` : `${encodedKey}: ${encodedValue}`;
  const line = `${analyzed.rootIndent}${pairText}`;
  const { body, newline } = analyzed.fence;
  const nextBody =
    body.length === 0
      ? `${line}${newline}`
      : body.endsWith("\n")
        ? `${body}${line}${newline}`
        : `${body}${newline}${line}${newline}`;

  return reassembleSplicedFrontmatter(analyzed.fence, nextBody);
}

function encodeAddedFieldValue(
  kind: "text" | "number" | "date" | "boolean" | "tags",
  value: string | number | boolean | readonly string[],
): string | null {
  switch (kind) {
    case "boolean": {
      if (typeof value !== "boolean") return null;
      return value ? "true" : "false";
    }
    case "number": {
      const numeric = typeof value === "number" ? value : Number(value);
      if (typeof value === "string" && value.trim().length === 0) return "";
      if (!Number.isFinite(numeric)) return null;
      return String(numeric);
    }
    case "tags": {
      if (!Array.isArray(value)) return null;
      if (value.some((item) => typeof item !== "string" || /[\r\n]/u.test(item))) return null;
      const formatted = value.map((item) =>
        formatStringScalar(item, "plain", { inFlowSeq: true, inSeq: true }),
      );
      return `[${formatted.join(", ")}]`;
    }
    case "date": {
      if (typeof value !== "string" || /[\r\n]/u.test(value)) return null;
      if (value.length === 0) return "";
      return formatStringScalar(value, "plain", { allowDate: true });
    }
    case "text": {
      if (typeof value !== "string" || /[\r\n]/u.test(value)) return null;
      if (value.length === 0) return "";
      return formatStringScalar(value, "plain", {});
    }
  }
}
