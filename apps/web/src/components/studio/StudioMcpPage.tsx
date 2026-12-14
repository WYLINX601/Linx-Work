import { StudioSync, StudioMcpWorkbench } from "./StudioSync";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type LinxMcpConnectionSummary,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlugIcon, PlusIcon, SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { m } from "../../i18n/messages";
import {
  disableConnection,
  linxMcpConnection,
  linxMcpConnections,
  saveConnection,
  testConnection,
} from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import {
  StudioIndexItem,
  StudioMasterDetailLayout,
  StudioPermissionNotice,
  StudioSectionCard,
  StudioViewHeader,
} from "./StudioShellChrome";

export function StudioMcpPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const connections = useEnvironmentQuery(linxMcpConnections({ environmentId, input: {} }));

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [matrix, setMatrix] = useState(false);
  const [creating, setCreating] = useState(false);

  const list = connections.data ?? [];
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const visibleConnections = list.filter((connection) => {
    if (!normalizedQuery) return true;
    return `${connection.name}\n${connection.endpoint}`
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  });

  const effectiveSelectedId = creating
    ? null
    : (selectedId ?? visibleConnections[0]?.connectionId ?? list[0]?.connectionId ?? null);

  const selectedConnection =
    effectiveSelectedId === null
      ? null
      : (list.find((connection) => connection.connectionId === effectiveSelectedId) ?? null);

  const showEditor = creating || selectedConnection !== null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioViewHeader
        title={gt("MCP connections")}
        description={gt(
          "Manage stdio, SSE and Streamable HTTP connections. Syncing a connection does not grant Expert access.",
        )}
        actions={
          <Button
            size="sm"
            disabled={!canManage}
            onClick={() => {
              setMatrix(false);
              setCreating(true);
              setSelectedId(null);
            }}
          >
            <PlusIcon className="size-3.5" />
            {gt("New connection")}
          </Button>
        }
      />
      <div className="flex gap-2 border-b px-5 py-2">
        <Button
          size="sm"
          variant={matrix ? "ghost" : "secondary"}
          aria-pressed={!matrix}
          onClick={() => setMatrix(false)}
        >
          {gt("MCP connections")}
        </Button>
        <Button
          size="sm"
          variant={matrix ? "secondary" : "ghost"}
          aria-pressed={matrix}
          onClick={() => setMatrix(true)}
        >
          {gt("Cross-agent sync")}
        </Button>
      </div>
      {matrix && (
        <div className="min-h-0 flex-1 overflow-auto p-5">
          <StudioSync
            kind="mcp"
            environmentId={environmentId}
            canManage={canManage}
            refresh={connections.refresh}
          />
        </div>
      )}
      <div className={matrix ? "hidden" : "flex min-h-0 flex-1"}>
        <StudioMasterDetailLayout
          index={
            <>
              <div className="border-b border-border/60 p-3">
                <div className="flex h-8 items-center gap-2 rounded-md border border-border/70 bg-background px-2">
                  <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type="text"
                    aria-label={gt("Search MCP connections")}
                    placeholder={gt("Search MCP connections")}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                  />
                  {searchQuery ? (
                    <button
                      type="button"
                      aria-label={gt("Clear search")}
                      onClick={() => setSearchQuery("")}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <XIcon className="size-3" />
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {connections.isPending ? (
                  <div className="flex items-center justify-center py-8">
                    <Spinner />
                  </div>
                ) : null}
                <ul className="space-y-1">
                  {creating ? (
                    <li className="list-none">
                      <StudioIndexItem selected draft onClick={() => setCreating(true)}>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {gt("New connection")}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {gt("Unsaved draft")}
                          </span>
                        </span>
                        <Badge size="sm" variant="secondary">
                          {gt("Draft")}
                        </Badge>
                      </StudioIndexItem>
                    </li>
                  ) : null}
                  {visibleConnections.map((connection) => (
                    <li key={connection.connectionId} className="list-none">
                      <StudioIndexItem
                        selected={!creating && effectiveSelectedId === connection.connectionId}
                        onClick={() => {
                          setCreating(false);
                          setSelectedId(connection.connectionId);
                        }}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {connection.name}
                          </span>
                          <span className="block truncate text-xs text-muted-foreground">
                            <T>
                              v<Var>{connection.currentRevision}</Var> ·{" "}
                              <Var>{connection.toolCount}</Var> tools ·{" "}
                              <Var>
                                {connection.authKind === "bearer" ? gt("Bearer") : gt("No auth")}
                              </Var>
                            </T>
                          </span>
                          <span className="block truncate font-mono text-2xs text-muted-foreground/80">
                            {connection.endpoint}
                          </span>
                        </span>
                        {connection.disabled ? (
                          <Badge size="sm" variant="secondary">
                            {gt("Disabled")}
                          </Badge>
                        ) : null}
                      </StudioIndexItem>
                    </li>
                  ))}
                </ul>
                {!connections.isPending && !creating && visibleConnections.length === 0 ? (
                  <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                    {normalizedQuery
                      ? gt("No matching MCP connections.")
                      : gt("No MCP connections configured.")}
                  </p>
                ) : null}
              </div>
            </>
          }
          editor={
            !showEditor ? (
              <Empty className="flex-1">
                <EmptyMedia variant="icon">
                  <PlugIcon />
                </EmptyMedia>
                <EmptyHeader>
                  <EmptyTitle>{gt("No MCP connections yet")}</EmptyTitle>
                  <EmptyDescription>
                    {gt(
                      "Add a Streamable HTTP MCP connection to discover and grant tools to Experts.",
                    )}
                  </EmptyDescription>
                </EmptyHeader>
                <Button
                  size="sm"
                  disabled={!canManage}
                  onClick={() => {
                    setCreating(true);
                    setSelectedId(null);
                  }}
                >
                  <PlusIcon className="size-3.5" />
                  {gt("New connection")}
                </Button>
              </Empty>
            ) : (
              <StudioMcpEditor
                key={
                  creating
                    ? "new"
                    : `${selectedConnection?.connectionId}:${selectedConnection?.currentRevision}:${selectedConnection?.disabled ? "disabled" : "active"}`
                }
                environmentId={environmentId}
                canManage={canManage}
                initial={creating ? null : selectedConnection}
                onSaved={(savedConnectionId) => {
                  setCreating(false);
                  if (savedConnectionId) setSelectedId(savedConnectionId);
                  connections.refresh();
                }}
                onDisabled={() => {
                  connections.refresh();
                }}
                onCancel={creating ? () => setCreating(false) : undefined}
              />
            )
          }
        />
      </div>
    </div>
  );
}

