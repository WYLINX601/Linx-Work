import type { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
export const suiteV2CoordinatorPrefix = "linx:suite:v2:coordinator:";
export const suiteV2MemberPrefix = "linx:suite:v2:member:";
export const isSuiteIsolatedReplay = (threadId: string) =>
  threadId.startsWith(suiteV2MemberPrefix + "replay:");
export const suiteV2ChildPrefix = IdAllocator.SUITE_V2_DELEGATION_THREAD_PREFIX;

export function suiteV2ThreadRole(threadId: ThreadId) {
  if (threadId.startsWith(suiteV2CoordinatorPrefix)) return "coordinator-root";
  if (threadId.startsWith(suiteV2MemberPrefix)) return "direct-member-root";
  if (threadId.startsWith(suiteV2ChildPrefix)) return "delegated-child";
  return undefined;
}

/** Reserved IDs without a confirmed frontstage role stay out of shell lists. */
export function isMainListThread(id: ThreadId) {
  if (!id.startsWith("linx:suite:v2:")) return true;
  const role = suiteV2ThreadRole(id);
  return (
    !isSuiteIsolatedReplay(id) && (role === "coordinator-root" || role === "direct-member-root")
  );
}
