import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { SuiteDraftReview } from "./SuiteDraftReview";
import { AuthOrchestrationReadScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { readIdentityTitle } from "../linx/linxIdentityName";
import {
  linxThreadBinding,
  linxSuiteContextState,
  suiteContextCloseReceipt,
} from "../../state/linx";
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
}: {
  readonly threadRef: ScopedThreadRef;
  readonly className?: string;
  readonly memberDetail?: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const reviewEnabled = resolveSuiteSessionCapabilities(
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities,
  ).review;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const query = useEnvironmentQuery(
    canRead ? linxThreadBinding({ environmentId, input: { threadId } }) : null,
  );
  const binding = query.data;
  const suite = binding?.suite;
  const contextId =
    reviewEnabled && !memberDetail && suite?.entryKind !== "isolated-replay"
      ? suite?.suiteContextId
      : undefined;
  const state = useEnvironmentQuery(
    contextId
      ? linxSuiteContextState({ environmentId, input: { suiteContextId: contextId } })
      : null,
  );
  const closed = useAtomValue(suiteContextCloseReceipt(environmentId, contextId ?? ""));
  if (!canRead) return null;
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
      {contextId && state.isSuccess && state.data?.status === "open" && closed === null ? (
        <SuiteDraftReview
          key={threadId}
          environmentId={environmentId}
          threadId={threadId}
          suiteContextId={contextId}
          trigger={pill}
        />
      ) : (
        (pill ??
        (query.isPending ? (
          <span className="sr-only">{gt("Loading Expert binding…")}</span>
        ) : query.error ? (
          <span className="sr-only">{gt("Expert binding could not be read.")}</span>
        ) : null))
      )}
    </span>
  );
}
