import { describe, expect, it } from "vite-plus/test";

import {
  evaluateProtectedRanges,
  guardProtectedRanges,
  repairProtectedRanges,
} from "../MarkdownProtectedRangeGuard.ts";
import { markdownSample } from "../MarkdownSamples.ts";
import { normalizeRawSourceLineEndings, parseMarkdownSource } from "../MarkdownSourceMap.ts";

const base = () => parseMarkdownSource(markdownSample("agents-controlled").markdown);

describe("evaluateProtectedRanges", () => {
  it("accepts edits outside the controlled block", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("以上约定由维护者管理。", "维护者新增的说明。");

    expect(guardProtectedRanges(base(), current)).toBe(true);
    expect(evaluateProtectedRanges(base(), current).violations).toEqual([]);
  });

  it("reports content edited inside the controlled block", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("- 使用中文回复", "- 使用英文回复");
    const result = evaluateProtectedRanges(base(), current);

    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]?.name).toBe("AGENTS");
    expect(result.violations[0]?.status).toBe("modified");
    expect(result.violations[0]?.currentStatus).toBe("protected");
  });

  it("reports a damaged END marker", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("<!-- AGENTS:END -->", "<!-- AGENTS:END --> 尾巴");
    const result = evaluateProtectedRanges(base(), current);

    expect(result.ok).toBe(false);
    expect(result.violations[0]?.status).toBe("modified");
  });

  it("reports a deleted END marker", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("<!-- AGENTS:END -->\n", "");
    const result = evaluateProtectedRanges(base(), current);

    expect(result.ok).toBe(false);
    expect(result.violations[0]?.status).toBe("modified");
  });

  it("rejects text placed before the START marker on its line", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("<!-- AGENTS:START -->", "前缀 <!-- AGENTS:START -->");

    expect(guardProtectedRanges(base(), current)).toBe(false);
  });

  it("rejects a controlled block swallowed by a code fence", () => {
    const source = markdownSample("agents-controlled").markdown;
    const start = source.indexOf("<!-- AGENTS:START -->");
    const end = source.indexOf("<!-- AGENTS:END -->") + "<!-- AGENTS:END -->".length;
    const current = `${source.slice(0, start)}~~~md\n${source.slice(start, end)}\n~~~${source.slice(
      end,
    )}`;

    expect(guardProtectedRanges(base(), current)).toBe(false);
  });

  it("keeps guarding a top-level block that follows an unclosed fence inside a list", () => {
    const source = [
      "* item",
      "  ```md",
      "  code",
      "<!-- AGENTS:START -->",
      "inner",
      "<!-- AGENTS:END -->",
      "",
    ].join("\n");
    const document = parseMarkdownSource(source);
    const current = source.replace("inner", "changed");

    expect(guardProtectedRanges(document, current)).toBe(false);
    expect(evaluateProtectedRanges(document, current).violations[0]?.name).toBe("AGENTS");
  });

  it("rejects a duplicated same-name controlled block", () => {
    const source = markdownSample("agents-controlled").markdown;
    const start = source.indexOf("<!-- AGENTS:START -->");
    const end = source.indexOf("<!-- AGENTS:END -->") + "<!-- AGENTS:END -->".length;
    const block = source.slice(start, end);
    const current = `${source}\n${block}\n`;

    expect(guardProtectedRanges(base(), current)).toBe(false);
  });

  it("accepts byte-identical nested controlled markers", () => {
    const source = [
      "<!-- OUTER:START -->",
      "<!-- INNER:START -->",
      "inner",
      "<!-- INNER:END -->",
      "<!-- OUTER:END -->",
      "",
    ].join("\n");

    expect(guardProtectedRanges(parseMarkdownSource(source), source)).toBe(true);
  });

  it("keeps a CRLF controlled block intact while normalizing an LF document", () => {
    const source =
      "# Doc\n\nBody\n\n<!-- AGENTS:START -->\r\ninner\r\n<!-- AGENTS:END -->\n\nTail\n";
    const document = parseMarkdownSource(source);
    const raw = source.replace(/\r\n/gu, "\n").replace("Tail", "Tail edited");

    const next = normalizeRawSourceLineEndings(document, raw);

    expect(next).toBe(
      "# Doc\n\nBody\n\n<!-- AGENTS:START -->\r\ninner\r\n<!-- AGENTS:END -->\n\nTail edited\n",
    );
    expect(guardProtectedRanges(document, next)).toBe(true);
  });

  it("restores only the real block when a code fence holds the same bytes", () => {
    const blockLf = "<!-- AGENTS:START -->\ninner\n<!-- AGENTS:END -->";
    const source = [
      "# Doc",
      "",
      "~~~md",
      blockLf,
      "~~~",
      "",
      "<!-- AGENTS:START -->\r\ninner\r\n<!-- AGENTS:END -->",
      "",
      "Tail",
      "",
    ].join("\n");
    const document = parseMarkdownSource(source);
    const raw = source.replace(/\r\n/gu, "\n").replace("Tail", "Tail edited");

    const next = normalizeRawSourceLineEndings(document, raw);

    // The fenced sample is ordinary code, not the controlled block: it keeps its
    // LF bytes instead of inheriting the block's CRLF.
    expect(next).toContain(`~~~md\n${blockLf}\n~~~`);
    expect(next).toContain("<!-- AGENTS:START -->\r\ninner\r\n<!-- AGENTS:END -->\n");
    expect(guardProtectedRanges(document, next)).toBe(true);
  });
});

