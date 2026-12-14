import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export class SyncError extends Schema.TaggedError<SyncError>()("SyncError", {
  message: Schema.String,
}) {}
export const timestamp = Effect.map(DateTime.now, DateTime.formatIso);
export const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const decodeMode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Literals(["copy", "symlink"])),
);
export const encodeMode = Schema.encodeSync(
  Schema.fromJsonString(Schema.Literals(["copy", "symlink"])),
);
