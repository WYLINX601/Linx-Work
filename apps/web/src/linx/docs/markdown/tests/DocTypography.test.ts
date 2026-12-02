import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  clampDocTypography,
  DOC_TYPOGRAPHY_DEFAULTS,
  DOC_TYPOGRAPHY_STORAGE_KEY,
  DocTypographyPreferencesSchema,
  docSurfaceStyle,
} from "../DocTypography.ts";

describe("document typography preferences", () => {
  it("keeps the four documented defaults", () => {
    expect(DOC_TYPOGRAPHY_STORAGE_KEY).toBe("t3code.docTypography");
    expect(DOC_TYPOGRAPHY_DEFAULTS).toEqual({
      fontSize: 16,
      scale: 1.2,
      lineHeight: 1.7,
      maxWidth: "74ch",
    });
  });

  it("decodes valid preferences and rejects out-of-range values", () => {
    const decode = Schema.decodeUnknownSync(DocTypographyPreferencesSchema);

    expect(decode(DOC_TYPOGRAPHY_DEFAULTS)).toEqual(DOC_TYPOGRAPHY_DEFAULTS);
    expect(() => decode({ ...DOC_TYPOGRAPHY_DEFAULTS, fontSize: 21 })).toThrow();
    expect(() => decode({ ...DOC_TYPOGRAPHY_DEFAULTS, scale: 2 })).toThrow();
    expect(() => decode({ ...DOC_TYPOGRAPHY_DEFAULTS, maxWidth: "50ch" })).toThrow();
  });

  it("clamps values into the exposed ranges", () => {
    expect(clampDocTypography({ fontSize: 30, scale: 3, lineHeight: 0, maxWidth: "full" })).toEqual(
      { fontSize: 20, scale: 1.4, lineHeight: 1.3, maxWidth: "full" },
    );
  });

  it("projects the knobs as CSS custom properties", () => {
    expect(
      docSurfaceStyle({ fontSize: 18, scale: 1.3, lineHeight: 1.8, maxWidth: "full" }),
    ).toEqual({
      "--doc-font-size": "18px",
      "--doc-scale": "1.3",
      "--doc-line-height": "1.8",
      "--doc-max-width": "100%",
    });
  });
});
