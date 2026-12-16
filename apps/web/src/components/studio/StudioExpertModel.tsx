import type { EnvironmentId, LinxExpertPreferredModel, LinxSuiteV2Seat } from "@t3tools/contracts";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { expertCatalogProvider } from "../../expertModelCatalog";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { useGT } from "gt-react";
import { ChevronDownIcon, Trash2Icon } from "lucide-react";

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
  readonly value: LinxExpertPreferredModel | null;
  readonly disabled?: boolean;
  readonly onChange: (selection: Selection | null) => void;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const { text } = useExpertText();
  const blocked: BlockedEngine[] = [];
  const entries = deriveProviderInstanceEntries(
    providers.map(expertCatalogProvider).filter((provider) => {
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
      <div className="flex min-w-0 items-center gap-1">
        <span className="me-auto max-w-[45%] shrink-0 pe-2 text-sm font-medium break-words">
          {gt("Execution model")}
        </span>
        {active ? (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={active}
            model={current?.slug ?? ""}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={options}
            disabled={!!disabled}
            popupAlign="end"
            triggerAriaLabel={gt("Execution model")}
            triggerClassName="max-w-none text-sm font-normal text-foreground sm:max-w-none"
            triggerSuffix={
              <ChevronDownIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
            }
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
            variant="ghost"
            size="sm"
            aria-label={gt("Execution model")}
            className="min-w-0 shrink"
          >
            <span className="truncate">{placeholder}</span>
            <ChevronDownIcon aria-hidden="true" />
          </Button>
        )}
        {value && (
          <Button
            type="button"
            disabled={!!disabled}
            variant="ghost-destructive"
            size="icon-sm"
            aria-label={text("Clear preset", "清除预设")}
            title={text("Clear preset", "清除预设")}
            onClick={() => onChange(null)}
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
      {unavailable && (
        <p role="status" className="text-xs text-muted-foreground">
          {gt("The saved model is unavailable. Choose a replacement or clear the preset.")}
        </p>
      )}
      {empty && (
        <ExpertModelAvailability
          environmentId={environmentId}
          blocked={blocked}
          empty
          showUnavailableProviders={false}
        />
      )}
    </div>
  );
}
