import { describe, expect, it } from "vite-plus/test";

import {
  evaluateProtectedRanges,
  guardProtectedRanges,
  repairProtectedRanges,
} from "../MarkdownProtectedRangeGuard.ts";
import { markdownSample } from "../MarkdownSamples.ts";
import { parseMarkdownSource } from "../MarkdownSourceMap.ts";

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

  it("rejects a duplicated same-name controlled block", () => {
    const source = markdownSample("agents-controlled").markdown;
    const start = source.indexOf("<!-- AGENTS:START -->");
    const end = source.indexOf("<!-- AGENTS:END -->") + "<!-- AGENTS:END -->".length;
    const block = source.slice(start, end);
    const current = `${source}\n${block}\n`;

    expect(guardProtectedRanges(base(), current)).toBe(false);
  });
});

describe("repairProtectedRanges", () => {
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
});
