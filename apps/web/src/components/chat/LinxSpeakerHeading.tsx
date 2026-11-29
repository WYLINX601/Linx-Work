import { LinxIdentityAvatar } from "../linx/LinxIdentityAvatar";
import { cn } from "../../lib/utils";
import type { LinxTimelineSpeaker } from "./timelineRowContext";

/** The static "who is answering" block above a bound Expert's work and replies. */
export function LinxSpeakerHeading({
  speaker,
  className,
}: {
  readonly speaker: LinxTimelineSpeaker;
  readonly className?: string;
}) {
  return (
    <span className={cn("flex min-w-0 shrink items-center gap-2", className)}>
      <LinxIdentityAvatar
        environmentId={speaker.environmentId}
        icon={speaker.icon}
        name={speaker.name}
        entityId={speaker.entityId}
        kind="expert"
        size="md"
      />
      <span className="max-w-[220px] truncate text-sm font-medium text-foreground">
        {speaker.name}
      </span>
    </span>
  );
}
