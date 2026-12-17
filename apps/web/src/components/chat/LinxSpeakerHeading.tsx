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
    <span
      data-linx-speaker-heading="true"
      className={cn("flex min-w-0 shrink items-center gap-2", className)}
    >
      <LinxIdentityAvatar
        environmentId={speaker.environmentId}
        icon={speaker.icon}
        name={speaker.name}
        entityId={speaker.entityId}
        kind="expert"
        size="md"
      />
      <span
        data-linx-speaker-name="true"
        aria-label={speaker.name}
        className="min-w-0 max-w-[220px] truncate text-sm font-medium text-foreground"
      >
        {speaker.name}
      </span>
    </span>
  );
}