function StudioMcpEditor({
  environmentId,
  canManage,
  initial,
  onSaved,
  onDisabled,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly canManage: boolean;
  readonly initial: LinxMcpConnectionSummary | null;
  readonly onSaved: (connectionId?: string) => void;
  readonly onDisabled: () => void;
  readonly onCancel?: (() => void) | undefined;
}) {
  const gt = useGT();
  const mf = useMessages();
  const canTestKeptToken =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .linxStudioV2 === true;
  const [name, setName] = useState(initial?.name ?? "");
  const [endpoint, setEndpoint] = useState(initial?.endpoint ?? "");
  const [authMode, setAuthMode] = useState<"none" | "bearer" | "keep">(
    initial === null ? "none" : initial.authKind === "bearer" ? "keep" : "none",
  );
  const [bearerToken, setBearerToken] = useState("");
  const [savedReadOnlyTools, setSavedReadOnlyTools] = useState(
    initial?.readOnlyTools?.join(", ") ?? "",
  );
  const [readOnlyTools, setReadOnlyTools] = useState<string | undefined>(undefined);
  const [testedTools, setTestedTools] = useState<ReadonlyArray<string>>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const detail = useEnvironmentQuery(
    initial === null
      ? null
      : linxMcpConnection({ environmentId, input: { connectionId: initial.connectionId } }),
  );
  const runSave = useAtomCommand(saveConnection, { reportFailure: false });
  const runTest = useAtomCommand(testConnection, { reportFailure: false });
  const runDisable = useAtomCommand(disableConnection, { reportFailure: false });

  const errorText = (result: AtomCommandResult<unknown, unknown> | null): string | null => {
    if (result?._tag !== "Failure") return null;
    return thrownErrorMessage(result.cause, mf) ?? mf(m("The request failed."));
  };

  const testEndpoint = async () => {
    if (!canManage || pending !== null) return;
    const trimmedEndpoint = endpoint.trim();
    if (trimmedEndpoint.length === 0) {
      setError(mf(m("Enter an MCP endpoint.")));
      return;
    }
    if (authMode === "bearer" && bearerToken.trim().length === 0) {
      setError(mf(m("Enter the bearer token.")));
      return;
    }
    if (authMode === "keep" && !canTestKeptToken) {
      setError(gt("This server requires an entered bearer token to test the connection."));
      return;
    }
    setPending("test");
    setError(null);
    const result = await runTest({
      environmentId,
      input: {
        endpoint: trimmedEndpoint,
        authMode,
        ...(authMode === "keep" && initial !== null ? { connectionId: initial.connectionId } : {}),
        ...(authMode === "bearer" ? { bearerToken: bearerToken.trim() } : {}),
      },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setTestedTools(result._tag === "Success" ? result.value.tools.map((tool) => tool.name) : []);
  };

  const save = async () => {
    if (!canManage || pending !== null) return;
    const trimmedName = name.trim();
    const trimmedEndpoint = endpoint.trim();
    if (trimmedName.length === 0 || trimmedEndpoint.length === 0) {
      setError(mf(m("Enter a connection name and endpoint.")));
      return;
    }
    if (authMode === "bearer" && bearerToken.trim().length === 0) {
      setError(mf(m("Enter the bearer token.")));
      return;
    }
    setPending("save");
    setError(null);
    const result = await runSave({
      environmentId,
      input: {
        ...(initial === null
          ? {}
          : {
              connectionId: initial.connectionId,
              expectedRevision: initial.currentRevision,
            }),
        name: trimmedName,
        endpoint: trimmedEndpoint,
        authMode,
        ...(readOnlyTools === undefined
          ? {}
          : {
              readOnlyTools: readOnlyTools
                .split(",")
                .map((tool) => tool.trim())
                .filter(Boolean),
            }),
        ...(authMode === "bearer" ? { bearerToken: bearerToken.trim() } : {}),
      },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    setBearerToken("");
    setTestedTools([]);
    onSaved(result._tag === "Success" ? result.value.connectionId : undefined);
  };

  const disable = async () => {
    if (!canManage || initial === null || initial.disabled || pending !== null) return;
    setPending("disable");
    setError(null);
    const result = await runDisable({
      environmentId,
      input: {
        connectionId: initial.connectionId,
        expectedRevision: initial.currentRevision,
      },
    });
    setPending(null);
    const failure = errorText(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    onDisabled();
  };

  const savedTools = detail.data?.tools ?? [];
  if (!initial || initial.transportKind) {
    return (
      <div className="min-h-0 flex-1 scrollbar-gutter-both overflow-auto px-6 py-5">
        <div className="mx-auto max-w-3xl space-y-4">
          {!canManage && <StudioPermissionNotice />}
          <h2 className="font-medium">{initial?.name ?? gt("New connection")}</h2>
          {initial && (
            <p className="text-xs">
              {initial.transportKind} · v{initial.currentRevision} ·{" "}
              {initial.disabled ? gt("Disabled") : initial.discoveryStatus}
            </p>
          )}
          <StudioMcpWorkbench
            kind="mcp"
            environmentId={environmentId}
            canManage={canManage}
            connection={initial ? { ...initial, cells: [] } : undefined}
            refresh={detail.refresh}
            onSaved={onSaved}
          />
          {savedTools.map((t) => (
            <p key={t.name} className="text-sm">
              <strong>{t.name}</strong> {t.description}
            </p>
          ))}
          {onCancel && (
            <Button size="sm" variant="ghost" onClick={onCancel}>
              {gt("Cancel")}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto w-full max-w-3xl space-y-5">
          {!canManage ? <StudioPermissionNotice /> : null}

          <StudioSectionCard
            title={initial === null ? gt("New connection") : initial.name}
            description={gt(
              "Only loopback or public HTTPS Streamable HTTP endpoints are accepted.",
            )}
            headerRight={
              initial ? (
                <div className="flex items-center gap-1.5">
                  {initial.disabled ? (
                    <Badge size="sm" variant="secondary">
                      {gt("Disabled")}
                    </Badge>
                  ) : null}
                  <Badge size="sm" variant="outline">
                    <T>
                      v<Var>{initial.currentRevision}</Var>
                    </T>
                  </Badge>
                </div>
              ) : null
            }
          >
            <div className="grid grid-cols-1 gap-3 @[560px]:grid-cols-3">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {gt("Connection name")}
                </span>
                <Input
                  placeholder={gt("Connection name")}
                  value={name}
                  disabled={!canManage || pending !== null}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label className="block space-y-1.5 @[560px]:col-span-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {gt("Endpoint URL")}
                </span>
                <Input
                  placeholder={gt("http://127.0.0.1:3000/mcp")}
                  value={endpoint}
                  disabled={!canManage || pending !== null}
                  onChange={(event) => {
                    setEndpoint(event.target.value);
                    setReadOnlyTools(undefined);
                    setSavedReadOnlyTools("");
                  }}
                />
              </label>
            </div>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                {gt("Trusted read-only Suite tools")}
              </span>
              <Input
                aria-label={gt("Trusted read-only Suite tools")}
                placeholder={gt("Trusted read-only Suite tools (comma-separated names)")}
                value={readOnlyTools ?? savedReadOnlyTools}
                disabled={!canManage || pending !== null}
                onChange={(event) => setReadOnlyTools(event.target.value)}
              />
            </label>
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Authentication")}
            description={gt(
              "Bearer tokens are stored in the server’s system credential store and never shown again.",
            )}
          >
            <div className="flex flex-wrap items-center gap-2">
              <Select
                disabled={!canManage || pending !== null}
                value={authMode}
                onValueChange={(value) => {
                  if (value === "none" || value === "bearer" || value === "keep") {
                    setAuthMode(value);
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt("Authentication")}>
                  <SelectValue>
                    {(value: "none" | "bearer" | "keep" | null) =>
                      value === "bearer"
                        ? gt("Bearer token")
                        : value === "keep"
                          ? gt("Keep current token")
                          : gt("No authentication")
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start">
                  <SelectItem value="none">{gt("No authentication")}</SelectItem>
                  <SelectItem value="bearer">{gt("Bearer token")}</SelectItem>
                  {initial === null ? null : (
                    <SelectItem value="keep">{gt("Keep current token")}</SelectItem>
                  )}
                </SelectPopup>
              </Select>
              {authMode === "bearer" ? (
                <Input
                  className="min-w-0 flex-1"
                  type="password"
                  autoComplete="off"
                  aria-label={gt("Bearer token")}
                  placeholder={gt("Bearer token")}
                  value={bearerToken}
                  disabled={!canManage || pending !== null}
                  onChange={(event) => setBearerToken(event.target.value)}
                />
              ) : null}
            </div>
          </StudioSectionCard>

          <StudioSectionCard
            title={gt("Connection test & approved tools")}
            description={gt(
              "Test the endpoint to inspect the tools returned by the server before saving.",
            )}
            headerRight={
              <Button
                size="sm"
                variant="outline"
                disabled={!canManage || pending !== null}
                onClick={() => void testEndpoint()}
              >
                {gt("Test")}
              </Button>
            }
          >
            {testedTools.length > 0 ? (
              <p className="font-mono text-xs text-muted-foreground">
                <T>
                  Approved tools: <Var>{testedTools.join(", ")}</Var>
                </T>
              </p>
            ) : initial !== null && detail.isPending ? (
              <Spinner />
            ) : savedTools.length > 0 ? (
              <ul className="space-y-1.5">
                {savedTools.map((tool) => (
                  <li key={tool.name} className="flex items-baseline gap-2 text-xs">
                    <span className="shrink-0 font-mono font-medium text-foreground">
                      {tool.name}
                    </span>
                    {tool.description.length > 0 ? (
                      <span className="min-w-0 truncate text-muted-foreground">
                        {tool.description}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">
                {gt("Run a connection test to discover available tools.")}
              </p>
            )}
          </StudioSectionCard>
        </div>
      </div>

      <div
        data-studio-actions=""
        className="shrink-0 border-t border-border/60 bg-background/95 px-6 py-3 backdrop-blur-sm"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {initial !== null && !initial.disabled ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={!canManage || pending !== null}
                onClick={() => void disable()}
              >
                {gt("Disable")}
              </Button>
            ) : null}
            {error !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {pending !== null ? <Spinner /> : null}
            {onCancel ? (
              <Button size="sm" variant="ghost" disabled={pending !== null} onClick={onCancel}>
                {gt("Cancel")}
              </Button>
            ) : null}
            <Button size="sm" disabled={!canManage || pending !== null} onClick={() => void save()}>
              {initial === null ? gt("Add connection") : gt("Save connection")}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
