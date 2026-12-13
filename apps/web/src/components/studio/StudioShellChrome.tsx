import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { DomainTitlebarHeader } from "../shell/DomainTitlebarHeader";
import { Button } from "../ui/button";
import { useSidebar } from "../ui/sidebar";

export function StudioRevisionTabs({
  current,
  revision,
  onChange,
}: {
  current: number | undefined;
  revision: number | null;
  onChange: (revision: number | null) => void;
}) {
  const gt = useGT();
  const style =
    "cursor-pointer border-b-2 border-transparent px-1 pb-2 text-sm text-muted-foreground aria-pressed:border-foreground aria-pressed:font-medium aria-pressed:text-foreground";
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-border">
      <button
        type="button"
        aria-pressed={revision === null}
        onClick={() => onChange(null)}
        className={style}
      >
        {gt("Settings")}
      </button>
      {current ? (
        <button
          type="button"
          aria-pressed={revision !== null}
          onClick={() => onChange(current)}
          className={style}
        >
          {gt("Version history")}
        </button>
      ) : null}
      {current && revision !== null ? (
        <div className="ms-auto flex items-center gap-2 pb-2 text-xs">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={revision <= 1}
            onClick={() => onChange(revision - 1)}
          >
            {gt("Older")}
          </Button>
          <span>{`v${revision}`}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={revision >= current}
            onClick={() => onChange(revision + 1)}
          >
            {gt("Newer")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function StudioViewHeader({
  title,
  description,
  actions,
  titlebarOnly = false,
}: {
  readonly titlebarOnly?: boolean;
  readonly title: string;
  readonly description?: string;
  readonly actions?: ReactNode;
}) {
  return (
    <DomainTitlebarHeader
      areaProxy="studio"
      titlebarContent={
        <>
          <h1 className="truncate text-xs font-semibold text-foreground">{title}</h1>
          {description ? (
            <p className="hidden min-w-0 truncate text-xs text-muted-foreground lg:inline">
              {description}
            </p>
          ) : null}
          {actions ? (
            <div className="ms-auto flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
              {actions}
            </div>
          ) : null}
        </>
      }
      fallback={
        <header
          className={cn(
            "flex min-h-[60px] shrink-0 flex-wrap items-center justify-between gap-4 border-b border-border/60 bg-background px-6 py-3.5",
            titlebarOnly && "max-md:hidden",
          )}
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <h1 className="truncate text-base font-semibold text-foreground">{title}</h1>
            {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </header>
      }
    />
  );
}

export function StudioMasterDetailLayout({
  index,
  editor,
  unified = false,
}: {
  readonly index: ReactNode;
  readonly editor: ReactNode;
  readonly unified?: boolean;
}) {
  const { isMobile } = useSidebar();
  return (
    <div
      data-studio-master-detail=""
      className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @[700px]:flex-row">
        {!unified || isMobile ? (
          <aside
            data-studio-index=""
            className={cn(
              "flex max-h-[260px] min-h-0 shrink-0 flex-col border-b border-border/60 bg-sidebar/30 @[700px]:max-h-none @[700px]:w-[clamp(240px,28%,300px)] @[700px]:border-r @[700px]:border-b-0",
              unified && "max-h-[min(24vh,164px)]",
            )}
          >
            {index}
          </aside>
        ) : null}
        <section
          data-studio-editor=""
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
        >
          {editor}
        </section>
      </div>
    </div>
  );
}

export function StudioSectionCard({
  title,
  description,
  headerRight,
  children,
  className,
}: {
  readonly title: string;
  readonly description?: string;
  readonly headerRight?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <section
      className={cn(
        "space-y-4 rounded-xl border border-border/70 bg-card p-5 text-card-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-medium text-foreground">{title}</h2>
          {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {headerRight ? <div className="shrink-0">{headerRight}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function StudioIndexItem({
  selected,
  draft = false,
  onClick,
  children,
}: {
  readonly selected: boolean;
  readonly draft?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-selected={selected ? "true" : undefined}
      aria-current={selected ? "true" : undefined}
      onClick={onClick}
      className={cn(
        "relative flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left transition-colors outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected &&
          "bg-sidebar-row-active text-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70",
        draft && "border border-dashed border-primary/50",
      )}
    >
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute left-0 top-2 bottom-2 w-0.5 rounded-full bg-primary"
        />
      ) : null}
      {children}
    </button>
  );
}

export function StudioPermissionNotice() {
  const gt = useGT();
  return (
    <p
      role="status"
      className="rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2.5 text-xs text-muted-foreground"
    >
      {gt("Managing AI Studio needs the providers:manage scope.")}
    </p>
  );
}
