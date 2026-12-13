import type { EnvironmentId, LinxExpertConfiguration, LinxSuiteV2Seat } from "@t3tools/contracts";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { useGT } from "gt-react";

import {
  expertBlock,
  ExpertModelAvailability,
  useExpertText,
  type BlockedEngine,
} from "../ExpertModelAvailability";
import { useEnvironmentProviders } from "../../state/environments";

type Selection = NonNullable<LinxSuiteV2Seat["modelSelection"]>;

export function StudioExpertModel({
  environmentId,
  coordinatorSeat = false,
  specialistSeat = false,
  value,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly coordinatorSeat?: boolean;
  readonly specialistSeat?: boolean;
  readonly value: LinxExpertConfiguration["preferredModel"];
  readonly disabled?: boolean;
  readonly onChange: (selection: Selection | null) => void;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const { text } = useExpertText();
  const blocked: BlockedEngine[] = [];
  const entries = deriveProviderInstanceEntries(
    providers.filter((provider) => {
      const block = expertBlock(
        provider,
        coordinatorSeat ? "coordinator-root" : specialistSeat ? "direct-member-root" : "standalone",
      );
      if (block) blocked.push({ provider, block });
      return !block;
    }),
  );
  const options = new Map(
    entries.map((entry) => [
      entry.instanceId,
      entry.models.filter((model) => model.slug !== "default"),
    ]),
  );
  const savedInstance = entries.find((entry) => entry.instanceId === value?.instanceId)?.instanceId;
  const matching = savedInstance ? (options.get(savedInstance) ?? []) : [];
  const aliases = matching.filter((model) => value && model.aliases?.includes(value.model));
  const current =
    matching.find((model) => model.slug === value?.model) ??
    (aliases.length === 1 ? aliases[0] : undefined);
  const active = current ? savedInstance : entries[0]?.instanceId;
  const empty = !active;
  const unavailable = value !== null && !current;
  const placeholder = unavailable ? value.instanceId + " · " + value.model : gt("No preset");

  return (
    <div className="min-w-0 space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">
        {gt("Execution model")}
      </span>
      <div className="flex min-w-0 items-center gap-2">
        {active ? (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={active}
            model={current?.slug ?? ""}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={options}
            disabled={!!disabled}
            popupAlign="start"
            triggerAriaLabel={gt("Execution model")}
            triggerClassName="h-8 w-full max-w-none border border-input bg-background px-2 text-sm sm:max-w-none"
            {...(!current ? { triggerLabel: placeholder } : {})}
            onInstanceModelChange={(instanceId, model) => {
              if (!disabled && options.get(instanceId)?.some((item) => item.slug === model))
                onChange({ instanceId, model });
            }}
          />
        ) : (
          <Button
            type="button"
            disabled
            variant="outline"
            aria-label={gt("Execution model")}
            className="min-w-0 flex-1 justify-start"
          >
            <span className="truncate">{placeholder}</span>
          </Button>
        )}
        {value && (
          <Button
            type="button"
            disabled={!!disabled}
            variant="ghost"
            size="sm"
            onClick={() => onChange(null)}
          >
            {text("Clear preset", "清除预设")}
          </Button>
        )}
      </div>
      {unavailable && (
        <p role="status" className="text-xs text-muted-foreground">
          {gt("The saved model is unavailable. Choose a replacement or clear the preset.")}
        </p>
      )}
      <ExpertModelAvailability environmentId={environmentId} blocked={blocked} empty={empty} />
      {!empty && (
        <p className="text-xs text-muted-foreground">
          {text("Project access is checked before running.", "运行前将检查项目权限。")}
        </p>
      )}
    </div>
  );
}
