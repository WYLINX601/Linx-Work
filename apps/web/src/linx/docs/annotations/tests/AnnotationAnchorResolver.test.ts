import { describe, expect, it } from "vite-plus/test";

import {
  AnnotationAnchorError,
  captureAnnotationAnchor,
  headingPathAtOffset,
  reanchorAnnotation,
  resolveAnnotationAnchor,
  resolveAnnotations,
} from "../AnnotationAnchorResolver.ts";
import type { AnnotationRecord } from "../annotationSchema.ts";

const CREATED_AT = "2026-12-01T00:00:00.000Z";

function annotation(overrides: Partial<AnnotationRecord> = {}): AnnotationRecord {
  return {
    id: "annotation-1",
    body: "Check this passage",
    headingPath: [],
    approxCharOffset: 0,
    exact: "text",
    prefix: "",
    suffix: "",
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

describe("captureAnnotationAnchor", () => {
  it("records the heading path, quote and 32-character context", () => {
    const documentText = "# Guide\n\n## Install\n\nRun the installer now.\n";
    const start = documentText.indexOf("installer");

    expect(captureAnnotationAnchor(documentText, start, start + "installer".length)).toEqual({
      headingPath: ["Guide", "Install"],
      approxCharOffset: start,
      exact: "installer",
      prefix: documentText.slice(0, start),
      suffix: " now.\n",
    });
  });

  it("clamps the context window to the stored 32 characters", () => {
    const documentText = `${"a".repeat(40)}highlight${"b".repeat(40)}`;
    const start = documentText.indexOf("highlight");

    const anchor = captureAnnotationAnchor(documentText, start, start + "highlight".length);

    expect(anchor.prefix).toBe("a".repeat(32));
    expect(anchor.suffix).toBe("b".repeat(32));
  });

  it("ignores heading-looking lines inside fenced code blocks", () => {
    const documentText = "```\n# Not a heading\n```\n\n# Real heading\n\nBody text.\n";
    const start = documentText.indexOf("Body");

    expect(captureAnnotationAnchor(documentText, start, start + 4).headingPath).toEqual([
      "Real heading",
    ]);
  });

  it("keeps offsets stable for CRLF documents", () => {
    const documentText = "# Guide\r\n\r\nInstall now.\r\n";
    const start = documentText.indexOf("Install");

    const anchor = captureAnnotationAnchor(documentText, start, start + "Install".length);

    expect(anchor.headingPath).toEqual(["Guide"]);
    expect(anchor.approxCharOffset).toBe(start);
    expect(anchor.exact).toBe("Install");
  });

  it("rejects empty, reversed, and out-of-range selections", () => {
    const documentText = "Some document text.";

    expect(() => captureAnnotationAnchor(documentText, 5, 5)).toThrow(AnnotationAnchorError);
    expect(() => captureAnnotationAnchor(documentText, 8, 2)).toThrow(/range/i);
    expect(() => captureAnnotationAnchor(documentText, -1, 2)).toThrow(/range/i);
    expect(() => captureAnnotationAnchor(documentText, 2, documentText.length + 1)).toThrow(
      /range/i,
    );
  });
});

describe("headingPathAtOffset", () => {
  it("tracks nested headings and stops at the next sibling or ancestor", () => {
    const documentText = [
      "# Guide",
      "",
      "Intro.",
      "",
      "## Install",
      "",
      "Install body.",
      "",
      "### macOS",
      "",
      "Mac body.",
      "",
      "## Usage",
      "",
      "Usage body.",
    ].join("\n");

    expect(headingPathAtOffset(documentText, documentText.indexOf("Mac body"))).toEqual([
      "Guide",
      "Install",
      "macOS",
    ]);
    expect(headingPathAtOffset(documentText, documentText.indexOf("Usage body"))).toEqual([
      "Guide",
      "Usage",
    ]);
    expect(headingPathAtOffset(documentText, 0)).toEqual(["Guide"]);
  });

  it("returns no heading path before the first heading", () => {
    expect(headingPathAtOffset("Plain intro.\n\n# Later", 3)).toEqual([]);
  });
});

describe("resolveAnnotationAnchor", () => {
  it("finds the unique full context at the 201st exact match", () => {
    const documentText = `start text stray\n${"other text end\n".repeat(199)}start text finish\n`;
    const resolution = resolveAnnotationAnchor(
      annotation({ prefix: "start ", suffix: " finish" }),
      documentText,
    );
    expect(resolution).toMatchObject({
      state: "anchored",
      strategy: "exact+context",
      startOffset: documentText.lastIndexOf("text"),
    });
  });

  it("does not auto-anchor when the candidate limit hides later matches", () => {
    const documentText = `start text stray\n${"other text end\n".repeat(1023)}start text finish\n`;
    expect(
      resolveAnnotationAnchor(annotation({ prefix: "start ", suffix: " finish" }), documentText),
    ).toMatchObject({ state: "ambiguous" });
  });

  it("anchors a quote that appears once inside the recorded heading section", () => {
    const documentText = [
      "# Guide",
      "",
      "Intro paragraph.",
      "",
      "## Install",
      "",
      "Run the installer now.",
      "",
      "## Usage",
      "",
      "Something else entirely.",
    ].join("\n");
    const start = documentText.indexOf("installer");

    expect(
      resolveAnnotationAnchor(
        annotation({
          headingPath: ["Guide", "Install"],
          approxCharOffset: start,
          exact: "installer",
          prefix: "Run the ",
          suffix: " now.",
        }),
        documentText,
      ),
    ).toEqual({
      state: "anchored",
      annotationId: "annotation-1",
      startOffset: start,
      endOffset: start + "installer".length,
      strategy: "heading",
      score: 0,
    });
  });

  it("anchors a heading-scoped quote when duplicate headings share the same text", () => {
    const documentText = [
      "# Notes",
      "",
      "First section without the quote.",
      "",
      "# Notes",
      "",
      "The unique phrase lives here.",
    ].join("\n");
    const start = documentText.indexOf("unique phrase");

    const resolution = resolveAnnotationAnchor(
      annotation({
        headingPath: ["Notes"],
        approxCharOffset: start,
        exact: "unique phrase",
        prefix: "The ",
        suffix: " lives here.",
      }),
      documentText,
    );

    expect(resolution).toMatchObject({
      state: "anchored",
      strategy: "heading",
      startOffset: start,
      endOffset: start + "unique phrase".length,
    });
  });

  it("anchors a unique full-document quote without heading context", () => {
    const documentText = "Alpha beta.\n\nGamma delta.";
    const start = documentText.indexOf("delta");

    expect(
      resolveAnnotationAnchor(
        annotation({
          approxCharOffset: start,
          exact: "delta",
          prefix: "Gamma ",
          suffix: ".",
        }),
        documentText,
      ),
    ).toEqual({
      state: "anchored",
      annotationId: "annotation-1",
      startOffset: start,
      endOffset: start + "delta".length,
      strategy: "unique-exact",
      score: 7,
    });
  });

  it("uses prefix and suffix to choose between repeated quotes", () => {
    const documentText = "alpha target text beta\ncharlie target text delta\n";
    const start = documentText.indexOf("target");

    expect(
      resolveAnnotationAnchor(
        annotation({
          approxCharOffset: start,
          exact: "target",
          prefix: "alpha ",
          suffix: " text beta",
        }),
        documentText,
      ),
    ).toMatchObject({
      state: "anchored",
      strategy: "exact+context",
      startOffset: start,
      endOffset: start + "target".length,
    });
  });

  it("reports ambiguity when repeated quotes share equal context scores", () => {
    const documentText = "wrap target text end\nwrap target text end\n";
    const first = documentText.indexOf("target");
    const second = documentText.indexOf("target", first + 1);

    expect(
      resolveAnnotationAnchor(
        annotation({
          approxCharOffset: first,
          exact: "target",
          prefix: "wrap ",
          suffix: " text end",
        }),
        documentText,
      ),
    ).toEqual({
      state: "ambiguous",
      annotationId: "annotation-1",
      candidates: [
        {
          startOffset: first,
          endOffset: first + "target".length,
          score: 14,
          headingPath: [],
        },
        {
          startOffset: second,
          endOffset: second + "target".length,
          score: 14,
          headingPath: [],
        },
      ],
    });
  });

  it("reports ambiguity for repeated quotes with no context instead of picking the first", () => {
    const documentText = "target\n\ntarget\n";

    expect(
      resolveAnnotationAnchor(
        annotation({ approxCharOffset: 0, exact: "target", prefix: "", suffix: "" }),
        documentText,
      ),
    ).toMatchObject({
      state: "ambiguous",
      candidates: [
        { startOffset: 0, endOffset: 6, score: 0 },
        { startOffset: 8, endOffset: 14, score: 0 },
      ],
    });
  });

  it("orphans a quote that no longer appears", () => {
    expect(
      resolveAnnotationAnchor(
        annotation({ approxCharOffset: 4, exact: "removed sentence", prefix: "a ", suffix: " b" }),
        "The document has changed.",
      ),
    ).toEqual({ state: "orphaned", annotationId: "annotation-1" });
  });

  it("resolves a batch in annotation order", () => {
    const documentText = "Alpha beta gamma.";
    const resolutions = resolveAnnotations(
      [
        annotation({ id: "a", exact: "Alpha", approxCharOffset: 0 }),
        annotation({ id: "b", exact: "missing", approxCharOffset: 6 }),
      ],
      documentText,
    );

    expect(resolutions.map((resolution) => resolution.state)).toEqual(["anchored", "orphaned"]);
    expect(resolutions.map((resolution) => resolution.annotationId)).toEqual(["a", "b"]);
  });
});

describe("reanchorAnnotation", () => {
  it("rewrites the quote, context, heading path, and updated timestamp", () => {
    const documentText = "# Old\n\nOld text here.\n\n# New\n\nNew text here.";
    const start = documentText.indexOf("New text");

    const updated = reanchorAnnotation(
      annotation({ exact: "Old text", approxCharOffset: 0, prefix: "", suffix: " here." }),
      documentText,
      start,
      start + "New text".length,
      "2026-12-02T00:00:00.000Z",
    );

    expect(updated).toMatchObject({
      id: "annotation-1",
      body: "Check this passage",
      headingPath: ["New"],
      approxCharOffset: start,
      exact: "New text",
      updatedAt: "2026-12-02T00:00:00.000Z",
    });
    expect(updated.createdAt).toBe(CREATED_AT);
  });
});
