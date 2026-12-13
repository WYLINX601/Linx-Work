import type { EnvironmentId, LinxIdentityIcon } from "@t3tools/contracts";
import { CameraIcon } from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { LinxIdentityAvatar } from "./LinxIdentityAvatar";

/** The large, clickable identity slot that opens the icon picker. */
export function LinxIdentityIconButton({
  environmentId,
  icon,
  name,
  entityId,
  kind,
  disabled = false,
  cameraBadge = false,
  onClick,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly icon: LinxIdentityIcon | null;
  readonly name: string;
  readonly entityId?: string | null | undefined;
  readonly kind: "expert" | "suite";
  readonly disabled?: boolean;
  readonly cameraBadge?: boolean;
  readonly onClick: () => void;
  readonly className?: string;
}) {
  const gt = useGT();
  return (
    <button
      type="button"
      aria-label={gt("Change icon")}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "group relative shrink-0 cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-64",
        kind === "expert" ? "rounded-full" : "rounded-xl",
        className,
      )}
    >
      <LinxIdentityAvatar
        environmentId={environmentId}
        icon={icon}
        name={name}
        entityId={entityId}
        kind={kind}
        size="lg"
      />
      {disabled ? null : cameraBadge ? (
        <span
          aria-hidden="true"
          className="absolute -end-1 -bottom-1 grid size-5 place-items-center rounded-full border border-border bg-background shadow-xs"
        >
          <CameraIcon className="size-3 text-foreground" />
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="absolute inset-0 flex items-center justify-center bg-background/55 opacity-0 transition-opacity group-hover:opacity-100"
          style={{ borderRadius: kind === "expert" ? "9999px" : undefined }}
        >
          <CameraIcon className="size-4 text-foreground" />
        </span>
      )}
    </button>
  );
}
