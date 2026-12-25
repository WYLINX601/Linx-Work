import * as Schema from "effect/Schema";

export class LinxSuitePolicyError extends Schema.TaggedError<LinxSuitePolicyError>()(
  "LinxSuitePolicyError",
  { message: Schema.String },
) {}
