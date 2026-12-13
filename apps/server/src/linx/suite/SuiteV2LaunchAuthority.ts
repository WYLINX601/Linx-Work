import type { CommandId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";

export const SuiteV2LaunchAuthority = Context.Reference<
  { readonly threadId: ThreadId; readonly commandId: CommandId } | undefined
>("t3/linx/SuiteV2LaunchAuthority", { defaultValue: () => undefined });
