import { closeHistory } from "@tiptap/pm/history";
import { NodeViewWrapper, useEditorState, type NodeViewProps } from "@tiptap/react";
import { msg, useGT, useMessages } from "gt-react";
import {
  AlignLeft,
  AlertTriangle,
  ArrowUpRight,
  Braces,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Hash,
  Link2,
  Plus,
  Tags,
  Trash2,
  X,
} from "lucide-react";
import {
  useLayoutEffect,
  useRef,
  useState,
  type CompositionEvent,
  type KeyboardEvent,
} from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { m, type MessageResolver } from "~/i18n/messages";
import { cn } from "~/lib/utils";

import {
  applyFrontmatterMutation,
  classifyFrontmatterLinkSubtype,
  hasInteriorFrontmatterFenceMarker,
  isValidCalendarDate,
  parseFrontmatter,
  replaceFrontmatterBody,
  type FrontmatterField,
  type FrontmatterFieldKind,
  type FrontmatterMutation,
  type FrontmatterParseResult,
} from "../FrontmatterCodec";
import type { FrontmatterNodeOptions } from "./FrontmatterNode";

const DRAFT_DEBOUNCE_MS = 300;
const FINITE_NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;
const DECIMAL_INT_PATTERN = /^[+-]?\d+$/u;

// Session-scoped collapse memory; toggling never touches attrs.raw or writes to disk.
const frontmatterCollapseByDocKey = new Map<string, boolean>();

type AddableFieldKind = "text" | "number" | "date" | "boolean" | "tags";
type ViewMode = "table" | "yaml";

interface DirtyScalarEntry {
  readonly kind: FrontmatterFieldKind;
  readonly value: string;
}

