import { describe, expect, it } from "vite-plus/test";

import {
  applyFrontmatterMutation,
  classifyFrontmatterLinkSubtype,
  createInitialFrontmatter,
  hasInteriorFrontmatterFenceMarker,
  isValidCalendarDate,
  parseFrontmatter,
  replaceFrontmatterBody,
} from "../FrontmatterCodec";
import { markdownSample } from "../MarkdownSamples";
import { parseMarkdownSource } from "../MarkdownSourceMap";

function sampleFrontmatterRaw(): string {
  const doc = parseMarkdownSource(markdownSample("yaml-frontmatter").markdown);
  const block = doc.blocks.find((entry) => entry.kind === "frontmatter");
  if (!block) throw new Error("yaml-frontmatter sample missing frontmatter block");
  return block.raw;
}

describe("FrontmatterCodec", () => {
  it("FM-01: parses yaml-frontmatter benchmark sample read-only with exact AST field order and types", () => {
    const raw = sampleFrontmatterRaw();
    const parsed = parseFrontmatter(raw);

    expect(parsed.mode).toBe("table");
    if (parsed.mode !== "table") return;

    expect(parsed.openFence).toBe("---");
    expect(parsed.closeFence).toBe("---");
    expect(parsed.newline).toBe("\n");
    expect(parsed.fields).toHaveLength(4);
    expect(parsed.fields[0]).toMatchObject({
      key: "title",
      index: 0,
      kind: "text",
      value: "发布计划",
      quoteStyle: "plain",
    });
    expect(parsed.fields[1]).toMatchObject({
      key: "owner",
      index: 1,
      kind: "text",
      value: "linx",
      quoteStyle: "plain",
    });
    expect(parsed.fields[2]).toMatchObject({
      key: "stages",
      index: 2,
      kind: "tags",
      value: ["spike", "build"],
      seqStyle: "block",
      seqIndent: "  ",
    });
    expect(parsed.fields[3]).toMatchObject({
      key: "tags",
      index: 3,
      kind: "tags",
      value: ["docs", "canvas"],
      seqStyle: "flow",
    });
  });

  it("FM-02: mutates one scalar while keeping sibling lines and comments 100% byte-identical", () => {
    const raw = sampleFrontmatterRaw();
    const next = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "owner",
      value: "amelia",
    });

    const beforeLines = raw.split("\n");
    const afterLines = next.split("\n");
    expect(afterLines).toHaveLength(beforeLines.length);
    expect(afterLines[0]).toBe(beforeLines[0]);
    expect(afterLines[1]).toBe(beforeLines[1]);
    expect(afterLines[2]).toBe("owner: amelia");
    expect(afterLines.slice(3)).toEqual(beforeLines.slice(3));
  });

  it("FM-03: updates a scalar with an inline comment without touching the comment or spacing", () => {
    const raw = sampleFrontmatterRaw();
    const next = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "title",
      value: "新计划",
    });

    const lines = next.split("\n");
    expect(lines[1]).toBe("title: 新计划 # 保留行内注释");
    expect(lines.slice(2)).toEqual(raw.split("\n").slice(2));
  });

  it("FM-04: fills empty values with dual-side space guards and preserves inline comments when clearing", () => {
    const raw = [
      "---",
      "empty_val:",
      "empty_comment: # note",
      "filled_comment: hello # keep",
      "filled_plain: world",
      "---",
    ].join("\n");

    const step1 = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "empty_val",
      value: "hello",
    });
    expect(step1.split("\n")[1]).toBe("empty_val: hello");

    const step2 = applyFrontmatterMutation(step1, {
      type: "set-scalar",
      key: "empty_comment",
      value: "hello",
    });
    expect(step2.split("\n")[2]).toBe("empty_comment: hello # note");

    const step3 = applyFrontmatterMutation(step2, {
      type: "set-scalar",
      key: "filled_comment",
      value: "",
    });
    expect(step3.split("\n")[3]).toBe("filled_comment: # keep");

    const step4 = applyFrontmatterMutation(step3, {
      type: "set-scalar",
      key: "filled_plain",
      value: null,
    });
    expect(step4.split("\n")[4]).toBe("filled_plain:");
  });

  it("FM-05: edits and clears flow sequences while quoting special items and keeping siblings intact", () => {
    const raw = ["---", "title: keep # c", "tags: [docs, canvas]", "owner: linx", "---"].join("\n");

    const updated = applyFrontmatterMutation(raw, {
      type: "set-tags",
      key: "tags",
      items: ["docs", "a, b", "true", "x: y"],
    });
    expect(updated).toBe(
      ["---", "title: keep # c", 'tags: [docs, "a, b", "true", "x: y"]', "owner: linx", "---"].join(
        "\n",
      ),
    );
    const reparsed = parseFrontmatter(updated);
    expect(reparsed.mode).toBe("table");
    if (reparsed.mode === "table") {
      expect(reparsed.fields[1]?.value).toEqual(["docs", "a, b", "true", "x: y"]);
    }

    const cleared = applyFrontmatterMutation(updated, {
      type: "set-tags",
      key: "tags",
      items: [],
    });
    expect(cleared).toBe(["---", "title: keep # c", "tags: []", "owner: linx", "---"].join("\n"));
  });

  it("FM-06: edits and clears block sequences with custom indentation and key-line comments", () => {
    const raw = ["---", "stages: # keep", "    - spike", "    - build", "owner: linx", "---"].join(
      "\n",
    );

    const updated = applyFrontmatterMutation(raw, {
      type: "set-tags",
      key: "stages",
      items: ["spike", "review", "123", "a # b"],
    });
    expect(updated).toBe(
      [
        "---",
        "stages: # keep",
        "    - spike",
        "    - review",
        '    - "123"',
        '    - "a # b"',
        "owner: linx",
        "---",
      ].join("\n"),
    );

    const cleared = applyFrontmatterMutation(updated, {
      type: "set-tags",
      key: "stages",
      items: [],
    });
    expect(cleared).toBe(["---", "stages: [] # keep", "owner: linx", "---"].join("\n"));

    const crlfRaw = ["---", "stages: # keep", "    - spike", "owner: linx", "---"].join("\r\n");
    const crlfUpdated = applyFrontmatterMutation(crlfRaw, {
      type: "set-tags",
      key: "stages",
      items: ["spike", "ship"],
    });
    expect(crlfUpdated).toBe(
      ["---", "stages: # keep", "    - spike", "    - ship", "owner: linx", "---"].join("\r\n"),
    );
  });

  it("FM-07: preserves quote styles, enforces quoting guard, and maps scalar types & link subtypes", () => {
    const raw = [
      "---",
      'version: "1.1"',
      "single: 'abc'",
      "plain: hello",
      "date_plain: 2026-12-03",
      'date_quoted: "2026-12-03"',
      "published: false",
      "count: 3",
      "homepage: https://example.com/docs",
      'wiki: "[[架构设计|Design]]"',
      "rel: ./docs/spec.md",
      "---",
    ].join("\n");

    const parsed = parseFrontmatter(raw);
    expect(parsed.mode).toBe("table");
    if (parsed.mode === "table") {
      expect(parsed.fields.find((f) => f.key === "date_plain")).toMatchObject({
        kind: "date",
        quoteStyle: "plain",
      });
      expect(parsed.fields.find((f) => f.key === "date_quoted")).toMatchObject({
        kind: "date",
        quoteStyle: "double",
      });
      expect(parsed.fields.find((f) => f.key === "published")).toMatchObject({
        kind: "boolean",
        value: false,
      });
      expect(parsed.fields.find((f) => f.key === "count")).toMatchObject({
        kind: "number",
        value: 3,
      });
      expect(parsed.fields.find((f) => f.key === "homepage")).toMatchObject({
        kind: "link",
        linkSubtype: "url",
      });
      expect(parsed.fields.find((f) => f.key === "wiki")).toMatchObject({
        kind: "link",
        linkSubtype: "wikilink",
      });
      expect(parsed.fields.find((f) => f.key === "rel")).toMatchObject({
        kind: "link",
        linkSubtype: "path",
      });
    }

    let next = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "version",
      value: "1.2",
    });
    expect(next).toContain('version: "1.2"');

    next = applyFrontmatterMutation(next, {
      type: "set-scalar",
      key: "single",
      value: "it's ok",
    });
    expect(next).toContain("single: 'it''s ok'");

    // Control characters inside single-quoted scalars degrade safely to double quotes.
    next = applyFrontmatterMutation(next, {
      type: "set-scalar",
      key: "single",
      value: "tab\there",
    });
    expect(next).toContain('single: "tab\\there"');

    for (const ambiguous of ["true", "123", "a: b", "foo # bar", " null ", "-item", "[x]"]) {
      const guarded = applyFrontmatterMutation(raw, {
        type: "set-scalar",
        key: "plain",
        value: ambiguous,
      });
      const reparsed = parseFrontmatter(guarded);
      expect(reparsed.mode).toBe("table");
      if (reparsed.mode === "table") {
        expect(reparsed.fields.find((f) => f.key === "plain")).toMatchObject({
          kind: "text",
          value: ambiguous,
        });
      }
    }

    next = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "date_plain",
      value: "2026-12-04",
    });
    expect(next).toContain("date_plain: 2026-12-04\n");

    next = applyFrontmatterMutation(next, {
      type: "set-scalar",
      key: "date_quoted",
      value: "2026-12-04",
    });
    expect(next).toContain('date_quoted: "2026-12-04"\n');

    next = applyFrontmatterMutation(next, {
      type: "set-scalar",
      key: "published",
      value: true,
    });
    expect(next).toContain("published: true\n");

    next = applyFrontmatterMutation(next, {
      type: "set-scalar",
      key: "count",
      value: 42.5,
    });
    expect(next).toContain("count: 42.5\n");

    // Non-finite numbers are ignored safely.
    expect(
      applyFrontmatterMutation(next, {
        type: "set-scalar",
        key: "count",
        value: Number.POSITIVE_INFINITY,
      }),
    ).toBe(next);
  });

  it("FM-08: deletes non-empty, commented, empty, and final fields without eating sibling rows", () => {
    const raw = [
      "---",
      "# top comment",
      "title: 发布计划 # keep",
      "empty_val:",
      "owner: linx",
      "---",
    ].join("\n");

    const step1 = applyFrontmatterMutation(raw, { type: "delete-field", key: "title" });
    expect(step1).toBe(["---", "# top comment", "empty_val:", "owner: linx", "---"].join("\n"));

    const step2 = applyFrontmatterMutation(step1, { type: "delete-field", key: "empty_val" });
    expect(step2).toBe(["---", "# top comment", "owner: linx", "---"].join("\n"));

    const step3 = applyFrontmatterMutation(step2, { type: "delete-field", key: "owner" });
    expect(step3).toBe(["---", "# top comment", "---"].join("\n"));

    const single = ["---", "only: 1", "---"].join("\n");
    expect(applyFrontmatterMutation(single, { type: "delete-field", key: "only" })).toBe(
      "---\n---",
    );

    const crlfSingle = ["---", "only: 1", "---"].join("\r\n");
    expect(applyFrontmatterMutation(crlfSingle, { type: "delete-field", key: "only" })).toBe(
      "---\r\n---",
    );

    expect(applyFrontmatterMutation(raw, { type: "delete-field", key: "missing" })).toBe(raw);
  });

  it("FM-09: adds fields to empty and comment-only blocks, rejects invalid/duplicate keys, and keeps CRLF", () => {
    const empty = "---\n---";
    const addedEmpty = applyFrontmatterMutation(empty, {
      type: "add-field",
      key: "status",
      kind: "text",
      value: "draft",
    });
    expect(addedEmpty).toBe("---\nstatus: draft\n---");

    const commentOnly = "---\n# pure comment\n---";
    const addedAfterComment = applyFrontmatterMutation(commentOnly, {
      type: "add-field",
      key: "priority",
      kind: "number",
      value: 2,
    });
    expect(addedAfterComment).toBe("---\n# pure comment\npriority: 2\n---");

    expect(
      applyFrontmatterMutation(addedAfterComment, {
        type: "add-field",
        key: "priority",
        kind: "number",
        value: 9,
      }),
    ).toBe(addedAfterComment);
    expect(
      applyFrontmatterMutation(addedAfterComment, {
        type: "add-field",
        key: "   ",
        kind: "text",
        value: "x",
      }),
    ).toBe(addedAfterComment);
    expect(
      applyFrontmatterMutation(addedAfterComment, {
        type: "add-field",
        key: "a\nb",
        kind: "text",
        value: "x",
      }),
    ).toBe(addedAfterComment);

    const crlf = "---\r\ntitle: crlf\r\n---";
    const addedCrlf = applyFrontmatterMutation(crlf, {
      type: "add-field",
      key: "tags",
      kind: "tags",
      value: ["a", "true"],
    });
    expect(addedCrlf).toBe('---\r\ntitle: crlf\r\ntags: [a, "true"]\r\n---');
    expect(addedCrlf.replaceAll("\r\n", "")).not.toContain("\n");

    expect(createInitialFrontmatter([{ key: "title", value: "a: b" }], "\r\n")).toBe(
      '---\r\ntitle: "a: b"\r\n---',
    );
    expect(createInitialFrontmatter([], "\n")).toBe("---\n---");
  });

  it("FM-10: locks unsafe frontmatter blocks and prevents fence injection on body replacement", () => {
    const lockedCases: Array<[string, string]> = [
      ["---\n[unclosed\n---", "syntax-error"],
      ["---\n{a: 1, b: 2}\n---", "flow-map-root"],
      ["---\na: 1\n...", "invalid-fence"],
      ["not-a-fence", "invalid-fence"],
      ["---\na: 1\na: 2\n---", "duplicate-key"],
      ["---\na: &ref 1\nb: *ref\n---", "unsupported-yaml-feature"],
      ["---\n<<: *base\n---", "unsupported-yaml-feature"],
      ["---\na: !custom foo\n---", "unsupported-yaml-feature"],
      ["---\n- item\n---", "non-map-root"],
      ["---\njust a scalar\n---", "non-map-root"],
      ["---\na: 1\n---\nb: 2\n---", "unsupported-yaml-feature"],
      ["---\na: 1\n...\nb: 2\n---", "unsupported-yaml-feature"],
    ];

    for (const [raw, expectedReason] of lockedCases) {
      const parsed = parseFrontmatter(raw);
      expect(parsed.mode).toBe("yaml-locked");
      if (parsed.mode === "yaml-locked") {
        expect(parsed.reason).toBe(expectedReason);
      }
      expect(
        applyFrontmatterMutation(raw, { type: "set-scalar", key: "a", value: "changed" }),
      ).toBe(raw);
    }

    const crlfRaw = "---\r\na: 1\r\n---";
    expect(replaceFrontmatterBody(crlfRaw, "a: 2\n---\nb: 3\n")).toEqual({
      ok: false,
      reason: "fence-injection",
    });
    expect(replaceFrontmatterBody(crlfRaw, "a: 2\n...\n")).toEqual({
      ok: false,
      reason: "fence-injection",
    });
    expect(replaceFrontmatterBody("---\na: 1\n...", "a: 2\n")).toEqual({
      ok: false,
      reason: "invalid-fence",
    });
    expect(replaceFrontmatterBody(crlfRaw, "a: 2\nb: 3")).toEqual({
      ok: true,
      raw: "---\r\na: 2\r\nb: 3\r\n---",
    });
  });

  it("FM-11: degrades complex rows to kind='complex' and preserves their exact bytes when siblings change", () => {
    const complexRows = [
      "nested:\n  a: 1\n  b: 2",
      "nums: [1, 2, 3]",
      "objs:\n  - a: 1",
      "item_comment:\n  - one # inline\n  - two",
      "inner_comment:\n  # inner\n  - one",
      "spaced_seq:\n  - one\n\n  - two",
      "literal: |\n  line 1\n  line 2",
      "folded: >\n  line 1\n  line 2",
      "folded_plain: hello\n  world",
      'folded_quoted: "hello\n  world"',
      "inf_num: .inf",
      "nan_num: .nan",
      "? explicit\n: value",
    ];
    const raw = ["---", "owner: linx", ...complexRows, "status: draft", "---"].join("\n");
    const parsed = parseFrontmatter(raw);
    expect(parsed.mode).toBe("table");
    if (parsed.mode !== "table") return;

    const byKey = new Map(parsed.fields.map((field) => [field.key, field]));
    expect(byKey.get("owner")?.kind).toBe("text");
    expect(byKey.get("status")?.kind).toBe("text");
    expect(byKey.get("nested")?.complexReason).toBe("nested-map");
    expect(byKey.get("nums")?.complexReason).toBe("complex-seq");
    expect(byKey.get("objs")?.complexReason).toBe("complex-seq");
    expect(byKey.get("item_comment")?.complexReason).toBe("commented-seq");
    expect(byKey.get("inner_comment")?.complexReason).toBe("commented-seq");
    expect(byKey.get("spaced_seq")?.complexReason).toBe("spaced-seq");
    expect(byKey.get("literal")?.complexReason).toBe("multiline-scalar");
    expect(byKey.get("folded")?.complexReason).toBe("multiline-scalar");
    expect(byKey.get("folded_plain")?.complexReason).toBe("multiline-scalar");
    expect(byKey.get("folded_quoted")?.complexReason).toBe("multiline-scalar");
    expect(byKey.get("inf_num")?.complexReason).toBe("non-finite-number");
    expect(byKey.get("nan_num")?.complexReason).toBe("non-finite-number");
    expect(byKey.get("explicit")?.complexReason).toBe("complex-key");

    const updated = applyFrontmatterMutation(raw, {
      type: "set-scalar",
      key: "owner",
      value: "amelia",
    });
    expect(updated).toBe(
      ["---", "owner: amelia", ...complexRows, "status: draft", "---"].join("\n"),
    );

    // Mutating a complex field directly is a strict no-op.
    expect(
      applyFrontmatterMutation(updated, {
        type: "set-scalar",
        key: "literal",
        value: "overwrite",
      }),
    ).toBe(updated);

    // Deleting a complex field is also a strict no-op.
    expect(applyFrontmatterMutation(updated, { type: "delete-field", key: "nested" })).toBe(
      updated,
    );
  });

  it("FM-12: handles indented root maps, zero-indent sequences, explicit duplicates, lossy numbers, invalid dates, built-in tags, mixed endings, and large maps", () => {
    // 1. Indented root mapping derives its prefix for added properties.
    const indented = ["---", "  a: b", "---"].join("\n");
    const addedIndented = applyFrontmatterMutation(indented, {
      type: "add-field",
      key: "c",
      kind: "text",
      value: "d",
    });
    expect(addedIndented).toBe(["---", "  a: b", "  c: d", "---"].join("\n"));
    expect(parseFrontmatter(addedIndented).mode).toBe("table");

    // 2. Duplicate detection catches explicit keys and nested mappings, and blocks add-field on explicit keys.
    expect(parseFrontmatter("---\n? title\n: explicit\ntitle: implicit\n---")).toMatchObject({
      mode: "yaml-locked",
      reason: "duplicate-key",
    });
    expect(parseFrontmatter("---\nmeta:\n  x: 1\n  x: 2\n---")).toMatchObject({
      mode: "yaml-locked",
      reason: "duplicate-key",
    });
    const onlyExplicit = "---\n? title\n: explicit\n---";
    expect(
      applyFrontmatterMutation(onlyExplicit, {
        type: "add-field",
        key: "title",
        kind: "text",
        value: "dup",
      }),
    ).toBe(onlyExplicit);

    // 3. Mixed LF/CRLF untouched sibling line endings remain byte-identical on table edits.
    const mixedRaw = "---\nown: linx\nnested:\r\n  x: 1\r\n---";
    expect(
      applyFrontmatterMutation(mixedRaw, { type: "set-scalar", key: "own", value: "amelia" }),
    ).toBe("---\nown: amelia\nnested:\r\n  x: 1\r\n---");

    // 4. Zero-indent block sequences preserve `""`, while blank-spaced, flow-commented, and newline items degrade.
    const zeroIndent = ["---", "tags:", "- alpha", "- beta", "---"].join("\n");
    const zeroParsed = parseFrontmatter(zeroIndent);
    expect(zeroParsed.mode).toBe("table");
    if (zeroParsed.mode === "table") {
      expect(zeroParsed.fields[0]).toMatchObject({ seqStyle: "block", seqIndent: "" });
    }
    expect(
      applyFrontmatterMutation(zeroIndent, {
        type: "set-tags",
        key: "tags",
        items: ["alpha", "beta", "gamma"],
      }),
    ).toBe(["---", "tags:", "- alpha", "- beta", "- gamma", "---"].join("\n"));

    const spacedFirstSeq = parseFrontmatter("---\ntags:\n\n  - a\n  - b\n---");
    expect(spacedFirstSeq.mode).toBe("table");
    if (spacedFirstSeq.mode === "table") {
      expect(spacedFirstSeq.fields[0]).toMatchObject({
        kind: "complex",
        complexReason: "spaced-seq",
      });
    }
    const commentedFlowSeq = parseFrontmatter("---\ntags: [a, b] # note\n---");
    expect(commentedFlowSeq.mode).toBe("table");
    if (commentedFlowSeq.mode === "table") {
      expect(commentedFlowSeq.fields[0]).toMatchObject({
        kind: "complex",
        complexReason: "commented-seq",
      });
    }
    const decodedNewlineSeq = parseFrontmatter('---\ntags:\n  - "a\\nb"\n---');
    expect(decodedNewlineSeq.mode).toBe("table");
    if (decodedNewlineSeq.mode === "table") {
      expect(decodedNewlineSeq.fields[0]).toMatchObject({
        kind: "complex",
        complexReason: "complex-seq",
      });
    }

    // 5. Equivalent numeric edits no-op, unsafe/underflowing numbers degrade, and invalid calendar dates stay text.
    const hexRaw = "---\ncount: 0x10\nbig: 9007199254740993\ntiny: 1e-400\n---";
    expect(applyFrontmatterMutation(hexRaw, { type: "set-scalar", key: "count", value: 16 })).toBe(
      hexRaw,
    );
    const numParsed = parseFrontmatter(hexRaw);
    expect(numParsed.mode).toBe("table");
    if (numParsed.mode === "table") {
      expect(numParsed.fields[0]).toMatchObject({ kind: "number", value: 16 });
      expect(numParsed.fields[1]).toMatchObject({
        kind: "complex",
        complexReason: "non-finite-number",
      });
      expect(numParsed.fields[2]).toMatchObject({
        kind: "complex",
        complexReason: "non-finite-number",
      });
    }

    expect(isValidCalendarDate("2024-02-29")).toBe(true);
    expect(isValidCalendarDate("2025-02-29")).toBe(false);
    const dateParsed = parseFrontmatter("---\nbad_date: 2025-02-29\ngood_date: 2024-02-29\n---");
    expect(dateParsed.mode).toBe("table");
    if (dateParsed.mode === "table") {
      expect(dateParsed.fields[0]?.kind).toBe("text");
      expect(dateParsed.fields[1]?.kind).toBe("date");
    }

    // 6. Delete preserves standalone indented comments below a scalar.
    const standaloneCommentRaw = "---\na: 1\n  # standalone comment\nb: 2\n---";
    expect(applyFrontmatterMutation(standaloneCommentRaw, { type: "delete-field", key: "a" })).toBe(
      "---\n  # standalone comment\nb: 2\n---",
    );

    // 7. Standard !!str core tag edits safely, bare workspace paths link, and fence marker helper detects splits.
    const taggedRaw = "---\ntitle: !!str 4\nforced_int: !!int 9\n---";
    const taggedParsed = parseFrontmatter(taggedRaw);
    expect(taggedParsed.mode).toBe("table");
    if (taggedParsed.mode === "table") {
      expect(taggedParsed.fields[0]).toMatchObject({ kind: "text", value: "4" });
      expect(taggedParsed.fields[1]?.kind).toBe("complex");
    }
    expect(
      applyFrontmatterMutation(taggedRaw, { type: "set-scalar", key: "title", value: "5" }),
    ).toBe('---\ntitle: !!str "5"\nforced_int: !!int 9\n---');

    expect(classifyFrontmatterLinkSubtype("README.md")).toBe("path");
    expect(classifyFrontmatterLinkSubtype("spec.md#intro")).toBe("path");
    expect(classifyFrontmatterLinkSubtype("1.1")).toBeUndefined();
    expect(hasInteriorFrontmatterFenceMarker("---\na: 1\n---\nb: 2\n---")).toBe(true);
    expect(hasInteriorFrontmatterFenceMarker("---\na: 1\n---")).toBe(false);

    // 8. Large mapping parses cleanly with single-pass line index and exact line spans.
    const lines = Array.from({ length: 2500 }, (_, i) => `k${i}: v${i}`);
    const largeRaw = `---\n${lines.join("\n")}\n---`;
    const largeParsed = parseFrontmatter(largeRaw);
    expect(largeParsed.mode).toBe("table");
    if (largeParsed.mode === "table") {
      expect(largeParsed.fields).toHaveLength(2500);
      expect(largeParsed.fields[2499]).toMatchObject({ lineStart: 2500, lineEnd: 2500 });
    }
  });
});
