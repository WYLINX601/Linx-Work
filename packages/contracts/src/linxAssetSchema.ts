import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const LINX_AVATAR_MAX_BYTES = 512 * 1024;
export const LINX_AVATAR_MAX_BASE64_LENGTH =
  Math.ceil((LINX_AVATAR_MAX_BYTES * 4) / 3) + 4;

/** Content-addressed avatar file written by `LinxResourceStore.put`. */
export const LinxAvatarAssetPath = TrimmedNonEmptyString.pipe(
  Schema.check(Schema.isPattern(/^avatars\/[0-9a-f]{2}\/[0-9a-f]{64}\.(?:png|jpg|webp)$/)),
);
export type LinxAvatarAssetPath = typeof LinxAvatarAssetPath.Type;
