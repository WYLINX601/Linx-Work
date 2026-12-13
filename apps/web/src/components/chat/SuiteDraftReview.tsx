import { randomUUID } from "../../lib/utils";
import { useAtomValue } from "@effect/atom-react";
import { MultiFileDiff } from "@pierre/diffs/react";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { FileCheckIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import {
  confirmSuiteDecision,
  publishSuiteArtifact,
  suiteDraftReview,
} from "../../state/linxSuite";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { ComposerBanner } from "./ComposerBanner";

interface DraftScope {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  suiteContextId: string;
}

export function SuiteDraftReview({ trigger, ...scope }: DraftScope & { trigger?: ReactNode }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [published, setPublished] = useState<string | null>(null);
  const { environmentId, threadId, suiteContextId } = scope;
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const list = useEnvironmentQuery(
    canRead && canOperate && (!trigger || open)
      ? suiteDraftReview({ environmentId, input: { threadId, suiteContextId } })
      : null,
  );
  const latest = list.isSuccess ? list.data?.drafts[0] : undefined;
  if (!canOperate || !canRead) return trigger ?? null;
  if (!trigger && !open && (!latest || !list.data?.canPublish)) return null;
  return (
    <>
      {trigger ? (
        <button
          type="button"
          aria-label={gt("Review Suite drafts")}
          className="min-w-0 cursor-pointer rounded-full"
          onClick={() => setOpen(true)}
        >
          {trigger}
        </button>
      ) : (
        <ComposerBanner.Root detached>
          <ComposerBanner.Row>
            <ComposerBanner.Icon>
              <FileCheckIcon className="size-4" />
            </ComposerBanner.Icon>
            <ComposerBanner.Content>
              <span className="truncate" role="status">
                {latest?.publishedVersion || latest?.draftId === published
                  ? gt("Published · {title}", { title: latest?.title ?? "" })
                  : latest?.title}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button variant="ghost" size="xs" onClick={() => setOpen(true)}>
                {gt("Review draft")}
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        </ComposerBanner.Root>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetPopup>
          <SheetHeader>
            <SheetTitle>{gt("Suite drafts")}</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 space-y-4 overflow-y-auto px-6 pb-8 text-sm">
            {open && list.isSuccess && list.data ? (
              <DraftSelector
                {...scope}
                drafts={list.data.drafts}
                onPublish={(id) => {
                  setPublished(id);
                  list.refresh();
                  setOpen(false);
                }}
              />
            ) : (
              <p role="status">{list.error ? gt("Drafts are unavailable.") : gt("Loading…")}</p>
            )}
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}

type DraftList = import("@t3tools/contracts").LinxDraftReview["drafts"];

function DraftSelector({
  drafts,
  onPublish,
  ...scope
}: DraftScope & { drafts: DraftList; onPublish: (id: string) => void }) {
  const gt = useGT();
  const [id, setId] = useState(drafts[0]?.draftId ?? "");
  const [shared, setShared] = useState("");
  const index = drafts.findIndex((item) => item.draftId === id);
  const current = drafts[index];
  const prior = current
    ? drafts.slice(index + 1).find((item) => item.title === current.title)
    : undefined;
  return (
    <>
      {drafts.length > 0 && (
        <label className="grid gap-1">
          {gt("Draft")}
          <select
            value={current?.draftId ?? ""}
            onChange={(e) => setId(e.target.value)}
            className="w-full rounded-md border border-border bg-background p-2"
          >
            {!current && <option value="">{gt("Shared draft")}</option>}
            {drafts.map((item) => (
              <option value={item.draftId} key={item.draftId}>
                {item.title} · {item.draftId.slice(-8)}
              </option>
            ))}
          </select>
        </label>
      )}
      <details open={drafts.length === 0 || undefined}>
        <summary className="cursor-pointer text-xs text-muted-foreground">
          {gt("Open a shared draft")}
        </summary>
        <div className="mt-2 flex gap-2">
          <Input
            aria-label={gt("Draft ID")}
            value={shared}
            onChange={(e) => setShared(e.target.value)}
          />
          <Button size="sm" disabled={!shared.trim()} onClick={() => setId(shared.trim())}>
            {gt("Open draft")}
          </Button>
        </div>
      </details>
      {id && (
        <DraftDetails
          key={id}
          {...scope}
          draftId={id}
          priorId={prior?.draftId}
          onPublish={onPublish}
          publishedVersion={current?.publishedVersion ?? null}
        />
      )}
    </>
  );
}

function DraftDetails({
  environmentId,
  threadId,
  suiteContextId,
  draftId,
  priorId,
  onPublish,
  publishedVersion,
}: DraftScope & {
  draftId: string;
  priorId: string | undefined;
  onPublish: (id: string) => void;
  publishedVersion: number | null;
}) {
  const gt = useGT();
  const [refId, setRefId] = useState("");
  const [decision, setDecision] = useState(false);
  const [documentPath, setDocumentPath] = useState("");
  const [factScope, setFactScope] = useState("");
  const [target, setTarget] = useState<{ documentPath: string; factScope: string } | null>(null);
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [share, setShare] = useState(false);
  const canWrite = useAtomValue(publishSuiteArtifact.permissionAtom(environmentId));
  const canSign = useAtomValue(confirmSuiteDecision.permissionAtom(environmentId));
  const sign = useAtomCommand(confirmSuiteDecision, { reportFailure: false });
  const publish = useAtomCommand(publishSuiteArtifact, { reportFailure: false });
  const input = { threadId, suiteContextId, draftId, ...(target ? { decision: target } : {}) };
  const review = useEnvironmentQuery(suiteDraftReview({ environmentId, input }));
  const previous = useEnvironmentQuery(
    compare && priorId
      ? suiteDraftReview({ environmentId, input: { threadId, suiteContextId, draftId: priorId } })
      : null,
  );
  const data = review.isSuccess ? review.data : null;
  const draft = data?.selected;
  const attempt = useRef<{ request: string; id: string } | null>(null);
  const decisionFields = (
    <>
      <label className="grid gap-1">
        {gt("Decision document path")}
        <Input
          value={documentPath}
          onChange={(e) => {
            setDocumentPath(e.target.value);
            setTarget(null);
          }}
        />
      </label>
      <label className="grid gap-1">
        {gt("Decision scope")}
        <Input
          value={factScope}
          onChange={(e) => {
            setFactScope(e.target.value);
            setTarget(null);
          }}
        />
      </label>
      <Button
        variant="outline"
        size="sm"
        disabled={!documentPath.trim() || !factScope.trim()}
        onClick={() => {
          setDecision(true);
          setTarget({ documentPath: documentPath.trim(), factScope: factScope.trim() });
        }}
      >
        {gt("Check owner confirmation")}
      </Button>
    </>
  );
  if (!draft || !data)
    return review.error ? (
      <div className="space-y-3">
        <p role="alert">{gt("This draft is unavailable.")}</p>
        {decisionFields}
      </div>
    ) : (
      <p role="status">{gt("Loading…")}</p>
    );
  const receipts = draft.gates.flatMap((gate) => (gate.receiptId ? [gate.receiptId] : []));
  const ready = receipts.length === draft.gates.length;
  const canPublish = canWrite && data.canPublish;
  const needsSignature = decision && !data.confirmationId;
  const canConfirm = needsSignature && canSign && data.canConfirm;
  const disabled =
    busy ||
    !ready ||
    (decision && !target) ||
    (needsSignature && !canConfirm) ||
    (!canPublish && !canConfirm) ||
    (canPublish && (!share || !refId.trim()));
  const submit = async () => {
    if (disabled) return;
    setError(null);
    setBusy(true);
    let confirmationId = data.confirmationId;
    if (canConfirm && target) {
      const signed = await sign({
        environmentId,
        input: {
          suiteContextId,
          draftId,
          target,
          clientRequestId: JSON.stringify([draftId, target]),
        },
      });
      if (signed._tag === "Failure") {
        setError(gt("Owner confirmation failed. Check your access and the decision scope."));
        setBusy(false);
        return;
      }
      confirmationId = signed.value.confirmationId;
      if (!canPublish) {
        review.refresh();
        setBusy(false);
        return;
      }
    }
    if (canPublish) {
      const publication = {
        suiteContextId,
        draftId,
        refId: refId.trim(),
        expectedContextRevision: data.contextRevision,
        gateReceiptIds: receipts,
        readers: null,
        target:
          target && confirmationId
            ? { kind: "decision" as const, ...target, confirmationId }
            : { kind: "artifact" as const },
      };
      const request = JSON.stringify(publication);
      if (attempt.current?.request !== request) attempt.current = { request, id: randomUUID() };
      const outcome = await publish({
        environmentId,
        input: { ...publication, clientRequestId: attempt.current.id },
      });
      if (outcome._tag === "Failure") {
        setError(
          gt("Publication failed. Check the latest draft, approvals and workspace revision."),
        );
        review.refresh();
      } else onPublish(draftId);
    }
    setBusy(false);
  };
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <h3 className="font-medium break-words">{draft.title}</h3>
        <p className="text-xs text-muted-foreground">
          {draft.producerMemberKey} ·{" "}
          {draft.kind === "worktree" ? gt("Dedicated worktree") : gt("Read-only draft")}
        </p>
        <p className="font-mono text-xs break-all">{draftId}</p>
      </div>
      <pre className="max-h-60 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-words">
        {draft.content}
      </pre>
      {priorId && (
        <details onToggle={(e) => setCompare(e.currentTarget.open)}>
          <summary className="cursor-pointer">
            {gt("Compare with the previous draft of this title")}
          </summary>
          {compare && previous.isSuccess && previous.data?.selected ? (
            <MultiFileDiff
              oldFile={{ name: draft.title, contents: previous.data.selected.content }}
              newFile={{ name: draft.title, contents: draft.content }}
              options={{ diffStyle: "unified" }}
            />
          ) : (
            <p>{previous.error ? gt("This draft is unavailable.") : gt("Loading…")}</p>
          )}
        </details>
      )}
      <div className="flex items-center justify-between">
        <h3 className="font-medium">{gt("Required reviews")}</h3>
        <Button size="xs" variant="ghost" disabled={busy} onClick={review.refresh}>
          {gt("Refresh")}
        </Button>
      </div>
      <ol className="space-y-1 text-xs" aria-live="polite">
        {draft.gates.map((gate) => (
          <li key={gate.gateId} className="flex justify-between gap-2">
            <span className="break-all">
              {gate.gateId} · {gate.reviewerMemberKey}
            </span>
            <span>{gate.receiptId ? gt("Approved") : gt("Pending review")}</span>
          </li>
        ))}
      </ol>
      {draft.gates.length === 0 && <p className="text-xs">{gt("No reviews required.")}</p>}
      {publishedVersion ? (
        <p role="status">{gt("Published as version {version}", { version: publishedVersion })}</p>
      ) : (
        <fieldset className="space-y-3" disabled={busy}>
          {canPublish && (
            <label className="grid gap-1">
              {gt("Artifact reference")}
              <Input value={refId} onChange={(e) => setRefId(e.target.value)} />
            </label>
          )}
          <label className="flex items-center gap-2">
            <Checkbox
              checked={decision}
              onCheckedChange={(value) => {
                setDecision(value);
                setTarget(null);
              }}
            />
            {gt("Authoritative decision")}
          </label>
          {decision && (
            <>
              {decisionFields}
              {target && (
                <p role="status">
                  {data.confirmationId
                    ? gt("Owner confirmed")
                    : canConfirm
                      ? gt("Your confirmation is required.")
                      : gt("Waiting for the document owner.")}
                </p>
              )}
            </>
          )}
          {canPublish && (
            <label className="flex items-center gap-2">
              <Checkbox checked={share} onCheckedChange={setShare} />
              {gt("Share with all authorized workspace readers")}
            </label>
          )}
          {(canPublish || canConfirm) && (
            <Button disabled={disabled} onClick={() => void submit()}>
              {busy
                ? gt("Saving…")
                : canConfirm
                  ? canPublish
                    ? gt("Confirm and publish")
                    : gt("Confirm decision")
                  : gt("Publish artifact")}
            </Button>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}