export function FrontmatterPropertiesNodeView({
  node,
  updateAttributes,
  getPos,
  editor,
  extension,
}: NodeViewProps) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const options = extension.options as FrontmatterNodeOptions;
  const docKey = options.getDocKey?.() ?? "";
  const raw = typeof node.attrs.raw === "string" ? node.attrs.raw : "";
  const isEditable =
    useEditorState({
      editor,
      selector: (context) => context.editor.isEditable,
    }) ?? false;

  const parsed = parseFrontmatter(raw);
  const initialMode: ViewMode = parsed.mode === "table" ? "table" : "yaml";

  const [syncedRaw, setSyncedRaw] = useState(raw);
  const [syncedDocKey, setSyncedDocKey] = useState(docKey);
  const [collapsed, setCollapsed] = useState<boolean>(() =>
    docKey.length > 0 ? (frontmatterCollapseByDocKey.get(docKey) ?? false) : false,
  );
  const [viewMode, setViewMode] = useState<ViewMode>(initialMode);
  const [scalarDrafts, setScalarDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [tagDrafts, setTagDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [numberErrors, setNumberErrors] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [yamlDraft, setYamlDraft] = useState<string | null>(null);
  const [yamlError, setYamlError] = useState<string | null>(null);
  const [addingField, setAddingField] = useState(false);
  const [newKey, setNewKey] = useState("");
  const [newKind, setNewKind] = useState<AddableFieldKind>("text");
  const [newTextValue, setNewTextValue] = useState("");
  const [newBoolValue, setNewBoolValue] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  if (docKey !== syncedDocKey) {
    setSyncedDocKey(docKey);
    setCollapsed(docKey.length > 0 ? (frontmatterCollapseByDocKey.get(docKey) ?? false) : false);
  }

  if (raw !== syncedRaw) {
    setSyncedRaw(raw);
    setScalarDrafts(new Map());
    setTagDrafts(new Map());
    setNumberErrors(new Map());
    setYamlDraft(null);
    setYamlError(null);
    setAddingField(false);
    setNewKey("");
    setNewKind("text");
    setNewTextValue("");
    setNewBoolValue(false);
    setAddError(null);
    if (parsed.mode === "yaml-locked") {
      setViewMode("yaml");
    }
  }

  const currentRawRef = useRef(raw);
  const lastCommittedRawRef = useRef(raw);
  const isEditableRef = useRef(isEditable);
  const prevEditableRef = useRef(isEditable);
  const composingRef = useRef(false);
  const dirtyScalarsRef = useRef<Map<string, DirtyScalarEntry>>(new Map());
  const dirtyYamlRef = useRef<string | null>(null);
  const yamlBlockedRef = useRef(false);
  const flushOnNextYamlChangeRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const flushHandlerRef = useRef<(fromUnmount?: boolean) => boolean>(() => true);

  const clearDebounceTimer = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs imperative refs, discards stale drafts on external reload/undo, and reschedules retained drafts on reconnect.
  useLayoutEffect(() => {
    const wasEditable = prevEditableRef.current;
    prevEditableRef.current = isEditable;
    currentRawRef.current = raw;
    isEditableRef.current = isEditable;
    if (raw !== lastCommittedRawRef.current) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      dirtyScalarsRef.current = new Map();
      dirtyYamlRef.current = null;
      yamlBlockedRef.current = false;
      flushOnNextYamlChangeRef.current = false;
      lastCommittedRawRef.current = raw;
      return;
    }
    if (
      !wasEditable &&
      isEditable &&
      !composingRef.current &&
      debounceTimerRef.current === null &&
      (dirtyYamlRef.current !== null || dirtyScalarsRef.current.size > 0)
    ) {
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        flushHandlerRef.current(false);
      }, DRAFT_DEBOUNCE_MS);
    }
  }, [raw, isEditable]);

  const commitRaw = (nextRaw: string, fromUnmount = false) => {
    if (!isEditableRef.current || editor.isDestroyed) return;
    if (nextRaw === currentRawRef.current) return;
    lastCommittedRawRef.current = nextRaw;
    currentRawRef.current = nextRaw;
    if (!fromUnmount && mountedRef.current) {
      setSyncedRaw(nextRaw);
    }
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (typeof pos === "number") {
      const currentNode = editor.state.doc.nodeAt(pos);
      if (currentNode?.type.name === "frontmatter") {
        // Isolate discrete Frontmatter mutations so two quick edits undo one step at a time.
        editor.view.dispatch(
          closeHistory(
            editor.state.tr.setNodeMarkup(pos, undefined, {
              ...currentNode.attrs,
              raw: nextRaw,
            }),
          ),
        );
        return;
      }
    }
    updateAttributes({ raw: nextRaw });
  };

  const applyPendingToRaw = (fromUnmount = false): boolean => {
    if (!isEditableRef.current || editor.isDestroyed) return true;
    if (composingRef.current) return false;
    if (yamlBlockedRef.current) return false;
    let baseRaw = currentRawRef.current;

    const pendingYaml = dirtyYamlRef.current;
    if (pendingYaml !== null) {
      dirtyYamlRef.current = null;
      const latestParsed = parseFrontmatter(baseRaw);
      const hasFence =
        latestParsed.mode === "table" ||
        (latestParsed.mode === "yaml-locked" && latestParsed.fence !== undefined);
      if (hasFence) {
        const replaced = replaceFrontmatterBody(baseRaw, pendingYaml);
        if (!replaced.ok) {
          if (replaced.reason === "fence-injection") {
            yamlBlockedRef.current = true;
            if (!fromUnmount && mountedRef.current) {
              setYamlError(m(msg("YAML body cannot contain standalone --- or ... lines.")));
            }
          }
          return false;
        }
        baseRaw = replaced.raw;
      } else {
        if (hasInteriorFrontmatterFenceMarker(pendingYaml)) {
          yamlBlockedRef.current = true;
          if (!fromUnmount && mountedRef.current) {
            setYamlError(m(msg("YAML body cannot contain standalone --- or ... lines.")));
          }
          return false;
        }
        baseRaw = pendingYaml;
      }
      yamlBlockedRef.current = false;
      if (!fromUnmount && mountedRef.current) {
        setYamlError(null);
      }
    }

    const pendingEntries = [...dirtyScalarsRef.current.entries()];
    if (pendingEntries.length > 0) {
      dirtyScalarsRef.current = new Map();
      for (const [key, entry] of pendingEntries) {
        const coerced = coerceScalarInput(entry.kind, entry.value);
        if (!coerced.valid) continue;
        baseRaw = applyFrontmatterMutation(baseRaw, {
          type: "set-scalar",
          key,
          value: coerced.value,
        });
      }
      if (!fromUnmount && mountedRef.current) {
        setScalarDrafts((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const [key, entry] of pendingEntries) {
            if (next.get(key) === entry.value) {
              next.delete(key);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }

    commitRaw(baseRaw, fromUnmount);
    return true;
  };

  const flushPendingDrafts = (fromUnmount = false): boolean => {
    clearDebounceTimer();
    return applyPendingToRaw(fromUnmount);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- updates imperative flush callback ref for mode switches and unmount cleanup.
  useLayoutEffect(() => {
    flushHandlerRef.current = flushPendingDrafts;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers synchronous pre-source flush hook with LinxMarkdownSurface.
  useLayoutEffect(() => {
    mountedRef.current = true;
    const register = options.registerFlushHandler;
    const unregister = register ? register(() => flushHandlerRef.current(false)) : undefined;
    return () => {
      mountedRef.current = false;
      unregister?.();
      flushHandlerRef.current(true);
    };
  }, [options.registerFlushHandler]);

  const scheduleFlush = () => {
    clearDebounceTimer();
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      applyPendingToRaw(false);
    }, DRAFT_DEBOUNCE_MS);
  };

  const commitDiscreteMutation = (mutation: FrontmatterMutation) => {
    if (!isEditableRef.current || editor.isDestroyed) return;
    flushPendingDrafts(false);
    const nextRaw = applyFrontmatterMutation(currentRawRef.current, mutation);
    commitRaw(nextRaw, false);
  };

  const handleToggleCollapse = () => {
    const nextCollapsed = !collapsed;
    setCollapsed(nextCollapsed);
    if (docKey.length > 0) {
      frontmatterCollapseByDocKey.set(docKey, nextCollapsed);
    }
  };

  const liveParse = resolveLiveYamlParse(raw, parsed, yamlDraft);
  const effectiveViewMode: ViewMode =
    parsed.mode === "yaml-locked" || viewMode === "yaml" ? "yaml" : "table";

  const handleSwitchMode = (nextMode: ViewMode) => {
    if (nextMode === effectiveViewMode) return;
    if (!flushPendingDrafts(false)) return;
    setScalarDrafts(new Map());
    setTagDrafts(new Map());
    setNumberErrors(new Map());
    if (nextMode === "table") {
      if (parseFrontmatter(currentRawRef.current).mode !== "table") {
        return;
      }
      setYamlDraft(null);
      setYamlError(null);
      yamlBlockedRef.current = false;
    }
    setViewMode(nextMode);
  };

  const isComposingEvent = (event: { readonly nativeEvent?: { readonly isComposing?: boolean } }) =>
    composingRef.current || event.nativeEvent?.isComposing === true;

  const handleCompositionStart = () => {
    composingRef.current = true;
    flushOnNextYamlChangeRef.current = false;
    clearDebounceTimer();
  };

  const handleCompositionEnd = (onReady?: () => void) => {
    composingRef.current = false;
    onReady?.();
  };

  const handleScalarChange = (field: FrontmatterField, nextText: string) => {
    setScalarDrafts((prev) => {
      const next = new Map(prev);
      next.set(field.key, nextText);
      return next;
    });
    const coerced = coerceScalarInput(field.kind, nextText);
    if (field.kind === "number") {
      setNumberErrors((prev) => {
        const next = new Map(prev);
        next.set(field.key, !coerced.valid);
        return next;
      });
    }
    if (!coerced.valid) {
      const nextDirty = new Map(dirtyScalarsRef.current);
      nextDirty.delete(field.key);
      dirtyScalarsRef.current = nextDirty;
      clearDebounceTimer();
      return;
    }
    const nextDirty = new Map(dirtyScalarsRef.current);
    nextDirty.set(field.key, { kind: field.kind, value: nextText });
    dirtyScalarsRef.current = nextDirty;
    if (field.kind === "number" && nextText.trim().length === 0) {
      // Keep the numeric row stable across an idle pause while clearing so typing digits emits a number.
      clearDebounceTimer();
      return;
    }
    if (!composingRef.current) {
      scheduleFlush();
    }
  };

  const handleScalarBlur = (field: FrontmatterField) => {
    if (composingRef.current) return;
    const draft = scalarDrafts.get(field.key);
    if (
      draft !== undefined &&
      field.kind === "number" &&
      !coerceScalarInput("number", draft).valid
    ) {
      setScalarDrafts((prev) => {
        const next = new Map(prev);
        next.delete(field.key);
        return next;
      });
      setNumberErrors((prev) => {
        const next = new Map(prev);
        next.set(field.key, false);
        return next;
      });
      return;
    }
    flushPendingDrafts(false);
  };

  const handleYamlChange = (nextText: string, hasFence: boolean) => {
    const shouldFlushNow = flushOnNextYamlChangeRef.current;
    flushOnNextYamlChangeRef.current = false;
    setYamlDraft(nextText);
    const hasFenceInjection = hasFence
      ? (() => {
          const check = replaceFrontmatterBody(currentRawRef.current, nextText);
          return !check.ok && check.reason === "fence-injection";
        })()
      : hasInteriorFrontmatterFenceMarker(nextText);

    if (hasFenceInjection) {
      setYamlError(m(msg("YAML body cannot contain standalone --- or ... lines.")));
      dirtyYamlRef.current = null;
      yamlBlockedRef.current = true;
      clearDebounceTimer();
      return;
    }
    yamlBlockedRef.current = false;
    setYamlError(null);
    dirtyYamlRef.current = nextText;
    if (!composingRef.current) {
      if (shouldFlushNow) {
        flushPendingDrafts(false);
      } else {
        scheduleFlush();
      }
    }
  };

  const handleCommitNewTag = (field: FrontmatterField) => {
    if (composingRef.current) return;
    const draft = (tagDrafts.get(field.key) ?? "").trim();
    const currentTags = Array.isArray(field.value) ? field.value : [];
    setTagDrafts((prev) => {
      const next = new Map(prev);
      next.set(field.key, "");
      return next;
    });
    if (draft.length === 0 || /[\r\n]/u.test(draft) || currentTags.includes(draft)) {
      return;
    }
    commitDiscreteMutation({
      type: "set-tags",
      key: field.key,
      items: [...currentTags, draft],
    });
  };

  const handleTagInputKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    field: FrontmatterField,
  ) => {
    if (isComposingEvent(event)) return;
    const currentTags = Array.isArray(field.value) ? field.value : [];
    const draft = tagDrafts.get(field.key) ?? "";
    const isMod = event.metaKey || event.ctrlKey;
    if (
      isMod &&
      !event.altKey &&
      draft.length === 0 &&
      isEditableRef.current &&
      editor.isEditable &&
      !editor.isDestroyed
    ) {
      const lowerKey = event.key.toLowerCase();
      if (lowerKey === "z" && !event.shiftKey) {
        event.preventDefault();
        editor.commands.undo();
        return;
      }
      if ((lowerKey === "z" && event.shiftKey) || (lowerKey === "y" && !event.shiftKey)) {
        event.preventDefault();
        editor.commands.redo();
        return;
      }
    }
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      handleCommitNewTag(field);
      return;
    }
    if (event.key === "Backspace" && draft.length === 0 && currentTags.length > 0) {
      event.preventDefault();
      commitDiscreteMutation({
        type: "set-tags",
        key: field.key,
        items: currentTags.slice(0, -1),
      });
    }
  };

  const handleOpenLinkField = (field: FrontmatterField) => {
    const rawValue =
      scalarDrafts.get(field.key) ?? (typeof field.value === "string" ? field.value : "");
    const value = rawValue.trim();
    if (value.length === 0) return;
    const subtype = classifyFrontmatterLinkSubtype(value);
    if (subtype === "url") {
      options.onOpenUrl?.(value);
      return;
    }
    if (subtype === "wikilink") {
      const inner = value.slice(2, -2);
      const target = inner.split("|", 1)[0]?.trim() ?? "";
      if (target.length > 0) options.onOpenWikiLink?.(target);
      return;
    }
    if (subtype === "path") {
      options.onOpenRelativePath?.(value);
    }
  };

  const handleSubmitNewField = () => {
    if (!isEditableRef.current || composingRef.current) return;
    const trimmedKey = newKey.trim();
    if (trimmedKey.length === 0 || /[\r\n]/u.test(trimmedKey) || trimmedKey === "<<") {
      setAddError(m(msg("Enter a valid property name.")));
      return;
    }
    if (parsed.mode !== "table") return;
    if (parsed.fields.some((field) => field.key === trimmedKey)) {
      setAddError(m(msg("A property with this name already exists.")));
      return;
    }

    let payloadValue: string | number | boolean | readonly string[];
    if (newKind === "boolean") {
      payloadValue = newBoolValue;
    } else if (newKind === "number") {
      const trimmed = newTextValue.trim();
      if (trimmed.length === 0) {
        payloadValue = "";
      } else {
        const numeric = parseExactSafeNumber(trimmed);
        if (numeric === null) {
          setAddError(m(msg("Enter a valid number.")));
          return;
        }
        payloadValue = numeric;
      }
    } else if (newKind === "tags") {
      payloadValue = newTextValue
        .split(",")
        .map((item) => item.trim())
        .filter((item, index, list) => item.length > 0 && list.indexOf(item) === index);
    } else if (newKind === "date") {
      const trimmed = newTextValue.trim();
      if (trimmed.length > 0 && !isValidCalendarDate(trimmed)) {
        setAddError(m(msg("Use YYYY-MM-DD date format.")));
        return;
      }
      payloadValue = trimmed;
    } else {
      payloadValue = newTextValue;
    }

    commitDiscreteMutation({
      type: "add-field",
      key: trimmedKey,
      kind: newKind,
      value: payloadValue,
    });
    setAddingField(false);
    setNewKey("");
    setNewTextValue("");
    setNewBoolValue(false);
    setAddError(null);
  };

  const handleWrapperKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isEditableRef.current || !editor.isEditable || editor.isDestroyed) return;
    const target = event.target as HTMLElement | null;
    const isTextInput =
      target !== null &&
      (target.tagName === "TEXTAREA" ||
        (target.tagName === "INPUT" && (target as HTMLInputElement).type !== "checkbox"));
    if (isTextInput) return;

    const isMod = event.metaKey || event.ctrlKey;
    if (!isMod || event.altKey) return;
    const lowerKey = event.key.toLowerCase();
    if (lowerKey === "z" && !event.shiftKey) {
      event.preventDefault();
      editor.commands.undo();
    } else if ((lowerKey === "z" && event.shiftKey) || (lowerKey === "y" && !event.shiftKey)) {
      event.preventDefault();
      editor.commands.redo();
    }
  };

  const fields = parsed.mode === "table" ? parsed.fields : [];
  const collapsedSummary = formatCollapsedSummary(fields);
  const fenceInfo =
    parsed.mode === "table"
      ? {
          openFence: parsed.openFence,
          closeFence: parsed.closeFence,
          newline: parsed.newline,
          body: parsed.body,
        }
      : (parsed.fence ?? null);
  const yamlTextareaValue = yamlDraft ?? (fenceInfo !== null ? fenceInfo.body : raw);
  const lockBannerMessage = yamlError ?? lockReasonCopy(liveParse, resolveMessage);

  return (
    <NodeViewWrapper
      className="my-2 text-xs text-foreground"
      data-linx-raw-block="frontmatter"
      data-linx-frontmatter-mode={effectiveViewMode}
      contentEditable={false}
      onKeyDown={handleWrapperKeyDown}
    >
      <div className="flex items-center justify-between gap-2 py-1">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          aria-expanded={!collapsed}
          data-testid="linx-frontmatter-collapse-toggle"
          onClick={handleToggleCollapse}
        >
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0" />
          )}
          <span className="shrink-0">
            {gt("Properties", { $context: "Markdown frontmatter properties section heading" })}
          </span>
          {parsed.mode === "table" ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground">
              {fields.length}
            </span>
          ) : null}
          {collapsed && collapsedSummary.length > 0 ? (
            <span className="min-w-0 truncate pl-1 font-normal text-muted-foreground/80">
              {collapsedSummary}
            </span>
          ) : null}
        </button>

        <div
          className="inline-flex shrink-0 items-center rounded-md border border-border/60 bg-muted/40 p-0.5"
          role="group"
          aria-label={gt("Property view mode")}
        >
          <button
            type="button"
            data-testid="linx-frontmatter-mode-table"
            aria-pressed={effectiveViewMode === "table"}
            disabled={liveParse.mode === "yaml-locked"}
            className={cn(
              "rounded-sm px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45",
              effectiveViewMode === "table"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => handleSwitchMode("table")}
          >
            {gt("Table", { $context: "Frontmatter property table view mode" })}
          </button>
          <button
            type="button"
            data-testid="linx-frontmatter-mode-yaml"
            aria-pressed={effectiveViewMode === "yaml"}
            className={cn(
              "rounded-sm px-2 py-0.5 text-2xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
              effectiveViewMode === "yaml"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => handleSwitchMode("yaml")}
          >
            YAML
          </button>
        </div>
      </div>

      {collapsed ? null : (
        <div className="pt-1 pb-2">
          {lockBannerMessage !== null && effectiveViewMode === "yaml" ? (
            <div
              role="status"
              data-testid="linx-frontmatter-yaml-warning"
              className="mb-2 flex items-center gap-1.5 rounded-md border border-warning/32 bg-warning-surface px-2.5 py-1 text-2xs text-warning-foreground"
            >
              <AlertTriangle className="size-3.5 shrink-0" />
              <span>{lockBannerMessage}</span>
            </div>
          ) : null}

          {effectiveViewMode === "yaml" ? (
            <textarea
              className="block max-h-72 min-h-24 w-full resize-y rounded-md border border-border bg-muted/25 px-2.5 py-2 font-mono text-xs text-foreground outline-none focus-visible:border-ring"
              spellCheck={false}
              data-testid="linx-frontmatter-yaml-editor"
              aria-label={gt("Frontmatter YAML")}
              value={yamlTextareaValue}
              readOnly={!isEditable}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={(event) => {
                const targetValue = event.currentTarget.value;
                handleCompositionEnd(() => handleYamlChange(targetValue, fenceInfo !== null));
              }}
              onChange={(event) => handleYamlChange(event.target.value, fenceInfo !== null)}
              onKeyDown={(event) => {
                if (isComposingEvent(event) || event.key !== "Enter" || !isEditableRef.current) {
                  return;
                }
                if (event.metaKey || event.ctrlKey) {
                  event.preventDefault();
                  flushOnNextYamlChangeRef.current = false;
                  flushPendingDrafts(false);
                  return;
                }
                flushOnNextYamlChangeRef.current = true;
              }}
              onBlur={() => {
                flushOnNextYamlChangeRef.current = false;
                if (!composingRef.current) flushPendingDrafts(false);
              }}
            />
          ) : (
            <div className="flex flex-col gap-0.5" data-testid="linx-frontmatter-table">
              {fields.map((field) => (
                <div
                  key={`${field.index}:${field.key}`}
                  data-testid={`linx-frontmatter-row-${field.key}`}
                  className="group/row flex min-h-7 items-start gap-2 rounded-md px-1.5 py-0.5 hover:bg-muted/40 focus-within:bg-muted/40"
                >
                  <div className="flex h-6 w-31 shrink-0 items-center gap-1.5 text-muted-foreground">
                    <FieldKindIcon kind={field.kind} />
                    <span className="truncate text-xs font-medium">{field.key}</span>
                  </div>

                  <div className="flex min-h-6 min-w-0 flex-1 items-center gap-1.5">
                    <FrontmatterFieldControl
                      field={field}
                      isEditable={isEditable}
                      scalarDraft={scalarDrafts.get(field.key)}
                      tagDraft={tagDrafts.get(field.key) ?? ""}
                      hasNumberError={
                        field.kind === "number" && numberErrors.get(field.key) === true
                      }
                      isComposingEvent={isComposingEvent}
                      onCompositionStart={handleCompositionStart}
                      onCompositionEnd={handleCompositionEnd}
                      onScalarChange={handleScalarChange}
                      onScalarBlur={handleScalarBlur}
                      onFlushNow={() => flushPendingDrafts(false)}
                      onCommitDiscrete={commitDiscreteMutation}
                      onTagDraftChange={(key, val) =>
                        setTagDrafts((prev) => {
                          const next = new Map(prev);
                          next.set(key, val);
                          return next;
                        })
                      }
                      onTagInputKeyDown={handleTagInputKeyDown}
                      onCommitNewTag={handleCommitNewTag}
                      onOpenLink={handleOpenLinkField}
                      onEditComplexInYaml={() => handleSwitchMode("yaml")}
                    />
                  </div>

                  {isEditable && field.kind !== "complex" ? (
                    <span className="mt-1 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-within:opacity-100">
                      <Button
                        type="button"
                        size="icon-tiny"
                        variant="ghost-destructive"
                        aria-label={gt("Delete property {key}", { key: field.key })}
                        data-testid={`linx-frontmatter-delete-${field.key}`}
                        onClick={() =>
                          commitDiscreteMutation({ type: "delete-field", key: field.key })
                        }
                      >
                        <Trash2 />
                      </Button>
                    </span>
                  ) : null}
                </div>
              ))}

              {isEditable && addingField ? (
                <div
                  className="mt-1 flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2 py-1.5"
                  data-testid="linx-frontmatter-add-form"
                >
                  <input
                    type="text"
                    className="h-6 w-28 rounded-sm border border-border bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring"
                    placeholder={gt("Property name")}
                    aria-label={gt("Property name")}
                    value={newKey}
                    onCompositionStart={handleCompositionStart}
                    onCompositionEnd={() => handleCompositionEnd()}
                    onChange={(event) => {
                      setNewKey(event.target.value);
                      setAddError(null);
                    }}
                    onKeyDown={(event) => {
                      if (isComposingEvent(event)) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleSubmitNewField();
                      } else if (event.key === "Escape") {
                        setAddingField(false);
                        setAddError(null);
                      }
                    }}
                  />
                  <select
                    className="h-6 rounded-sm border border-border bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring"
                    aria-label={gt("Property type")}
                    value={newKind}
                    onChange={(event) => {
                      setNewKind(event.target.value as AddableFieldKind);
                      setAddError(null);
                    }}
                  >
                    <option value="text">
                      {gt("Text", { $context: "Frontmatter property type" })}
                    </option>
                    <option value="number">
                      {gt("Number", { $context: "Frontmatter property type" })}
                    </option>
                    <option value="date">
                      {gt("Date", { $context: "Frontmatter property type" })}
                    </option>
                    <option value="boolean">
                      {gt("Boolean", { $context: "Frontmatter property type" })}
                    </option>
                    <option value="tags">
                      {gt("Tags", { $context: "Frontmatter property type" })}
                    </option>
                  </select>
                  {newKind === "boolean" ? (
                    <Checkbox
                      checked={newBoolValue}
                      aria-label={gt("Initial boolean value")}
                      onCheckedChange={(checked) => setNewBoolValue(Boolean(checked))}
                    />
                  ) : (
                    <input
                      type={newKind === "date" ? "date" : "text"}
                      inputMode={newKind === "number" ? "decimal" : undefined}
                      className="h-6 min-w-32 flex-1 rounded-sm border border-border bg-background px-1.5 text-xs text-foreground outline-none focus-visible:border-ring"
                      placeholder={
                        newKind === "tags"
                          ? gt("Comma-separated tags")
                          : gt("Value", { $context: "New frontmatter property initial value" })
                      }
                      aria-label={gt("Property value")}
                      value={newTextValue}
                      onCompositionStart={handleCompositionStart}
                      onCompositionEnd={() => handleCompositionEnd()}
                      onChange={(event) => {
                        setNewTextValue(event.target.value);
                        setAddError(null);
                      }}
                      onKeyDown={(event) => {
                        if (isComposingEvent(event)) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          handleSubmitNewField();
                        } else if (event.key === "Escape") {
                          setAddingField(false);
                          setAddError(null);
                        }
                      }}
                    />
                  )}
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    data-testid="linx-frontmatter-add-confirm"
                    onClick={handleSubmitNewField}
                  >
                    {gt("Add", { $context: "Confirm adding a frontmatter property" })}
                  </Button>
                  <Button
                    type="button"
                    size="icon-tiny"
                    variant="ghost"
                    aria-label={gt("Cancel")}
                    onClick={() => {
                      setAddingField(false);
                      setAddError(null);
                    }}
                  >
                    <X />
                  </Button>
                  {addError === null ? null : (
                    <span className="basis-full text-2xs text-destructive" role="alert">
                      {addError}
                    </span>
                  )}
                </div>
              ) : null}

              {isEditable && !addingField ? (
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="linx-frontmatter-add-trigger"
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => {
                      setAddingField(true);
                      setAddError(null);
                    }}
                  >
                    <Plus className="size-3.5" />
                    <span>{gt("Add property")}</span>
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </NodeViewWrapper>
  );
}

function resolveLiveYamlParse(
  raw: string,
  committed: FrontmatterParseResult,
  yamlDraft: string | null,
): FrontmatterParseResult {
  if (yamlDraft === null) return committed;
  const hasFence =
    committed.mode === "table" ||
    (committed.mode === "yaml-locked" && committed.fence !== undefined);
  if (!hasFence) {
    if (hasInteriorFrontmatterFenceMarker(yamlDraft)) {
      return {
        mode: "yaml-locked",
        reason: "unsupported-yaml-feature",
        errorMessage: null,
        raw,
      };
    }
    return parseFrontmatter(yamlDraft);
  }
  const replaced = replaceFrontmatterBody(raw, yamlDraft);
  if (!replaced.ok) {
    return {
      mode: "yaml-locked",
      reason: replaced.reason === "fence-injection" ? "unsupported-yaml-feature" : "invalid-fence",
      errorMessage: null,
      raw,
      ...(committed.mode === "table"
        ? {
            fence: {
              openFence: committed.openFence,
              closeFence: committed.closeFence,
              newline: committed.newline,
              body: committed.body,
            },
          }
        : committed.fence === undefined
          ? {}
          : { fence: committed.fence }),
    };
  }
  return parseFrontmatter(replaced.raw);
}

function FrontmatterFieldControl({
  field,
  isEditable,
  scalarDraft,
  tagDraft,
  hasNumberError,
  isComposingEvent,
  onCompositionStart,
  onCompositionEnd,
  onScalarChange,
  onScalarBlur,
  onFlushNow,
  onCommitDiscrete,
  onTagDraftChange,
  onTagInputKeyDown,
  onCommitNewTag,
  onOpenLink,
  onEditComplexInYaml,
}: {
  readonly field: FrontmatterField;
  readonly isEditable: boolean;
  readonly scalarDraft: string | undefined;
  readonly tagDraft: string;
  readonly hasNumberError: boolean;
  readonly isComposingEvent: (event: {
    readonly nativeEvent?: { readonly isComposing?: boolean };
  }) => boolean;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (onReady?: () => void) => void;
  readonly onScalarChange: (field: FrontmatterField, nextText: string) => void;
  readonly onScalarBlur: (field: FrontmatterField) => void;
  readonly onFlushNow: () => void;
  readonly onCommitDiscrete: (mutation: FrontmatterMutation) => void;
  readonly onTagDraftChange: (key: string, val: string) => void;
  readonly onTagInputKeyDown: (
    event: KeyboardEvent<HTMLInputElement>,
    field: FrontmatterField,
  ) => void;
  readonly onCommitNewTag: (field: FrontmatterField) => void;
  readonly onOpenLink: (field: FrontmatterField) => void;
  readonly onEditComplexInYaml: () => void;
}) {
  const gt = useGT();

  if (field.kind === "complex") {
    return (
      <button
        type="button"
        data-testid={`linx-frontmatter-complex-${field.key}`}
        className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-border px-2 py-0.5 text-xs text-muted-foreground hover:border-foreground/30 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onClick={onEditComplexInYaml}
      >
        <Braces className="size-3" />
        <span>{gt("Complex value · Edit in YAML")}</span>
      </button>
    );
  }

  if (field.kind === "boolean") {
    return (
      <Checkbox
        checked={field.value === true}
        disabled={!isEditable}
        aria-label={field.key}
        onCheckedChange={(checked) =>
          onCommitDiscrete({
            type: "set-scalar",
            key: field.key,
            value: Boolean(checked),
          })
        }
      />
    );
  }

  if (field.kind === "tags") {
    const items = Array.isArray(field.value) ? field.value : [];
    const seenTags = new Map<string, number>();
    return (
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 py-0.5">
        {items.map((tag, tagPosition) => {
          const occurrence = (seenTags.get(tag) ?? 0) + 1;
          seenTags.set(tag, occurrence);
          return (
            <span
              key={`${tag}\u0000${occurrence}`}
              data-testid={`linx-frontmatter-tag-${field.key}-${tag}`}
              className="inline-flex max-w-48 items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-foreground"
            >
              <span className="truncate">{tag}</span>
              {isEditable ? (
                <button
                  type="button"
                  aria-label={gt("Remove {tag}", { tag })}
                  className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-background/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={() =>
                    onCommitDiscrete({
                      type: "set-tags",
                      key: field.key,
                      items: items.filter((_, candidateIdx) => candidateIdx !== tagPosition),
                    })
                  }
                >
                  <X className="size-2.5" />
                </button>
              ) : null}
            </span>
          );
        })}
        {isEditable ? (
          <input
            type="text"
            className="h-5 min-w-20 flex-1 rounded-sm bg-transparent px-1 text-xs text-foreground outline-none placeholder:text-muted-foreground/70 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
            placeholder={gt("Add tag")}
            aria-label={field.key}
            value={tagDraft}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={(event: CompositionEvent<HTMLInputElement>) => {
              const targetVal = event.currentTarget.value;
              onCompositionEnd(() => onTagDraftChange(field.key, targetVal));
            }}
            onChange={(event) => onTagDraftChange(field.key, event.target.value)}
            onKeyDown={(event) => onTagInputKeyDown(event, field)}
            onBlur={() => onCommitNewTag(field)}
          />
        ) : null}
      </div>
    );
  }

  const scalarString =
    scalarDraft ?? (field.value === null || field.value === undefined ? "" : String(field.value));

  if (field.kind === "link") {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <input
          type="text"
          className="h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1 font-mono text-xs text-warning-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-75"
          aria-label={field.key}
          disabled={!isEditable}
          value={scalarString}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={(event) => {
            const targetVal = event.currentTarget.value;
            onCompositionEnd(() => onScalarChange(field, targetVal));
          }}
          onChange={(event) => onScalarChange(field, event.target.value)}
          onKeyDown={(event) => {
            if (!isComposingEvent(event) && event.key === "Enter") {
              event.preventDefault();
              onFlushNow();
            }
          }}
          onBlur={() => onScalarBlur(field)}
        />
        <Button
          type="button"
          size="icon-tiny"
          variant="ghost-muted"
          aria-label={gt("Open {key}", { key: field.key })}
          data-testid={`linx-frontmatter-open-${field.key}`}
          onClick={() => onOpenLink(field)}
        >
          <ArrowUpRight />
        </Button>
      </div>
    );
  }

  return (
    <input
      type={field.kind === "date" ? "date" : "text"}
      inputMode={field.kind === "number" ? "decimal" : undefined}
      aria-label={field.key}
      aria-invalid={hasNumberError || undefined}
      disabled={!isEditable}
      placeholder={
        field.kind === "text"
          ? gt("Empty", { $context: "Placeholder for empty frontmatter property" })
          : undefined
      }
      className={cn(
        "h-6 min-w-0 flex-1 rounded-sm bg-transparent px-1 text-xs text-foreground outline-none placeholder:text-muted-foreground/50 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-75",
        (field.kind === "number" || field.kind === "date") && "font-mono tabular-nums",
        hasNumberError && "ring-1 ring-destructive ring-inset",
      )}
      value={scalarString}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={(event) => {
        const targetVal = event.currentTarget.value;
        onCompositionEnd(() => onScalarChange(field, targetVal));
      }}
      onChange={(event) => onScalarChange(field, event.target.value)}
      onKeyDown={(event) => {
        if (!isComposingEvent(event) && event.key === "Enter") {
          event.preventDefault();
          onFlushNow();
        }
      }}
      onBlur={() => onScalarBlur(field)}
    />
  );
}

function FieldKindIcon({ kind }: { readonly kind: FrontmatterFieldKind }) {
  switch (kind) {
    case "number":
      return <Hash className="size-3.5 shrink-0" />;
    case "date":
      return <Calendar className="size-3.5 shrink-0" />;
    case "boolean":
      return <CheckSquare className="size-3.5 shrink-0" />;
    case "tags":
      return <Tags className="size-3.5 shrink-0" />;
    case "link":
      return <Link2 className="size-3.5 shrink-0" />;
    case "complex":
      return <Braces className="size-3.5 shrink-0" />;
    case "text":
      return <AlignLeft className="size-3.5 shrink-0" />;
  }
}

function parseExactSafeNumber(trimmed: string): number | null {
  if (trimmed.length === 0 || !FINITE_NUMBER_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  if (DECIMAL_INT_PATTERN.test(trimmed)) {
    try {
      const big = BigInt(trimmed);
      if (
        big > BigInt(Number.MAX_SAFE_INTEGER) ||
        big < BigInt(Number.MIN_SAFE_INTEGER) ||
        !Number.isSafeInteger(parsed)
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  if (parsed === 0 && /[1-9]/u.test(trimmed.split(/[eE]/u)[0] ?? "")) {
    return null;
  }
  return parsed;
}

function coerceScalarInput(
  kind: FrontmatterFieldKind,
  text: string,
): { readonly valid: true; readonly value: string | number | null } | { readonly valid: false } {
  if (kind === "number") {
    const trimmed = text.trim();
    if (trimmed.length === 0) return { valid: true, value: null };
    const parsed = parseExactSafeNumber(trimmed);
    return parsed !== null ? { valid: true, value: parsed } : { valid: false };
  }
  if (kind === "date") {
    const trimmed = text.trim();
    if (trimmed.length === 0) return { valid: true, value: "" };
    return isValidCalendarDate(trimmed) ? { valid: true, value: trimmed } : { valid: false };
  }
  if (/[\r\n]/u.test(text)) return { valid: false };
  return { valid: true, value: text };
}

function formatCollapsedSummary(fields: readonly FrontmatterField[]): string {
  const parts: string[] = [];
  for (const field of fields) {
    if (field.kind === "complex") continue;
    if (field.kind === "tags") {
      const tags = Array.isArray(field.value) ? field.value : [];
      if (tags.length > 0) parts.push(`${field.key}: ${tags.slice(0, 2).join(", ")}`);
    } else if (field.value !== null && field.value !== "") {
      parts.push(`${field.key}: ${String(field.value)}`);
    }
    if (parts.length >= 3) break;
  }
  return parts.join(" · ");
}

function lockReasonCopy(parsed: FrontmatterParseResult, resolve: MessageResolver): string | null {
  if (parsed.mode !== "yaml-locked") return null;
  switch (parsed.reason) {
    case "invalid-fence":
      return resolve(msg("Invalid frontmatter fences; edit raw YAML until fixed."));
    case "syntax-error":
      return resolve(msg("YAML syntax error; fix to switch back to Table."));
    case "non-map-root":
      return resolve(msg("Frontmatter root must be a YAML mapping to use Table view."));
    case "flow-map-root":
      return resolve(msg("Flow mapping syntax is locked to YAML view."));
    case "duplicate-key":
      return resolve(msg("Duplicate YAML keys detected; fix to switch back to Table."));
    case "unsupported-yaml-feature":
      return resolve(msg("Advanced YAML syntax is locked to YAML view."));
  }
}
