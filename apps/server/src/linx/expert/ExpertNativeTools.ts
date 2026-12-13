/** Host tools whose existing handlers can be confined to the authenticated thread. */
const nativeTools = new Map<string, "issues" | "pull-requests">([
  ["list_thread_issues", "issues"],
  ["list_thread_pull_requests", "pull-requests"],
] as const);

export const expertNativeToolCapability = (tool: string) => nativeTools.get(tool);
