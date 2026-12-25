import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { readIdentityTitle } from "../linx/linxIdentityName";
import { linxThreadBinding } from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";

/**
 * The bound Expert or Suite of a thread, as its current name and icon. Revisions, snapshot
 * ids, and content hashes stay out of the interface; the snapshot still governs behavior.
 */
export function LinxThreadBindingBadge({
  threadRef: { environmentId, threadId },
  className,
  memberDetail = false,
  compact = false,
  avatarOnly = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
  readonly memberDetail?: boolean;
  readonly compact?: boolean;
  readonly avatarOnly?: boolean;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead ? linxThreadBinding({ environmentId, input: { threadId } }) : null,
  );
  const binding = query.data;
  const suite = binding?.suite;
  if (!canRead) return null;
  const isSuiteLead = suite !== undefined && suite.role === "lead";
  const expertName =
    readIdentityTitle(binding?.expertTitle, binding?.expertId ?? "") ?? gt`Untitled Expert`;
  const memberTitle = readIdentityTitle(suite?.memberTitle, binding?.expertId ?? "");
  const name = isSuiteLead ? suite.name : (memberTitle ?? expertName);
  const icon = isSuiteLead ? (suite.icon ?? null) : (binding?.expertIcon ?? null);
  const toolkitOnly = binding?.execution?.mode === "toolkit";
  const pill =
    binding === null || binding === undefined ? null : (
      <span className="flex min-w-0 items-center gap-1">
        {avatarOnly ? (
          <span
            className={cn("inline-flex shrink-0 items-center", className)}
            title={name}
            aria-label={name}
            data-linx-binding-identity={name}
          >
            <LinxIdentityAvatar
              environmentId={environmentId}
              icon={icon}
              name={name}
              entityId={isSuiteLead ? (suite.suiteId ?? name) : binding.expertId}
              kind={isSuiteLead ? "suite" : "expert"}
              size="md"
            />
          </span>
        ) : (
          <Badge className={cn("max-w-full", className)} variant="secondary" size="sm">
            <span className="flex min-w-0 items-center gap-1.5">
              <LinxIdentityAvatar
                environmentId={environmentId}
                icon={icon}
                name={name}
                entityId={isSuiteLead ? (suite.suiteId ?? name) : binding.expertId}
                kind={isSuiteLead ? "suite" : "expert"}
                size="xs"
              />
              <span className="truncate">{name}</span>
            </span>
          </Badge>
        )}
        {toolkitOnly ? (
          <Badge
            variant="outline"
            size="sm"
            title={gt`Native tools`}
            aria-label={`${gt`Native tools`}: ${gt`Read-only`}`}
            data-expert-toolkit-only="true"
          >
            {gt`Read-only`}
          </Badge>
        ) : null}
      </span>
    );
  if (memberDetail) return suite?.role === "member" ? pill : null;
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center",
        compact
          ? pill
            ? "min-w-0 max-w-32 shrink sm:max-w-44"
            : "w-0 shrink overflow-hidden"
          : "w-32 shrink-0 sm:w-48",
      )}
      aria-live="polite"
      data-linx-binding-slot
    >
      {pill ??
        (query.isPending ? (
          <span className="sr-only">{gt`Loading Expert binding…`}</span>
        ) : query.error ? (
          <span className="sr-only">{gt`Expert binding could not be read.`}</span>
        ) : null)}
    </span>
  );
}