describe("repairProtectedRanges", () => {
  it.each([true, false])(
    "ignores fenced example markers when the real END is joined: %s",
    (joined) => {
      const example = [
        "~~~md",
        "<!-- DOC:START -->",
        "example",
        "<!-- DOC:END -->",
        "~~~",
        "",
      ].join("\n");
      const source = example + "\n<!-- DOC:START -->\ncontrolled\n<!-- DOC:END -->\n\nbody\n";
      const current = source.replace(
        "controlled\n<!-- DOC:END -->\n\nbody",
        joined ? "controlled\n<!-- DOC:END --> body" : "controlled\nbody",
      );
      expect(repairProtectedRanges(parseMarkdownSource(source), current)).toEqual(
        joined
          ? { text: current, repaired: [], unresolved: ["DOC"] }
          : { text: source.replace("\n\nbody", "\nbody"), repaired: ["DOC"], unresolved: [] },
      );
    },
  );

  it("rolls back a repairable block when a later block is unresolved", () => {
    const source =
      "<!-- FIRST:START -->\none\n<!-- FIRST:END -->\n\n" +
      "<!-- SECOND:START -->\ntwo\n<!-- SECOND:END -->\n\nbody\n";
    const current = source.replace("one\n", "edited\n").replace("-->\n\nbody", "--> body");
    expect(repairProtectedRanges(parseMarkdownSource(source), current)).toEqual({
      text: current,
      repaired: [],
      unresolved: ["SECOND"],
    });
  });

  it.each(["", "controlled\n"])(
    "leaves the draft untouched when END moves past body text with retained inner text %j",
    (inner) => {
      const source = "<!-- DOC:START -->\ncontrolled\n<!-- DOC:END -->\n\nBody text.\n";
      const draft = `<!-- DOC:START -->\n${inner}Body text.\n<!-- DOC:END -->\n`;
      expect(repairProtectedRanges(parseMarkdownSource(source), draft)).toEqual({
        text: draft,
        repaired: [],
        unresolved: ["DOC"],
      });
    },
  );

  it("leaves the draft untouched when END moves past an edited outside line while an inner line is deleted", () => {
    const source = [
      "<!-- managed:START -->",
      "managed A",
      "managed B",
      "<!-- managed:END -->",
      "outside old",
      "tail",
      "",
    ].join("\n");
    const draft = [
      "<!-- managed:START -->",
      "managed A",
      "outside revised",
      "<!-- managed:END -->",
      "tail",
      "",
    ].join("\n");

    expect(repairProtectedRanges(parseMarkdownSource(source), draft)).toEqual({
      text: draft,
      repaired: [],
      unresolved: ["managed"],
    });
  });

  it("leaves the draft untouched when END moves past an edited line duplicated right after it", () => {
    const source = [
      "<!-- managed:START -->",
      "managed A",
      "managed B",
      "<!-- managed:END -->",
      "same",
      "same",
      "",
    ].join("\n");
    const draft = [
      "<!-- managed:START -->",
      "managed A",
      "same edited",
      "<!-- managed:END -->",
      "same",
      "",
    ].join("\n");

    expect(repairProtectedRanges(parseMarkdownSource(source), draft)).toEqual({
      text: draft,
      repaired: [],
      unresolved: ["managed"],
    });
  });

  it("leaves the draft untouched when START moves before an edited outside line while an inner line is deleted", () => {
    const source = [
      "lead",
      "outside old",
      "<!-- managed:START -->",
      "managed A",
      "managed B",
      "<!-- managed:END -->",
      "",
    ].join("\n");
    const draft = [
      "lead",
      "<!-- managed:START -->",
      "outside revised",
      "managed B",
      "<!-- managed:END -->",
      "",
    ].join("\n");

    expect(repairProtectedRanges(parseMarkdownSource(source), draft)).toEqual({
      text: draft,
      repaired: [],
      unresolved: ["managed"],
    });
  });

  it("restores an edited block while keeping edits outside it", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("# 项目说明", "# 项目说明（已改）")
      .replace("- 使用中文回复", "- 使用英文回复")
      .replace("以上约定由维护者管理。", "以上约定已更新。");
    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual(["AGENTS"]);
    expect(repaired.unresolved).toEqual([]);
    expect(repaired.text).toContain("# 项目说明（已改）");
    expect(repaired.text).toContain("以上约定已更新。");
    expect(repaired.text).toContain("- 使用中文回复");
    expect(repaired.text).not.toContain("- 使用英文回复");
    expect(guardProtectedRanges(base(), repaired.text)).toBe(true);
  });

  it("restores a damaged boundary line without duplicating the block", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("<!-- AGENTS:START -->", "<!-- AGENTS:START --> 被改坏")
      .replace("以上约定由维护者管理。", "以上约定已更新。");
    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual(["AGENTS"]);
    expect(repaired.text).toContain("以上约定已更新。");
    expect(repaired.text).not.toContain("被改坏");
    expect(repaired.text.match(/<!-- AGENTS:START -->/gu)).toHaveLength(1);
    expect(guardProtectedRanges(base(), repaired.text)).toBe(true);
  });

  it("restores a deleted END marker up to the first surviving following line", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("<!-- AGENTS:END -->\n", "")
      .replace("以上约定由维护者管理。", "以上约定已更新。");
    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual(["AGENTS"]);
    expect(repaired.text).toContain("<!-- AGENTS:END -->");
    expect(repaired.text).toContain("以上约定已更新。");
    expect(guardProtectedRanges(base(), repaired.text)).toBe(true);
  });

  it("keeps edits written after a block whose END marker was deleted", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("<!-- AGENTS:END -->\n", "")
      .replace("以上约定由维护者管理。", "用户新增的一行。\n\n以上约定已更新。");
    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual(["AGENTS"]);
    expect(repaired.unresolved).toEqual([]);
    expect(repaired.text).toContain("用户新增的一行。");
    expect(repaired.text).toContain("以上约定已更新。");
    // The restored END marker owns its line; it must not merge with the next line.
    expect(repaired.text).toContain("<!-- AGENTS:END -->\n");
    expect(repaired.text).not.toContain("<!-- AGENTS:END -->用户新增");
    expect(guardProtectedRanges(base(), repaired.text)).toBe(true);
  });

  it("reports an unrecoverable tail instead of replacing later edits", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("<!-- AGENTS:END -->\n", "")
      .replace("- 使用中文回复", "- 已改写的行")
      .replace("- 修改前先读 `AGENTS.md`", "- 另一处改写");

    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
  });

  it("never searches past the surviving inner-line prefix for a missing END", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = `${source
      .replace("<!-- AGENTS:END -->\n", "")
      .replace(
        "- 修改前先读 `AGENTS.md`",
        "- 尾行已改写",
      )}独立正文段落。\n\n- 修改前先读 \`AGENTS.md\`\n`;
    const repaired = repairProtectedRanges(base(), current);

    // The tail line is gone, so the block boundary cannot be proven; nothing is
    // replaced and every byte outside the markers is kept.
    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
    expect(repaired.text).toContain("- 尾行已改写");
    expect(repaired.text).toContain("以上约定由维护者管理。");
    expect(repaired.text).toContain("独立正文段落。");
    expect(repaired.text.match(/- 修改前先读 `AGENTS\.md`/gu)).toHaveLength(1);
  });

  it("leaves an unrecoverable block untouched and reports it", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source
      .replace("<!-- AGENTS:START -->\n", "")
      .replace("<!-- AGENTS:END -->\n", "");

    const repaired = repairProtectedRanges(base(), current);

    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
  });

  it("never rewinds a missing START to an identical body line elsewhere", () => {
    const source = [
      "# Doc",
      "",
      "- 同一行正文",
      "",
      "Keep this paragraph",
      "",
      "<!-- AGENTS:START -->",
      "- 同一行正文",
      "<!-- AGENTS:END -->",
      "",
    ].join("\n");
    const document = parseMarkdownSource(source);
    const current = source
      .replace("<!-- AGENTS:START -->\n", "")
      .replace("- 同一行正文\n<!-- AGENTS:END -->", "- 已改写的行\n<!-- AGENTS:END -->");

    const repaired = repairProtectedRanges(document, current);

    // The complete inner suffix is gone, so no boundary can be proven. The earlier
    // identical body line must not be captured as the block start.
    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
    expect(repaired.text).toContain("Keep this paragraph");
    expect(repaired.text).toContain("- 同一行正文");
  });

  it("never swallows text after an END marker merged with its trailing body when START is missing", () => {
    const source = [
      "# Doc",
      "",
      "<!-- AGENTS:START -->",
      "- 块内正文",
      "<!-- AGENTS:END -->",
      "",
    ].join("\n");
    const document = parseMarkdownSource(source);
    const current = source
      .replace("<!-- AGENTS:START -->\n", "")
      .replace("<!-- AGENTS:END -->", "<!-- AGENTS:END --> trailing");

    const repaired = repairProtectedRanges(document, current);

    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
    expect(repaired.text).toContain("trailing");
  });

  it("reports an END marker sharing its line with trailing body instead of inserting a duplicate", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("<!-- AGENTS:END -->", "<!-- AGENTS:END --> 尾巴");
    const repaired = repairProtectedRanges(base(), current);

    // The trailing bytes are outside the block; replacing the boundary would delete
    // them and leave the original END marker behind as a duplicate.
    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
    expect(repaired.text.match(/<!-- AGENTS:END -->/gu)).toHaveLength(1);
    expect(repaired.text).toContain("尾巴");
  });

  it("reports a START marker sharing its line with leading body instead of deleting it", () => {
    const source = markdownSample("agents-controlled").markdown;
    const current = source.replace("<!-- AGENTS:START -->", "前缀 <!-- AGENTS:START -->");
    const repaired = repairProtectedRanges(base(), current);

    // The leading text is outside the block; a whole-line replacement would erase it.
    expect(repaired.repaired).toEqual([]);
    expect(repaired.unresolved).toEqual(["AGENTS"]);
    expect(repaired.text).toBe(current);
    expect(repaired.text).toContain("前缀");
    expect(repaired.text.match(/<!-- AGENTS:START -->/gu)).toHaveLength(1);
  });

  it("restores a missing START from its complete surviving inner suffix", () => {
    const source = [
      "# Doc",
      "",
      "- 同一行正文",
      "",
      "Keep this paragraph",
      "",
      "<!-- AGENTS:START -->",
      "- 块内正文",
      "<!-- AGENTS:END -->",
      "",
    ].join("\n");
    const document = parseMarkdownSource(source);
    const current = source.replace("<!-- AGENTS:START -->\n", "");

    const repaired = repairProtectedRanges(document, current);

    expect(repaired.repaired).toEqual(["AGENTS"]);
    expect(repaired.unresolved).toEqual([]);
    expect(repaired.text).toContain("Keep this paragraph");
    expect(repaired.text.match(/- 同一行正文/gu)).toHaveLength(1);
    expect(repaired.text.match(/<!-- AGENTS:START -->/gu)).toHaveLength(1);
    expect(guardProtectedRanges(document, repaired.text)).toBe(true);
  });
});
