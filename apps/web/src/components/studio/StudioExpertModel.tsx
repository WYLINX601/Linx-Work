import type { EnvironmentId, LinxExpertConfiguration, LinxSuiteV2Seat } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironmentProviders } from "../../state/environments";

type Selection = NonNullable<LinxSuiteV2Seat["modelSelection"]>;

export function StudioExpertModel({
  environmentId,
  coordinatorSeat = false,
  value,
  disabled,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly coordinatorSeat?: boolean;
  readonly value: LinxExpertConfiguration["preferredModel"];
  readonly disabled?: boolean;
  readonly onChange: (selection: Selection | null) => void;
}) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const choices = providers.flatMap((provider) => {
    if (provider.linxExpertReady !== true || (coordinatorSeat && provider.driver !== "pi"))
      return [];
    const { instanceId, displayName } = provider;
    const instance =
      displayName && displayName !== instanceId
        ? displayName + " (" + instanceId + ")"
        : instanceId;
    return provider.models
      .filter((model) => model.slug !== "default")
      .map(({ slug, name, aliases }) => ({
        key: JSON.stringify([instanceId, slug]),
        label: instance + " · " + (name === slug ? name : name + " (" + slug + ")"),
        selection: { instanceId, model: slug },
        aliases,
      }));
  });
  const current =
    value === null
      ? undefined
      : choices.find(
          ({ selection, aliases }) =>
            selection.instanceId === value.instanceId &&
            (selection.model === value.model || aliases?.includes(value.model)),
        );
  const unavailable = value !== null && !current;

  return (
    <div className="min-w-0 space-y-1.5">
      <label className="block min-w-0 space-y-1.5">
        <span className="block text-xs font-medium text-muted-foreground">
          {gt("Execution model")}
        </span>
        <select
          className="h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm outline-none focus:ring-2 focus:ring-inset focus:ring-ring disabled:opacity-60"
          disabled={disabled || (choices.length === 0 && !value)}
          value={current?.key ?? (unavailable ? "unavailable" : "")}
          onChange={(event) => {
            const key = event.currentTarget.value;
            if (!key) onChange(null);
            else {
              const next = choices.find((entry) => entry.key === key);
              if (next) onChange(next.selection);
            }
          }}
        >
          <option value="">{gt("No preset")}</option>
          {unavailable ? (
            <option value="unavailable" disabled>
              {value.instanceId} · {value.model}
            </option>
          ) : null}
          {choices.map(({ key, label }) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {choices.length === 0 || unavailable ? (
        <p className="text-xs text-muted-foreground" role="status">
          {choices.length === 0
            ? coordinatorSeat
              ? gt("No available Pi Agent instance.")
              : gt("No compatible Expert engine is available.")
            : gt("The saved model is unavailable. Choose a replacement or clear the preset.")}
        </p>
      ) : null}
    </div>
  );
}
