import {
  LinxSkillBundle,
  type EnvironmentId,
  type LinxSkillCatalogEntry,
  type LinxSkillRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";
import { studioManualSource, studioManualBundle } from "../../state/linxSuiteStudio";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import type { Manual, Draft } from "./StudioSuiteDraft";
import { scopeOf } from "./StudioSuiteDraft";

function sourceKey(ref: LinxSkillRef) {
  return [ref.packageId, ref.revision, ref.contentHash].join("@");
}

const decodeBundle = Schema.decodeUnknownSync(LinxSkillBundle);
function readBundle(json: string | undefined) {
  if (!json) return;
  try {
    const bundle = decodeBundle(JSON.parse(json));
    const file = bundle.files.find((f) => f.path === bundle.entry);
    if (!file) return;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0)),
    );
    return { text, dependencies: bundle.dependencies };
  } catch {
    return;
  }
}

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export function StudioSuiteManual({
  environmentId,
  skills,
  draft,
  index,
  canWrite,
  onApply,
  onCancel,
}: {
  environmentId: EnvironmentId;
  skills: readonly LinxSkillCatalogEntry[];
  draft: Draft;
  index: number;
  canWrite: boolean;
  onApply: (value: Manual) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const initial = draft.manuals[index];
  const [kind, setKind] = useState<Manual["kind"]>(initial?.kind ?? "bind");
  const [source, setSource] = useState(
    initial?.kind === "bind"
      ? initial.skillRef
      : initial?.kind === "fork"
        ? initial.sourceRef
        : undefined,
  );
  const empty = { title: "", workflowId: "", description: "" };
  const [binding, setBinding] = useState(
    initial
      ? { title: initial.title, workflowId: initial.workflowId, description: initial.description }
      : empty,
  );
  const [writing, setWriting] = useState(initial?.kind === "create" ? binding : empty);
  const [edited, setEdited] = useState({ title: !!initial, workflowId: !!initial });
  const [logicalName, setName] = useState(
    initial && initial.kind !== "bind" ? initial.logicalName : "",
  );
  const [entryText, setText] = useState(
    initial && initial.kind !== "bind" ? initial.entryText : "",
  );
  const [error, setError] = useState("");
  const fields = kind === "create" ? writing : binding;
  const change = kind === "create" ? setWriting : setBinding;
  const exact = useEnvironmentQuery(
    source && kind !== "create" ? studioManualSource({ environmentId, input: source }) : null,
  );
  const ref = exact.data?.ref;
  const verified = source && ref && sourceKey(ref) === sourceKey(source) && !exact.data?.archived;
  const bundle = useEnvironmentQuery(
    verified
      ? studioManualBundle({
          environmentId,
          input: { packageId: ref.packageId, revision: ref.revision },
        })
      : null,
  );
  const body = readBundle(bundle.data?.bundleJson);
  const choices = skills.filter((s) => !s.archived);
  const validName = (name: string) => name.length <= 64 && slug.test(name);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canWrite) return;
        const fail = (field: string, message: string) => {
          setError(message);
          event.currentTarget.querySelector<HTMLElement>('[name="' + field + '"]')?.focus();
        };
        const common = {
          ...fields,
          title: fields.title.trim(),
          description: fields.description.trim(),
        };
        if (!common.title) return fail("title", gt("Enter a title."));
        if (
          !validName(fields.workflowId) ||
          draft.manuals.some((m, i) => i !== index && m.workflowId === fields.workflowId)
        )
          return fail(
            "workflowId",
            gt(
              "Use a unique lowercase workflow ID of up to 64 characters with hyphens between words.",
            ),
          );
        if (kind === "bind") {
          if (!source) return fail("source", gt("Select a Skill"));
          onApply({ ...common, kind, skillRef: source });
          return;
        }
        if (
          !validName(logicalName) ||
          skills.some((s) => s.name === logicalName) ||
          draft.manuals.some(
            (m, i) => i !== index && m.kind !== "bind" && m.logicalName === logicalName,
          )
        )
          return fail("logicalName", gt("This name is unavailable."));
        if (!entryText.trim()) return fail("entryText", gt("Enter the manual text."));
        if (kind === "create") onApply({ ...common, kind, logicalName, entryText });
        else if (source) onApply({ ...common, kind, logicalName, entryText, sourceRef: source });
      }}
    >
      <fieldset
        disabled={!canWrite}
        className="grid min-w-0 gap-4 [&_label]:grid [&_label]:gap-1.5"
      >
        {!initial && kind !== "fork" && (
          <div className="flex gap-2">
            <Button
              type="button"
              variant={kind === "bind" ? "default" : "outline"}
              onClick={() => setKind("bind")}
            >
              {gt("Bind existing Skill")}
            </Button>
            <Button
              type="button"
              variant={kind === "create" ? "default" : "outline"}
              onClick={() => setKind("create")}
            >
              {gt("Write manual")}
            </Button>
          </div>
        )}
        {kind === "bind" && (
          <label>
            {gt("Skill")}
            <select
              name="source"
              className="h-9 w-full rounded-lg border px-2"
              value={source ? sourceKey(source) : ""}
              onChange={(e) => {
                const selected = choices.find((s) => sourceKey(s.ref) === e.target.value);
                setSource(selected?.ref);
                if (selected)
                  setBinding({
                    ...binding,
                    title: edited.title ? binding.title : selected.name,
                    workflowId: edited.workflowId ? binding.workflowId : selected.name,
                  });
              }}
            >
              <option value="">{gt("Select a Skill")}</option>
              {source && !choices.some((s) => sourceKey(s.ref) === sourceKey(source)) && (
                <option value={sourceKey(source)}>
                  {exact.data?.name ?? source.packageId} v{source.revision}
                </option>
              )}
              {choices.map((s) => (
                <option key={sourceKey(s.ref)} value={sourceKey(s.ref)}>
                  {s.name} v{s.version}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {gt("Title")}
          <Input
            name="title"
            value={fields.title}
            onChange={(e) => {
              change({ ...fields, title: e.target.value });
              if (kind === "bind") setEdited({ ...edited, title: true });
            }}
          />
        </label>
        <label>
          {gt("Workflow ID")}
          <Input
            name="workflowId"
            value={fields.workflowId}
            onChange={(e) => {
              change({ ...fields, workflowId: e.target.value });
              if (kind === "bind") setEdited({ ...edited, workflowId: true });
            }}
          />
        </label>
        <label>
          {gt("Description")}
          <Textarea
            value={fields.description}
            onChange={(e) => change({ ...fields, description: e.target.value })}
          />
        </label>
        {source && kind !== "create" && (
          <>
            <details className="break-all">
              <summary>{gt("Exact version and dependencies")}</summary>
              {sourceKey(source)}
              {body?.dependencies.map((d) => (
                <p key={d.name}>
                  {d.name} · {sourceKey(d)}
                </p>
              ))}
            </details>
            {kind === "bind" && (
              <>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap">
                  {body?.text ??
                    exact.error ??
                    bundle.error ??
                    (exact.isPending || bundle.isPending
                      ? gt("Loading…")
                      : gt("Manual preview unavailable."))}
                </pre>
                {canWrite && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!verified || !body}
                    onClick={() => {
                      setText(
                        body?.text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, "") ?? "",
                      );
                      setKind("fork");
                    }}
                  >
                    {gt("Save as new manual")}
                  </Button>
                )}
              </>
            )}
            {kind === "fork" && (
              <p>
                {gt("Save as new manual")} · {exact.data?.name ?? source.packageId} → {draft.name}
              </p>
            )}
          </>
        )}
        {kind !== "bind" && (
          <>
            <label>
              {gt("New Skill name")}
              <Input
                name="logicalName"
                value={logicalName}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              {gt("Manual text (Markdown)")}
              <Textarea
                name="entryText"
                rows={9}
                value={entryText}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            {canWrite && !entryText && (
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  setText(
                    gt(
                      "Ask a different read-only specialist to review the same approved requirements draft. Summarize disagreements for the user to decide.",
                    ),
                  )
                }
              >
                {gt("Insert review example")}
              </Button>
            )}
          </>
        )}
      </fieldset>
      <p className="text-muted-foreground">
        {scopeOf(draft)
          .readOnly.filter((s) => s.roleType === "specialist")
          .map((s) => s.title)
          .join(", ") || gt("Consider adding a read-only specialist for independent review.")}
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {gt("Cancel")}
        </Button>
        {canWrite && <Button type="submit">{gt("Apply to draft")}</Button>}
      </div>
    </form>
  );
}
