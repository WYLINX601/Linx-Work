import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { LinxSuiteProjectRelativePath, type LinxSuiteManualsPreview } from "@t3tools/contracts";
import { StudioMenu } from "./StudioDirectory";
import { useStudioName, useStudioValue } from "./StudioWorkspace";
import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { LinxIdentityIconDialog } from "../linx/LinxIdentityIconDialog";
import { Dialog, DialogPopup, DialogTitle, DialogPanel, DialogFooter } from "../ui/dialog";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { StudioSuiteManual } from "./StudioSuiteManual";
import {
  type Draft,
  type Seat,
  type Reference,
  blankSeat,
  fromRevision,
  previewInput,
  restrictSeat,
  changeSandbox,
  setSeat,
  scopeOf,
} from "./StudioSuiteDraft";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  LinxSuiteV2Configuration,
  type EnvironmentId,
  type LinxExpertDefinitionSummary,
  type LinxSkillCatalogEntry,
  type LinxSuiteV2Revision,
  type LinxSuiteV2Seat,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { LockIcon, FileIcon, CameraIcon, Trash2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import {
  previewStudioSuiteManuals,
  publishStudioSuiteManuals,
  studioSuiteRevisionV2,
} from "../../state/linxSuiteStudio";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { StudioExpertModel } from "./StudioExpertModel";
import { StudioRevisionTabs } from "./StudioShellChrome";

const isConfig = Schema.is(LinxSuiteV2Configuration);
const isPath = Schema.is(LinxSuiteProjectRelativePath);
type Panel =
  | { kind: "seat"; index: number; seat: Seat }
  | { kind: "manual"; index: number }
  | { kind: "refs"; refs: readonly Reference[] };

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function Choice<A extends string>({
  label,
  options,
  value,
  onChange,
}: {
  readonly label: string;
  readonly options: ReadonlyArray<{ readonly value: A; readonly label: string }>;
  readonly value: A;
  readonly onChange: (value: A) => void;
}) {
  return (
    <Field label={label}>
      <select
        className="h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-inset focus:ring-ring disabled:opacity-60"
        value={value}
        onChange={(event) => {
          const next = options.find((entry) => entry.value === event.currentTarget.value);
          if (next) onChange(next.value);
        }}
      >
        {options.map((entry) => (
          <option key={entry.value} value={entry.value}>
            {entry.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

function SuiteSeatEditor<T extends LinxSuiteV2Seat>({
  environmentId,
  seat,
  options,
  locked,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly seat: T;
  readonly options: readonly LinxExpertDefinitionSummary[];
  readonly locked: boolean;
  readonly onChange: (seat: T) => void;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const experts = options.filter((expert) => !expert.archived && expert.roleType === seat.roleType);
  const currentExpert = options.find(({ expertId }) => expertId === seat.expertId);
  const selectedName = currentExpert?.title ?? seat.expertId;
  const canUpdateRevision =
    currentExpert?.roleType === seat.roleType &&
    !currentExpert.archived &&
    currentExpert.currentRevision > seat.expertRevision;
  const selectedOption = experts.some(({ expertId }) => expertId === seat.expertId);
  const expertChoices = [
    { value: "", label: gt`Select an Expert` },
    ...(seat.expertId && !selectedOption ? [{ value: seat.expertId, label: selectedName }] : []),
    ...experts.map(({ expertId, title }) => ({ value: expertId, label: title })),
  ];

  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">
            {seat.roleType === "coordinator" ? gt`Coordinator` : gt`Specialist`}
          </h3>
          <span className="break-all font-mono text-xs text-muted-foreground">
            {seat.memberKey}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {seat.roleType === "specialist" ? (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                disabled={locked && seat.enabled}
                checked={seat.enabled}
                onCheckedChange={(checked) => onChange({ ...seat, enabled: checked === true })}
              />
              {gt`Enabled`}
            </label>
          ) : null}
          {onRemove ? (
            <Button
              aria-label={gt`Remove specialist`}
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={onRemove}
            >
              <Trash2Icon />
            </Button>
          ) : null}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
        <Choice
          label={gt`Expert`}
          value={seat.expertId}
          options={expertChoices}
          onChange={(expertId) => {
            const expert = experts.find((entry) => entry.expertId === expertId);
            onChange({
              ...seat,
              memberKey:
                seat.expertId && seat.expertId !== expertId
                  ? seat.roleType + "-" + randomUUID()
                  : seat.memberKey,
              expertId,
              expertRevision: expert?.currentRevision ?? 1,
              title: seat.title || expert?.title || "",
            });
          }}
        />
        <Field label={gt`Seat title`}>
          <Input
            value={seat.title}
            onChange={(event) => onChange({ ...seat, title: event.currentTarget.value })}
          />
        </Field>
      </div>
      {seat.expertId ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{gt`Expert revision ${seat.expertRevision}`}</span>
          {canUpdateRevision ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onChange({ ...seat, expertRevision: currentExpert.currentRevision })}
            >
              {gt`Use latest Expert revision`}
            </Button>
          ) : null}
        </div>
      ) : null}
      <StudioExpertModel
        environmentId={environmentId}
        coordinatorSeat={seat.roleType === "coordinator"}
        specialistSeat={seat.roleType === "specialist"}
        value={seat.modelSelection ?? null}
        onChange={(selection) => {
          const next: { -readonly [K in keyof T]: T[K] } = { ...seat };
          if (selection === null) delete next.modelSelection;
          else next.modelSelection = selection;
          onChange(next);
        }}
      />
      <Field label={gt`Responsibilities`}>
        <Input
          value={seat.responsibilities}
          onChange={(event) => onChange({ ...seat, responsibilities: event.currentTarget.value })}
        />
      </Field>
    </div>
  );
}

export function StudioSuiteV2Editor({
  environmentId,
  canWrite: allowed,
  summaryOnly = false,
  initial,
  experts,
  expertsError,
  skills,
  skillsError,
  draftId,
  focusName,
  onCreate,
  onLifecycle,
  archived = false,
  onCancel,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  readonly summaryOnly?: boolean;
  readonly initial: (LinxSuiteV2Revision & Pick<Draft, "icon">) | LinxSuiteV2Revision | null;
  readonly experts: readonly LinxExpertDefinitionSummary[];
  readonly expertsError: string | null;
  readonly skills: readonly LinxSkillCatalogEntry[];
  readonly skillsError: string | null;
  draftId?: string | null;
  focusName?: string | undefined;
  onCreate?: () => void;
  onLifecycle?: () => void;
  archived?: boolean;
  readonly onCancel?: ((name: string) => void) | undefined;
  readonly onChanged: (suiteId: string) => void;
}) {
  const gt = useGT();
  const mf = useMessages();
  const canWrite = useCapabilities(environmentId) && allowed && !archived;
  const key = draftId ?? initial?.suiteId ?? "new";
  const [saved, save] = useStudioValue<Draft & { base: LinxSuiteV2Revision | null }>(
    environmentId,
    "suite:form:" + key,
  );
  const [blank] = useState(() => fromRevision(null));
  const base = saved && canWrite ? saved.base : initial;
  const original = base ? fromRevision(base) : blank;
  const { base: _base, ...draft } = (canWrite ? saved : undefined) ?? { ...original, base };
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  const update = (next: Draft) => {
    if (canWrite)
      save(JSON.stringify(next) === JSON.stringify(original) ? undefined : { ...next, base });
  };
  const [panel, show] = useState<Panel | null>(null);
  const [revision = null, setRevision] = useStudioValue<number | null>(
    environmentId,
    "suite:history:" + key,
  );
  const history = useEnvironmentQuery(
    initial && revision !== null
      ? studioSuiteRevisionV2({
          environmentId,
          input: { suiteId: initial.suiteId, revision, ...(summaryOnly ? { summaryOnly } : {}) },
        })
      : null,
  );
  const [busy = false, setBusy] = useStudioValue<boolean>(environmentId, "suite:busy:" + key);
  const [error, fail] = useState("");
  const [menu, toggle] = useState(false);
  const [icon, setIcon] = useState(false);
  const [review = null, setReview] = useStudioValue<LinxSuiteManualsPreview | null>(
    environmentId,
    "suite:review:" + key,
  );
  const [accepted, accept] = useState(false);
  const [receipt, remember] = useStudioValue<{ hash: string; id: string }>(
    environmentId,
    "suite:request:" + key,
  );
  const preview = useAtomCommand(previewStudioSuiteManuals, { reportFailure: false });
  const publish = useAtomCommand(publishStudioSuiteManuals, { reportFailure: false });
  const { ref: nameRef, focus: focusTeamName } = useStudioName(focusName);
  const root = useRef<HTMLDivElement>(null);
  const back = useRef({ top: 0, id: "" });
  function enter(next: Panel, id: string) {
    back.current = { top: root.current?.scrollTop ?? 0, id };
    toggle(false);
    fail("");
    show(next);
  }
  function leave() {
    fail("");
    show(null);
  }
  const page = panel?.kind;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Restore DOM focus and scroll after replacing the detail page.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    if (page) {
      el.scrollTop = 0;
      el.querySelector("h2")?.focus();
    } else if (back.current.id) {
      el.scrollTop = back.current.top;
      el.querySelector<HTMLElement>('[data-return="' + back.current.id + '"]')?.focus({
        preventScroll: true,
      });
      back.current.id = "";
    }
  }, [page, root, back]);
  const { coordinator, specialists, policy, referenceSelectors, manuals } = draft;
  const seats = [...(coordinator === undefined ? [] : [coordinator]), ...specialists];
  const active = specialists.filter((s) => s.enabled);
  const enabledSeats = seats.filter((s) => s.enabled);
  const { project, required, readOnly, enabled } = scopeOf(draft);
  const scope = project
    ? gt`Project required`
    : required.length
      ? gt`Some seats require project files` + " · " + required.map((s) => s.title).join(", ")
      : gt`Supports collaboration without a project`;
  const locked = (policy.sandbox ?? "read-only") === "read-only";
  const effectiveSandbox = policy.sandbox ?? "read-only";
  const effectiveIsolation = policy.workspaceIsolation ?? "shared";
  const avatar = (s: Seat) => (
    <LinxIdentityAvatar
      environmentId={environmentId}
      kind="expert"
      icon={experts.find((e) => e.expertId === s.expertId)?.icon ?? null}
      name={s.title || gt`Expert`}
      entityId={s.expertId}
      className="size-[26px]"
    />
  );
  const submit = async () => {
    if (!canWrite || busy) return;
    const input = previewInput(draft, base);
    if (!input.configuration.name) {
      focusTeamName();
      fail(gt`Enter a team name.`);
      return;
    }
    if (!isConfig({ ...input.configuration, workflows: [] })) {
      fail(gt`Check the seats, policy and references.`);
      return;
    }
    if (
      !review &&
      base?.legacyGates &&
      !(await requestConfirmDialog(
        gt`Publishing removes the following historical rules. No rules will be converted into manuals.` +
          "\n" +
          JSON.stringify(base.legacyGates, null, 2),
      ))
    )
      return;
    setBusy(true);
    fail("");
    await (async () => {
      if (!review) {
        const response = await preview({ environmentId, input });
        if (response._tag === "Failure")
          fail(thrownErrorMessage(response.cause, mf) ?? mf(m("The request failed.")));
        else if (response._tag === "Success") {
          accept(false);
          setReview(response.value);
        }
      } else if (accepted || !review.meta.length) {
        const hash = review.previewHash;
        const id = receipt?.hash === hash ? receipt.id : randomUUID();
        remember({ hash, id });
        const response = await publish({
          environmentId,
          input: {
            ...input,
            previewHash: hash,
            clientRequestId: id,
            ...(review.meta.length ? { reviewedMeta: true } : {}),
          },
        });
        if (response._tag === "Failure")
          fail(thrownErrorMessage(response.cause, mf) ?? mf(m("The request failed.")));
        else if (response._tag === "Success") {
          remember(undefined);
          save(undefined);
          setReview(null);
          onChanged(response.value.suiteId);
        }
      }
    })()
      .catch((thrown: unknown) => {
        fail(thrownErrorMessage(thrown, m) ?? m("The request failed."));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  const alert = error && (
    <p role="alert" className="text-destructive">
      {error}
    </p>
  );
  const pin = gt`Pin at open`,
    follow = gt`Follow each turn`;
  const specialist = (i: number) =>
    enter({ kind: "seat", index: i, seat: specialists[i] ?? blankSeat("specialist") }, "members");
  const seat = panel?.kind === "seat" ? panel.seat : null;
  const changeSeat = (s: Seat) => {
    if (panel?.kind === "seat") show({ ...panel, seat: s });
  };
  const refs = panel?.kind === "refs" ? panel.refs : [];
  const changeRefs = (refs: readonly Reference[]) => show({ kind: "refs", refs });
  const apply = async () => {
    if (panel?.kind === "seat") {
      const s = panel.seat;
      if (!s.expertId || !s.title.trim() || !s.responsibilities.trim())
        return fail(gt`Choose an Expert and complete the seat title and responsibilities.`);
      const prior = panel.index < 0 ? coordinator : specialists[panel.index];
      if (
        prior &&
        prior.memberKey !== s.memberKey &&
        referenceSelectors.some((r) => r.requiredFor.includes(prior.memberKey)) &&
        !(await requestConfirmDialog(
          gt`Changing the Expert clears this seat’s required files. Continue?`,
        ))
      )
        return;
      const next = setSeat(draft, panel.index, {
        ...s,
        title: s.title.trim(),
        responsibilities: s.responsibilities.trim(),
      });
      const nextSeats = [
        ...(next.coordinator === undefined ? [] : [next.coordinator]),
        ...next.specialists,
      ];
      if (!nextSeats.some((s) => s.enabled)) return fail(gt`Keep at least one member enabled.`);
      update(next);
    } else if (panel?.kind === "refs") {
      if (refs.some((r) => !r.relativePath.trim() || !isPath(r.relativePath)))
        return fail(gt`Enter a relative path within scope, such as docs/brief.md.`);
      update({ ...draft, referenceSelectors: refs });
    }
    leave();
  };
  const origin = (kind: string) =>
    kind === "bind" ? gt`Shared Skill` : kind === "fork" ? gt`Pending copy` : gt`Pending creation`;
  const setting = (
    label: string,
    value: string,
    choices: Record<string, string>,
    set: (v: string) => void,
    fixed = false,
  ) => (
    <label className="grid min-h-[33px] grid-cols-[94px_minmax(0,1fr)] items-center text-sm">
      <span className="text-muted-foreground">{label}</span>
      {fixed ? (
        <span className="flex items-center justify-between">
          {choices[value]}
          <LockIcon className="size-3 shrink-0" />
        </span>
      ) : (
        <select
          className="h-8 min-w-0 rounded-md bg-transparent hover:bg-muted focus-visible:outline-2"
          disabled={!canWrite}
          value={value}
          onChange={(e) => set(e.target.value)}
        >
          {Object.entries(choices).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      )}
    </label>
  );
  return (
    <div
      ref={root}
      className="@container scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto p-5 text-sm"
      onKeyDown={(e) => {
        if (
          panel &&
          e.key === "Escape" &&
          !e.nativeEvent.isComposing &&
          !e.defaultPrevented &&
          root.current?.contains(e.target as Node)
        ) {
          e.stopPropagation();
          leave();
        }
      }}
    >
      {panel ? (
        <section className="mx-auto max-w-[740px] space-y-4">
          <Button variant="ghost" onClick={leave}>
            ← {gt`Team settings`}
          </Button>
          <h2 tabIndex={-1} className="text-lg font-semibold">
            {seat
              ? seat.title || gt`Seat settings`
              : panel.kind === "refs"
                ? gt`References`
                : gt`Workflow`}
          </h2>
          <div className="space-y-4 rounded-xl border p-4.5">
            {panel.kind === "manual" ? (
              <StudioSuiteManual
                {...{ environmentId, skills, draft, canWrite }}
                index={panel.index}
                onCancel={leave}
                onApply={(manual) => {
                  const next = [...manuals];
                  next[panel.index] = manual;
                  update({ ...draft, manuals: next });
                  back.current.id = "manual" + panel.index;
                  leave();
                }}
              />
            ) : (
              <>
                <fieldset disabled={!canWrite} className="grid min-w-0 gap-4">
                  {panel.kind === "seat" && seat ? (
                    <>
                      {avatar(seat)}
                      <SuiteSeatEditor
                        environmentId={environmentId}
                        seat={seat}
                        options={experts}
                        locked={
                          enabledSeats.length === 1 &&
                          enabledSeats[0]?.memberKey === specialists[panel.index]?.memberKey
                        }
                        onChange={changeSeat}
                        onRemove={
                          canWrite &&
                          panel.index >= 0 &&
                          specialists[panel.index] &&
                          specialists.some((s, i) => s.enabled && i !== panel.index)
                            ? () => {
                                update(setSeat(draft, panel.index, null));
                                leave();
                              }
                            : undefined
                        }
                      />
                      <Choice
                        label={gt`Workspace permission`}
                        value={seat.sandbox ?? ""}
                        options={[
                          { value: "", label: gt`Follow team` },
                          { value: "read-only", label: gt`Read only` },
                          ...(seat.sandbox === "workspace-write"
                            ? [{ value: "workspace-write", label: gt`Allow writes` }]
                            : []),
                        ]}
                        onChange={(v) => {
                          const next = { ...seat };
                          delete next.sandbox;
                          changeSeat(
                            v === "read-only" ? restrictSeat({ ...next, sandbox: v }) : next,
                          );
                        }}
                      />
                      <Choice
                        label={gt`Execution mode`}
                        value={seat.runtimeMode ?? ""}
                        options={[
                          { value: "", label: gt`Follow defaults` },
                          { value: "approval-required", label: gt`Approval required` },
                          ...(!locked && seat.sandbox !== "read-only"
                            ? [{ value: "auto-accept-edits", label: gt`Auto-accept edits` }]
                            : []),
                        ]}
                        onChange={(v) => {
                          const next = { ...seat };
                          delete next.runtimeMode;
                          if (v === "auto-accept-edits" || v === "approval-required")
                            next.runtimeMode = v;
                          changeSeat(next);
                        }}
                      />
                      <details>
                        <summary>{gt`Seat and model details`}</summary>
                        {seat.memberKey} · {seat.modelSelection?.model ?? gt`Session default`}
                        {referenceSelectors
                          .filter((r) => r.requiredFor.includes(seat.memberKey))
                          .map((r) => (
                            <p key={r.key}>{r.relativePath}</p>
                          ))}
                      </details>
                    </>
                  ) : (
                    <>
                      {refs.map((r, i) => {
                        const edit = (patch: Partial<Reference>) =>
                          changeRefs(refs.map((x) => (x === r ? { ...x, ...patch } : x)));
                        return (
                          <div key={r.key} className="grid gap-3 rounded-lg border p-3">
                            <Field label={gt`Relative path`}>
                              <Input
                                value={r.relativePath}
                                onChange={(e) => edit({ relativePath: e.target.value })}
                              />
                            </Field>
                            <Choice
                              label={gt`Base`}
                              value={r.base}
                              options={[
                                { value: "project", label: gt`Project` },
                                { value: "workScope", label: gt`Work scope` },
                              ]}
                              onChange={(base) => edit({ base })}
                            />
                            <Choice
                              label={gt`Version policy`}
                              value={r.versionPolicy}
                              options={[
                                { value: "pinAtOpen", label: pin },
                                { value: "follow", label: follow },
                              ]}
                              onChange={(versionPolicy) => edit({ versionPolicy })}
                            />
                            {gt`Required for`}
                            {seats.map((s) => (
                              <label key={s.memberKey}>
                                <Checkbox
                                  checked={r.requiredFor.includes(s.memberKey)}
                                  onCheckedChange={(v) =>
                                    edit({
                                      requiredFor: v
                                        ? [...r.requiredFor, s.memberKey]
                                        : r.requiredFor.filter((k) => k !== s.memberKey),
                                    })
                                  }
                                />{" "}
                                {s.title || s.memberKey}
                              </label>
                            ))}
                            {canWrite && (
                              <Button
                                variant="outline"
                                onClick={() => changeRefs(refs.filter((_, j) => j !== i))}
                              >
                                {gt`Remove`}
                              </Button>
                            )}
                          </div>
                        );
                      })}
                      {canWrite && (
                        <Button
                          variant="outline"
                          onClick={() =>
                            changeRefs([
                              ...refs,
                              {
                                key: randomUUID(),
                                base: "project",
                                versionPolicy: "pinAtOpen",
                                relativePath: "",
                                requiredFor: [],
                              },
                            ])
                          }
                        >
                          {gt`Add reference`}
                        </Button>
                      )}
                    </>
                  )}
                </fieldset>
                {alert}
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={leave}>
                    {gt`Cancel`}
                  </Button>
                  {canWrite && <Button onClick={apply}>{gt`Apply to draft`}</Button>}
                </div>
              </>
            )}
          </div>
        </section>
      ) : (
        <fieldset
          disabled={busy}
          className="mx-auto flex min-h-full min-w-0 max-w-[1180px] flex-col gap-5"
        >
          {base?.revision !== initial?.revision && (
            <p role="alert">{gt`A newer revision is available. Review it before publishing.`}</p>
          )}
          <header className="relative grid rounded-xl border @[691px]:grid-cols-[38%_1fr]">
            <div className="flex items-center gap-3 p-4">
              <button
                aria-label={gt`Team avatar`}
                disabled={!canWrite}
                className="relative"
                onClick={() => setIcon(true)}
              >
                <LinxIdentityAvatar
                  kind="suite"
                  environmentId={environmentId}
                  entityId={initial?.suiteId}
                  icon={draft.icon}
                  size="lg"
                  name={draft.name || gt`Suite`}
                />
                {canWrite && (
                  <CameraIcon className="absolute right-0 bottom-0 size-4 rounded bg-background" />
                )}
              </button>
              <div className="min-w-0 flex-1">
                <textarea
                  rows={1}
                  disabled={!canWrite}
                  ref={nameRef}
                  className="w-full resize-none text-base font-semibold [field-sizing:content]"
                  aria-label={gt`Suite name`}
                  value={draft.name}
                  onChange={(e) =>
                    update({ ...draft, name: e.target.value.replace(/[\r\n]+/g, " ") })
                  }
                />
                <small>
                  {base && "v" + base.revision + " · "}
                  {archived ? gt`Archived` : dirty || !base ? gt`Draft` : gt`Published`}
                </small>
              </div>
            </div>
            <label className="border-border p-4 pe-10 text-xs @[691px]:border-s">
              {gt`Instructions`}
              <textarea
                rows={2}
                disabled={!canWrite}
                className="block w-full resize-none py-1 text-sm [field-sizing:content]"
                value={draft.instructions}
                onChange={(e) => update({ ...draft, instructions: e.target.value })}
              />
            </label>
            {(canWrite || (archived && !summaryOnly)) && onCreate && onLifecycle && (
              <div className="absolute end-2 top-2">
                <StudioMenu
                  environmentId={environmentId}
                  target={{
                    kind: "suite",
                    id: initial?.suiteId ?? "",
                    revision: initial?.revision ?? 0,
                    name: draft.name,
                    archived,
                  }}
                  onCreate={onCreate}
                  onEdit={() => focusTeamName()}
                  onChanged={onLifecycle}
                  onDiscard={
                    initial
                      ? undefined
                      : () => {
                          onCancel?.(draft.name.trim() || gt`New suite`);
                        }
                  }
                  disabled={busy}
                />
              </div>
            )}
          </header>
          {initial && (
            <StudioRevisionTabs
              current={initial.revision}
              revision={revision}
              onChange={setRevision}
            />
          )}
          {base?.legacyGates && (
            <details className="rounded-lg border p-3">
              <summary>{gt`Historical rules (read only)`}</summary>
              <pre className="whitespace-pre-wrap break-all">
                {JSON.stringify(base.legacyGates, null, 2)}
              </pre>
            </details>
          )}
          {revision !== null ? (
            <div>
              {history.data ? (
                <>
                  <pre className="whitespace-pre-wrap break-all">
                    {JSON.stringify(
                      history.data.legacyGates
                        ? { ...history.data.configuration, legacyGates: history.data.legacyGates }
                        : history.data.configuration,
                      null,
                      2,
                    )}
                  </pre>
                  {canWrite && (
                    <Button
                      onClick={async () => {
                        const target = history.data;
                        if (
                          !target ||
                          (dirty &&
                            !(await requestConfirmDialog(
                              gt`Replace unsaved configuration changes?`,
                            )))
                        )
                          return;
                        if (
                          target.legacyGates &&
                          !(await requestConfirmDialog(
                            gt`Load without historical rules?` +
                              "\n" +
                              JSON.stringify(target.legacyGates, null, 2),
                          ))
                        )
                          return;
                        update({ ...fromRevision(target), icon: draft.icon });
                        setRevision(null);
                      }}
                    >
                      {gt`Load as draft`}
                    </Button>
                  )}
                </>
              ) : (
                (history.error ?? gt`Loading…`)
              )}
            </div>
          ) : (
            <>
              <div className="grid gap-5.5 @[691px]:grid-cols-[minmax(0,1fr)_clamp(310px,39%,376px)]">
                <div className="min-w-0 space-y-5.5">
                  <section>
                    <h3 className="mb-2 font-semibold">{gt`Team members`}</h3>
                    <div className="divide-y rounded-xl border">
                      {coordinator !== undefined ? (
                        <button
                          data-return="lead"
                          className="flex min-h-[51px] w-full items-center gap-2 px-3.5 text-start hover:bg-muted"
                          onClick={() =>
                            enter({ kind: "seat", index: -1, seat: coordinator }, "lead")
                          }
                        >
                          <span className="w-[76px] text-muted-foreground">{gt`Coordinator`}</span>
                          {avatar(coordinator)}
                          {coordinator.title || gt`Select an Expert`} · Pi
                        </button>
                      ) : null}
                      <div className="flex min-h-[51px] items-center gap-2 px-3.5">
                        <span className="w-[76px] text-muted-foreground">{gt`Specialists`}</span>
                        <Popover open={menu} onOpenChange={toggle}>
                          <PopoverTrigger
                            data-return="members"
                            render={
                              <button className="flex items-center rounded-full border px-2 py-1" />
                            }
                          >
                            <span className="flex -space-x-2">
                              {active.slice(0, 5).map((s) => (
                                <span key={s.memberKey}>{avatar(s)}</span>
                              ))}
                            </span>
                            <span aria-live="polite" className="ms-2">
                              {active.length}
                            </span>
                          </PopoverTrigger>
                          <PopoverPopup
                            sideOffset={6}
                            className="max-h-(--available-height) w-[330px] overflow-auto"
                          >
                            <label className="flex h-10 items-center gap-2">
                              <Checkbox
                                disabled={!canWrite}
                                checked={active.length === specialists.length}
                                indeterminate={active.length < specialists.length}
                                onCheckedChange={() => {
                                  if (active.length === specialists.length)
                                    fail(gt`Keep at least one member enabled.`);
                                  else {
                                    fail("");
                                    update({
                                      ...draft,
                                      specialists: specialists.map((s) => ({
                                        ...s,
                                        enabled: true,
                                      })),
                                    });
                                  }
                                }}
                              />
                              {gt`All members`}
                            </label>
                            {specialists.map((s, i) => (
                              <div className="flex min-h-10 items-center gap-2" key={s.memberKey}>
                                <Checkbox
                                  aria-label={s.title || s.memberKey}
                                  disabled={!canWrite || (s.enabled && enabledSeats.length === 1)}
                                  checked={s.enabled}
                                  onCheckedChange={(v) => {
                                    fail("");
                                    update(setSeat(draft, i, { ...s, enabled: v === true }));
                                  }}
                                />
                                <button
                                  className="flex items-center gap-2"
                                  onClick={() => specialist(i)}
                                >
                                  {avatar(s)}
                                  {s.title || gt`Select an Expert`}
                                  {(locked || s.sandbox === "read-only") && (
                                    <LockIcon className="size-3" />
                                  )}
                                </button>
                              </div>
                            ))}
                            {alert}
                            {canWrite && specialists.length < 8 && (
                              <Button
                                variant="ghost"
                                onClick={() => specialist(specialists.length)}
                              >
                                {gt`Add member`}
                              </Button>
                            )}
                          </PopoverPopup>
                        </Popover>
                      </div>
                    </div>
                  </section>
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <h3 className="font-semibold">
                        {gt`Workflows`} · {manuals.length || gt`Optional`}
                      </h3>
                      {canWrite && manuals.length < 32 && (
                        <Button
                          data-return="add"
                          variant="ghost"
                          onClick={() => enter({ kind: "manual", index: manuals.length }, "add")}
                        >
                          {gt`Add workflow`}
                        </Button>
                      )}
                    </div>
                    <div className="divide-y rounded-xl border">
                      {!manuals.length && (
                        <p className="p-3 text-muted-foreground">{gt`Collaboration manual`}</p>
                      )}
                      {manuals.map((m, i) => (
                        <div key={m.workflowId} className="flex items-center px-3.5">
                          <button
                            data-return={"manual" + i}
                            className="min-w-0 flex-1 py-2.5 text-start break-words"
                            onClick={() => enter({ kind: "manual", index: i }, "manual" + i)}
                          >
                            {m.title} · <small>{origin(m.kind)}</small>
                            <span className="line-clamp-2 text-xs text-muted-foreground">
                              {m.description ||
                                (m.kind === "bind" ? "v" + m.skillRef.revision : m.logicalName)}
                            </span>
                          </button>
                          {canWrite && (
                            <Button
                              variant="ghost"
                              aria-label={gt`Remove workflow`}
                              onClick={async () => {
                                if (
                                  await requestConfirmDialog(gt`Remove ${m.title} from this draft?`)
                                )
                                  update({ ...draft, manuals: manuals.filter((x) => x !== m) });
                              }}
                            >
                              <Trash2Icon />
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                </div>
                <aside
                  aria-label={gt`Work settings`}
                  className="min-w-0 self-start rounded-xl border px-4.75 py-4.25 shadow-sm @[691px]:sticky @[691px]:top-4"
                >
                  <h3 className="font-semibold">{gt`Execution policy`}</h3>
                  <p className="my-2 text-xs text-muted-foreground">{scope}</p>
                  {setting(
                    gt`Team permission`,
                    effectiveSandbox,
                    { "read-only": gt`Read only`, "workspace-write": gt`Allow writes` },
                    (v) => update(changeSandbox(draft, v === "read-only" ? v : "workspace-write")),
                  )}
                  {setting(
                    gt`Isolation`,
                    effectiveIsolation,
                    { shared: gt`Shared`, worktree: gt`Worktree` },
                    (v) =>
                      update({
                        ...draft,
                        policy: { ...policy, workspaceIsolation: v === "shared" ? v : "worktree" },
                      }),
                    !locked,
                  )}
                  {setting(
                    gt`Approval`,
                    policy.approval ?? "never",
                    {
                      never: gt`Reject actions requiring approval`,
                      "on-request": gt`On request`,
                    },
                    (v) =>
                      update({
                        ...draft,
                        policy: { ...policy, approval: v === "never" ? v : "on-request" },
                      }),
                    locked,
                  )}
                  {setting(
                    gt`Parallel limit`,
                    String(policy.maxActiveDelegations),
                    { 1: "1", 2: "2", 3: "3", 4: "4" },
                    (v) =>
                      update({ ...draft, policy: { ...policy, maxActiveDelegations: Number(v) } }),
                  )}
                  <button
                    data-return="refs"
                    className="mt-3.5 block w-full border-t pt-3.75 text-start"
                    onClick={() => enter({ kind: "refs", refs: referenceSelectors }, "refs")}
                  >
                    <span className="flex justify-between font-semibold">
                      {gt`References`}
                      <span>{canWrite ? gt`Manage` : gt`View`}</span>
                    </span>
                    {referenceSelectors.map((r) => (
                      <span className="mt-2 flex items-center gap-2 text-xs" key={r.key}>
                        <FileIcon className="size-4 shrink-0" />
                        <Tooltip>
                          <TooltipTrigger render={<span className="truncate" />}>
                            {r.relativePath}
                          </TooltipTrigger>
                          <TooltipPopup>{r.relativePath}</TooltipPopup>
                        </Tooltip>
                        <span className="ms-auto shrink-0">
                          {r.versionPolicy === "follow" ? follow : pin}
                        </span>
                      </span>
                    ))}
                  </button>
                </aside>
              </div>
              {expertsError || skillsError}
              {!menu && alert}
              {canWrite && (
                <footer className="sticky bottom-0 mt-auto flex flex-wrap items-center justify-end gap-2 border-t bg-background py-3">
                  {dirty && (
                    <Button
                      variant="ghost"
                      onClick={() => {
                        save(undefined);
                        fail("");
                      }}
                    >
                      {gt`Restore draft`}
                    </Button>
                  )}
                  <Button onClick={submit}>{gt`Preview team configuration`}</Button>
                </footer>
              )}
            </>
          )}
        </fieldset>
      )}
      {icon && (
        <LinxIdentityIconDialog
          environmentId={environmentId}
          kind="suite"
          name={draft.name || gt`Suite`}
          entityId={initial?.suiteId}
          current={draft.icon}
          open
          onOpenChange={setIcon}
          onSelect={(value) => update({ ...draft, icon: value })}
        />
      )}
      {review && (
        <Dialog
          open
          onOpenChange={(v) => {
            if (!v && !busy) setReview(null);
          }}
        >
          <DialogPopup className="max-w-[540px]">
            <DialogTitle>{gt`Preview team configuration`}</DialogTitle>
            <DialogPanel>
              <div className="space-y-3 break-words">
                <h3>
                  {draft.name} · {scope}
                </h3>
                <p>
                  {enabled.length} · {enabled.map((s) => s.title).join(", ")}
                </p>
                <p>
                  {gt`Read only`} · {readOnly.map((s) => s.title).join(", ")}
                </p>
                {manuals.map((m) => (
                  <p key={m.workflowId}>
                    {m.title} · {origin(m.kind)} ·{" "}
                    {review.details.find((d) => d.workflowId === m.workflowId)?.logicalName}
                  </p>
                ))}
                {review.details.map((detail) => (
                  <details key={detail.workflowId}>
                    <summary>
                      {detail.logicalName} · v{detail.skillRef.revision}
                    </summary>
                    <pre className="whitespace-pre-wrap break-all">
                      {JSON.stringify(
                        { skillRef: detail.skillRef, dependencies: detail.dependencies },
                        null,
                        2,
                      )}
                    </pre>
                  </details>
                ))}
                {referenceSelectors.map((r) => (
                  <p key={r.key}>
                    {r.relativePath} · {r.versionPolicy === "follow" ? follow : pin}
                  </p>
                ))}
                <details>
                  <summary>{gt`Configuration changes`}</summary>
                  <pre className="whitespace-pre-wrap break-all">
                    {JSON.stringify(original, null, 2)} → {JSON.stringify(draft, null, 2)}
                  </pre>
                </details>
                {review.meta.map((m) => (
                  <p className="break-all" key={m.ref.packageId + "@" + m.ref.revision}>
                    {m.name} v{m.version} · {m.description} · {m.ref.contentHash}
                  </p>
                ))}
                {review.meta.length > 0 && (
                  <label>
                    <Checkbox checked={accepted} onCheckedChange={(v) => accept(v === true)} />{" "}
                    {gt`I reviewed the meta dependencies.`}
                  </label>
                )}
                {alert}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button disabled={busy} variant="ghost" onClick={() => setReview(null)}>
                {gt`Cancel`}
              </Button>
              <Button
                disabled={!canWrite || busy || (review.meta.length > 0 && !accepted)}
                onClick={submit}
              >
                {gt`Publish revision`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
function useCapabilities(environmentId: EnvironmentId) {
  return (
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .suiteManualsV2 === true
  );
}
