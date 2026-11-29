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
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
  readonly memberDetail?: boolean;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead ? linxThreadBinding({ environmentId, input: { threadId } }) : null,
  );
  if (!canRead) return null;
  const binding = query.data;
  const suite = binding?.suite;
  const isSuiteLead = suite !== undefined && suite.role === "lead";
  const expertName =
    readIdentityTitle(binding?.expertTitle, binding?.expertId ?? "") ?? gt("Untitled Expert");
  const memberTitle = readIdentityTitle(suite?.memberTitle, binding?.expertId ?? "");
  const name = isSuiteLead ? suite.name : (memberTitle ?? expertName);
  const icon = isSuiteLead ? (suite.icon ?? null) : (binding?.expertIcon ?? null);
  const pill =
    binding === null || binding === undefined ? null : (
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
    );
  if (memberDetail) return suite?.role === "member" ? pill : null;
  return (
    <span
      className="inline-flex h-5 w-32 shrink-0 items-center sm:w-48"
      aria-live="polite"
      data-linx-binding-slot
    >
      {pill ??
        (query.isPending ? (
          <span className="sr-only">{gt("Loading Expert binding…")}</span>
        ) : query.error ? (
          <span className="sr-only">{gt("Expert binding could not be read.")}</span>
        ) : null)}
    </span>
  );
}
