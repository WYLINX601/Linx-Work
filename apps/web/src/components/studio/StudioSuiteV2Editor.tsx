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
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { archiveStudioSuiteV2, publishStudioSuiteV2 } from "../../state/linxSuiteStudio";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { StudioExpertModel } from "./StudioExpertModel";
import { StudioSectionCard } from "./StudioShellChrome";

type SuiteReference = LinxSuiteV2Configuration["referenceSelectors"][number];
type SuiteWorkflow = LinxSuiteV2Configuration["workflows"][number];
type Row<A> = { readonly rowId: string; readonly value: A };
const workflowGuidanceId = "suite-workflow-fork-guidance";

function blankSeat<R extends LinxSuiteV2Seat["roleType"]>(roleType: R) {
  return {
    roleType,
    enabled: true as const,
    memberKey:
      roleType === "coordinator" ? "coordinator" : `specialist-${randomUUID().slice(0, 12)}`,
    expertId: "",
    expertRevision: 1,
    title: "",
    responsibilities: "",
  };
}

function blankSuite(): LinxSuiteV2Configuration {
  return {
    name: "",
    instructions: "",
    coordinator: blankSeat("coordinator"),
    specialists: [blankSeat("specialist")],
    referenceSelectors: [],
    workflows: [],
    policy: {
      sandbox: "read-only",
      workspaceIsolation: "shared",
      maxActiveDelegations: 4,
      approval: "never",
    },
  };
}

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
  identityFixed,
  onChange,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  readonly seat: T;
  readonly options: readonly LinxExpertDefinitionSummary[];
  readonly identityFixed: boolean;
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
    { value: "", label: gt("Select an Expert") },
    ...(seat.expertId && !selectedOption ? [{ value: seat.expertId, label: selectedName }] : []),
    ...experts.map(({ expertId, title }) => ({ value: expertId, label: title })),
  ];

  return (
    <div className="space-y-3 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">
            {seat.roleType === "coordinator" ? gt("Coordinator") : gt("Specialist")}
          </h3>
          <span className="break-all font-mono text-xs text-muted-foreground">
            {seat.memberKey}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {seat.roleType === "specialist" ? (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={seat.enabled}
                onCheckedChange={(checked) => onChange({ ...seat, enabled: checked === true })}
              />
              {gt("Enabled")}
            </label>
          ) : null}
          {onRemove ? (
            <Button
              aria-label={gt("Remove specialist")}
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
        {identityFixed ? (
          <Field label={gt("Expert")}>
            <Input value={selectedName} readOnly />
          </Field>
        ) : (
          <Choice
            label={gt("Expert")}
            value={seat.expertId}
            options={expertChoices}
            onChange={(expertId) => {
              const expert = experts.find((entry) => entry.expertId === expertId);
              onChange({
                ...seat,
                expertId,
                expertRevision: expert?.currentRevision ?? 1,
                title: seat.title || expert?.title || "",
              });
            }}
          />
        )}
        <Field label={gt("Seat title")}>
          <Input
            value={seat.title}
            onChange={(event) => onChange({ ...seat, title: event.currentTarget.value })}
          />
        </Field>
      </div>
      {seat.expertId ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{gt("Expert revision {revision}", { revision: seat.expertRevision })}</span>
          {canUpdateRevision ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onChange({ ...seat, expertRevision: currentExpert.currentRevision })}
            >
              {gt("Use latest Expert revision")}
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
      <Field label={gt("Responsibilities")}>
        <Input
          value={seat.responsibilities}
          onChange={(event) => onChange({ ...seat, responsibilities: event.currentTarget.value })}
        />
      </Field>
    </div>
  );
}

function row<A>(value: A): Row<A> {
  return { rowId: randomUUID(), value };
}

function revise<A>(rows: readonly Row<A>[], rowId: string, value: A): readonly Row<A>[] {
  return rows.map((entry) => (entry.rowId === rowId ? { rowId, value } : entry));
}

const isConfiguration = Schema.is(LinxSuiteV2Configuration);

export function StudioSuiteV2Editor({
  environmentId,
  canWrite,
  initial,
  experts,
  expertsError,
  skills,
  skillsError,
  onCancel,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  readonly initial: LinxSuiteV2Revision | null;
  readonly experts: readonly LinxExpertDefinitionSummary[];
  readonly expertsError: string | null;
  readonly skills: readonly LinxSkillCatalogEntry[];
  readonly skillsError: string | null;
  readonly onCancel?: (() => void) | undefined;
  readonly onChanged: (suiteId: string) => void;
}) {
  const gt = useGT();
  const mf = useMessages();
  const [config, setConfig] = useState(() => initial?.configuration ?? blankSuite());
  const [references, setReferences] = useState<readonly Row<SuiteReference>[]>(() =>
    config.referenceSelectors.map(row),
  );
  const [workflows, setWorkflows] = useState<readonly Row<SuiteWorkflow>[]>(() =>
    config.workflows.map(row),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastPublish = useRef<{ readonly key: string; readonly requestId: string } | null>(null);
  const publish = useAtomCommand(publishStudioSuiteV2, { reportFailure: false });
  const archive = useAtomCommand(archiveStudioSuiteV2, { reportFailure: false });

  const seats = [config.coordinator, ...config.specialists];
  const seatLabel = (key: string) => seats.find(({ memberKey }) => memberKey === key)?.title || key;
  const skillChoices = (current: SuiteWorkflow["skillRef"] | null) => {
    const options = skills
      .filter(({ archived }) => !archived)
      .map((entry) => ({
        value: `${entry.ref.packageId}@${entry.ref.revision}@${entry.ref.contentHash}`,
        label: `${entry.name} v${entry.version}`,
      }));
    if (
      current !== null &&
      !options.some(({ value }) => value.startsWith(`${current.packageId}@${current.revision}@`))
    ) {
      options.unshift({
        value: `${current.packageId}@${current.revision}@${current.contentHash}`,
        label: current.packageId,
      });
    }
    return [{ value: "", label: gt("Select a Skill") }, ...options];
  };
  const fixedIdentity = (key: string) =>
    Boolean(
      initial &&
      (initial.configuration.coordinator.memberKey === key ||
        initial.configuration.specialists.some(({ memberKey }) => memberKey === key)),
    );

  const policy = <K extends keyof LinxSuiteV2Configuration["policy"]>(
    key: K,
    value: LinxSuiteV2Configuration["policy"][K],
  ) => setConfig({ ...config, policy: { ...config.policy, [key]: value } });

  const submit = async () => {
    if (!canWrite || busy) return;
    const configuration = {
      ...config,
      name: config.name.trim(),
      coordinator: {
        ...config.coordinator,
        title: config.coordinator.title.trim(),
        responsibilities: config.coordinator.responsibilities.trim(),
      },
      specialists: config.specialists.map((seat) => ({
        ...seat,
        title: seat.title.trim(),
        responsibilities: seat.responsibilities.trim(),
      })),
      referenceSelectors: references.map(({ value }) => ({
        ...value,
        key: value.key.trim(),
      })),
      workflows: workflows.map(({ value }) => ({
        ...value,
        workflowId: value.workflowId.trim(),
        title: value.title.trim(),
        description: value.description.trim(),
      })),
    };
    if (!isConfiguration(configuration)) {
      setError(
        gt("Complete the required Suite fields and check the reference paths and Workflows."),
      );
      return;
    }
    const key = JSON.stringify(configuration);
    const requestId =
      lastPublish.current?.key === key ? lastPublish.current.requestId : randomUUID();
    lastPublish.current = { key, requestId };
    setBusy(true);
    setError(null);
    const result = await publish({
      environmentId,
      input: {
        ...(initial ? { suiteId: initial.suiteId, expectedRevision: initial.revision } : {}),
        configuration,
        clientRequestId: requestId,
      },
    });
    setBusy(false);
    if (result._tag === "Success") onChanged(result.value.suiteId);
    if (result._tag === "Failure") {
      setError(thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed.")));
    }
  };

  const archiveSuite = async () => {
    if (!initial || !canWrite || busy) return;
    setBusy(true);
    setError(null);
    if (
      !(await requestConfirmDialog(
        gt("Archive {suite} and prevent new workspaces from using it?", {
          suite: initial.configuration.name,
        }),
      ))
    ) {
      setBusy(false);
      return;
    }
    const result = await archive({
      environmentId,
      input: { suiteId: initial.suiteId, expectedRevision: initial.revision },
    });
    setBusy(false);
    if (result._tag === "Success") onChanged(initial.suiteId);
    if (result._tag === "Failure") {
      setError(thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed.")));
    }
  };

  return (
    <form
      className="@container scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset className="mx-auto max-w-4xl space-y-4" disabled={!canWrite || busy}>
        <StudioSectionCard title={gt("Suite configuration")}>
          <Field label={gt("Suite name")}>
            <Input
              value={config.name}
              onChange={(event) => setConfig({ ...config, name: event.currentTarget.value })}
            />
          </Field>
          <Field label={gt("Instructions")}>
            <Textarea
              value={config.instructions}
              onChange={(event) =>
                setConfig({ ...config, instructions: event.currentTarget.value })
              }
            />
          </Field>
        </StudioSectionCard>

        <StudioSectionCard
          title={gt("Expert seats")}
          headerRight={
            canWrite ? (
              <Button
                variant="outline"
                size="sm"
                type="button"
                disabled={config.specialists.length >= 8}
                onClick={() =>
                  setConfig({
                    ...config,
                    specialists: [...config.specialists, blankSeat("specialist")],
                  })
                }
              >
                <PlusIcon /> {gt("Add specialist")}
              </Button>
            ) : null
          }
        >
          <SuiteSeatEditor
            environmentId={environmentId}
            seat={config.coordinator}
            options={experts}
            identityFixed={fixedIdentity(config.coordinator.memberKey)}
            onChange={(coordinator) => setConfig({ ...config, coordinator })}
          />
          {config.specialists.map((seat, index) => (
            <SuiteSeatEditor
              environmentId={environmentId}
              key={seat.memberKey}
              seat={seat}
              options={experts}
              identityFixed={fixedIdentity(seat.memberKey)}
              onChange={(next) =>
                setConfig({
                  ...config,
                  specialists: config.specialists.map((candidate, candidateIndex) =>
                    candidateIndex === index ? next : candidate,
                  ),
                })
              }
              onRemove={
                canWrite && config.specialists.length > 1
                  ? () =>
                      setConfig({
                        ...config,
                        specialists: config.specialists.filter((_, i) => i !== index),
                      })
                  : undefined
              }
            />
          ))}
        </StudioSectionCard>

        <StudioSectionCard title={gt("Execution policy")}>
          <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
            <Choice
              label={gt("Sandbox")}
              value={config.policy.sandbox}
              options={[
                { value: "read-only", label: gt("Read-only") },
                { value: "workspace-write", label: gt("Workspace write") },
              ]}
              onChange={(sandbox) =>
                setConfig({
                  ...config,
                  policy:
                    sandbox === "read-only"
                      ? { ...config.policy, sandbox, approval: "never" }
                      : { ...config.policy, sandbox, workspaceIsolation: "worktree" },
                })
              }
            />
            <Choice
              label={gt("Workspace isolation")}
              value={config.policy.workspaceIsolation}
              options={[
                ...(config.policy.sandbox === "read-only"
                  ? [{ value: "shared" as const, label: gt("Shared workspace") }]
                  : []),
                { value: "worktree", label: gt("Isolated worktree") },
              ]}
              onChange={(value) => policy("workspaceIsolation", value)}
            />
            <Choice
              label={gt("Approval")}
              value={config.policy.approval}
              options={[
                { value: "never", label: gt("Never") },
                ...(config.policy.sandbox === "workspace-write" ||
                config.policy.approval === "on-request"
                  ? [{ value: "on-request" as const, label: gt("On request") }]
                  : []),
              ]}
              onChange={(value) => policy("approval", value)}
            />
            <Choice
              label={gt("Maximum active delegations")}
              options={["1", "2", "3", "4"].map((value) => ({ value, label: value }))}
              value={String(config.policy.maxActiveDelegations)}
              onChange={(value) => policy("maxActiveDelegations", Number(value))}
            />
          </div>
        </StudioSectionCard>

        <StudioSectionCard
          title={gt("Reference requirements")}
          headerRight={
            canWrite ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setReferences([
                    ...references,
                    row({
                      key: "",
                      base: "project",
                      relativePath: "",
                      versionPolicy: "pinAtOpen",
                      requiredFor: [],
                    }),
                  ])
                }
              >
                <PlusIcon /> {gt("Add reference")}
              </Button>
            ) : null
          }
        >
          {references.map(({ rowId, value }) => {
            const update = (next: SuiteReference) => setReferences(revise(references, rowId, next));
            const seatKeys = Array.from(
              new Set([...seats.map(({ memberKey }) => memberKey), ...value.requiredFor]),
            );
            return (
              <div key={rowId} className="space-y-3 rounded-lg border border-border p-3">
                <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
                  <Field label={gt("Reference key")}>
                    <Input
                      value={value.key}
                      onChange={(event) => update({ ...value, key: event.currentTarget.value })}
                    />
                  </Field>
                  <Field label={gt("Relative path")}>
                    <Input
                      value={value.relativePath}
                      onChange={(event) =>
                        update({ ...value, relativePath: event.currentTarget.value })
                      }
                    />
                  </Field>
                  <Choice
                    label={gt("Path base")}
                    value={value.base}
                    options={[
                      { value: "project", label: gt("Project") },
                      { value: "workScope", label: gt("Work scope") },
                    ]}
                    onChange={(base) => update({ ...value, base })}
                  />
                  <Choice
                    label={gt("Version policy")}
                    value={value.versionPolicy}
                    options={[
                      { value: "pinAtOpen", label: gt("Pin when opened") },
                      { value: "follow", label: gt("Follow updates") },
                    ]}
                    onChange={(versionPolicy) => update({ ...value, versionPolicy })}
                  />
                </div>
                <fieldset className="flex flex-wrap items-center gap-3">
                  <legend className="mb-1.5 text-xs text-muted-foreground">
                    {gt("Required for")}
                  </legend>
                  {seatKeys.map((key) => (
                    <label key={key} className="flex items-center gap-1.5 text-xs">
                      <Checkbox
                        checked={value.requiredFor.includes(key)}
                        onCheckedChange={(checked) =>
                          update({
                            ...value,
                            requiredFor: checked
                              ? [...value.requiredFor, key]
                              : value.requiredFor.filter((required) => required !== key),
                          })
                        }
                      />
                      {seatLabel(key)}
                    </label>
                  ))}
                </fieldset>
                {canWrite ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      setReferences(references.filter((entry) => entry.rowId !== rowId))
                    }
                  >
                    {gt("Remove reference")}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </StudioSectionCard>

        <StudioSectionCard
          title={gt("Workflows")}
          headerRight={
            canWrite ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={workflows.length >= 32}
                onClick={() =>
                  setWorkflows([
                    ...workflows,
                    row({
                      workflowId: "",
                      title: "",
                      description: "",
                      skillRef: {
                        packageId: "skill_000000000000000000000000",
                        revision: 1,
                        contentHash: "0".repeat(64),
                      },
                    }),
                  ])
                }
              >
                <PlusIcon /> {gt("Add Workflow")}
              </Button>
            ) : null
          }
        >
          <p className="text-xs text-muted-foreground">
            {gt(
              "Each Workflow is a read-only Skill runbook started by the Coordinator in a new Context. Review dispatch and human confirmation stay inside the runbook.",
            )}
          </p>
          {workflows.map(({ rowId, value }) => {
            const update = (next: SuiteWorkflow) => setWorkflows(revise(workflows, rowId, next));
            const choices = skillChoices(value.skillRef);
            const selectedSkillValue = choices.some(
              ({ value: optionValue }) =>
                optionValue ===
                `${value.skillRef.packageId}@${value.skillRef.revision}@${value.skillRef.contentHash}`,
            )
              ? `${value.skillRef.packageId}@${value.skillRef.revision}@${value.skillRef.contentHash}`
              : "";
            return (
              <div key={rowId} className="space-y-3 rounded-lg border border-border p-3">
                <div className="grid grid-cols-1 gap-3 @[520px]:grid-cols-2">
                  <Field label={gt("Workflow ID")}>
                    <Input
                      value={value.workflowId}
                      placeholder={gt("requirements-review")}
                      onChange={(event) =>
                        update({ ...value, workflowId: event.currentTarget.value })
                      }
                    />
                  </Field>
                  <Field label={gt("Workflow title")}>
                    <Input
                      value={value.title}
                      onChange={(event) => update({ ...value, title: event.currentTarget.value })}
                    />
                  </Field>
                </div>
                <Field label={gt("Workflow Skill runbook")}>
                  <select
                    aria-describedby={workflowGuidanceId}
                    className="h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-inset focus:ring-ring disabled:opacity-60"
                    value={selectedSkillValue}
                    onChange={(event) => {
                      const next = skills.find(
                        (entry) =>
                          `${entry.ref.packageId}@${entry.ref.revision}@${entry.ref.contentHash}` ===
                          event.currentTarget.value,
                      );
                      if (next) update({ ...value, skillRef: next.ref });
                    }}
                  >
                    {choices.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={gt("Workflow description")}>
                  <Textarea
                    value={value.description}
                    rows={2}
                    onChange={(event) =>
                      update({ ...value, description: event.currentTarget.value })
                    }
                  />
                </Field>
                {canWrite ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setWorkflows(workflows.filter((entry) => entry.rowId !== rowId))}
                  >
                    {gt("Remove Workflow")}
                  </Button>
                ) : null}
              </div>
            );
          })}
          {skillsError ? (
            <p className="text-xs text-destructive" role="alert">
              {skillsError}
            </p>
          ) : null}
          <p id={workflowGuidanceId} role="note" className="text-xs text-muted-foreground">
            {gt(
              "Editing a shared Registry Skill is not allowed here. Fork it to a new logical name, then bind the fork.",
            )}
          </p>
        </StudioSectionCard>

        {expertsError ? (
          <p className="text-sm text-destructive" role="alert">
            {expertsError}
          </p>
        ) : null}
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        {canWrite ? (
          <div className="flex flex-wrap justify-end gap-2">
            {initial ? (
              <Button type="button" variant="ghost" onClick={() => void archiveSuite()}>
                {gt("Archive suite")}
              </Button>
            ) : null}
            {onCancel ? (
              <Button type="button" variant="ghost" onClick={onCancel}>
                {gt("Cancel")}
              </Button>
            ) : null}
            <Button type="submit">{gt("Publish revision")}</Button>
          </div>
        ) : null}
      </fieldset>
    </form>
  );
}
