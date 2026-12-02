import * as Schema from "effect/Schema";
import type { CSSProperties } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";

export const DOC_TYPOGRAPHY_STORAGE_KEY = "t3code.docTypography";

export const DOC_TYPOGRAPHY_DEFAULTS = {
  fontSize: 16,
  scale: 1.2,
  lineHeight: 1.7,
  maxWidth: "74ch",
} as const;

export const DocTypographyPreferencesSchema = Schema.Struct({
  fontSize: Schema.Number.check(Schema.isBetween({ minimum: 14, maximum: 20 })),
  scale: Schema.Number.check(Schema.isBetween({ minimum: 1.1, maximum: 1.4 })),
  lineHeight: Schema.Number.check(Schema.isBetween({ minimum: 1.3, maximum: 2.1 })),
  maxWidth: Schema.Literals(["74ch", "full"]),
});

export type DocTypographyPreferences = typeof DocTypographyPreferencesSchema.Type;

export const DOC_FONT_SIZE_RANGE = { min: 14, max: 20 } as const;
export const DOC_SCALE_RANGE = { min: 1.1, max: 1.4 } as const;
export const DOC_LINE_HEIGHT_RANGE = { min: 1.3, max: 2.1 } as const;

export function useDocTypographyPreferences(): [
  DocTypographyPreferences,
  (
    value:
      | DocTypographyPreferences
      | ((current: DocTypographyPreferences) => DocTypographyPreferences),
  ) => void,
] {
  return useLocalStorage(
    DOC_TYPOGRAPHY_STORAGE_KEY,
    DOC_TYPOGRAPHY_DEFAULTS,
    DocTypographyPreferencesSchema,
  );
}

type DocSurfaceStyle = CSSProperties & Record<`--doc-${string}`, string>;

/** The four knobs are the only font-size source inside `.linx-doc-surface`. */
export function docSurfaceStyle(preferences: DocTypographyPreferences): DocSurfaceStyle {
  return {
    "--doc-font-size": `${preferences.fontSize}px`,
    "--doc-scale": String(preferences.scale),
    "--doc-line-height": String(preferences.lineHeight),
    "--doc-max-width": preferences.maxWidth === "full" ? "100%" : "74ch",
  };
}

export function clampDocTypography(
  preferences: DocTypographyPreferences,
): DocTypographyPreferences {
  return {
    fontSize: clamp(preferences.fontSize, DOC_FONT_SIZE_RANGE.min, DOC_FONT_SIZE_RANGE.max),
    scale: clamp(preferences.scale, DOC_SCALE_RANGE.min, DOC_SCALE_RANGE.max),
    lineHeight: clamp(preferences.lineHeight, DOC_LINE_HEIGHT_RANGE.min, DOC_LINE_HEIGHT_RANGE.max),
    maxWidth: preferences.maxWidth === "full" ? "full" : "74ch",
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, value));
}
