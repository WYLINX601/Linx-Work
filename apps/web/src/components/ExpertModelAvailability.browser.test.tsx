import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ExpertEligibility,
  type ServerProvider,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../test/render";
import { expertCatalogProvider } from "../expertModelCatalog";
import { deriveProviderInstanceEntries } from "../providerInstances";
import { ProviderModelPicker } from "./chat/ProviderModelPicker";
import {
  expertBlock,
  expertCatalogBlock,
  useExpertText,
  type BlockedEngine,
} from "./ExpertModelAvailability";

const eligible: ExpertEligibility = {
  version: 1,
  revision: "admission-1",
  byEntry: {
    standalone: { state: "ready" },
    "direct-member-root": { state: "ready" },
    "delegated-child": { state: "ready" },
    "coordinator-root": { state: "ready" },
    "isolated-replay": { state: "ready" },
  },
};

const provider = (): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "2.1.335",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-15T00:00:00.000Z",
  modelsRetained: true,
  expertEligibility: eligible,
  models: [
    {
      slug: "original-model",
      name: "Original model",
      isCustom: false,
      capabilities: null,
    },
  ],
  expertCatalog: {
    version: 1,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    catalogRevision: "cat_fixture",
    models: [
      {
        slug: "original-model",
        name: "Original model",
        isCustom: false,
        capabilities: null,
        freshness: "live",
      },
      {
        slug: "retained-model",
        name: "Retained model",
        isCustom: false,
        capabilities: null,
        freshness: "retained",
      },
    ],
  },
  slashCommands: [],
  skills: [],
});

it("keeps retained models selectable and exposes structured model reasons", async () => {
  const snapshot = provider();
  const missingModel = {
    slug: "missing-model",
    name: "Missing",
    isCustom: false,
    capabilities: null,
    freshness: "retained" as const,
  };
  const badOptionsModel = {
    slug: "bad-options",
    name: "Bad options",
    isCustom: false,
    capabilities: null,
    freshness: "live" as const,
  };
  expect(expertBlock(snapshot, "standalone")).toBeNull();
  const blocked: BlockedEngine[] = [
    {
      provider: { ...snapshot, models: [missingModel] },
      models: [missingModel],
      block: "MODEL_NOT_IN_CATALOG",
    },
    {
      provider: { ...snapshot, models: [badOptionsModel] },
      models: [badOptionsModel],
      block: "EXPERT_ADMISSION_BLOCKED",
      admissionReason: "AUTH_REQUIRED",
    },
  ];
  expect(expertCatalogBlock(blocked, snapshot.instanceId, "missing-model")?.block).toBe(
    "MODEL_NOT_IN_CATALOG",
  );
  expect(expertCatalogBlock(blocked, snapshot.instanceId, "bad-options")?.admissionReason).toBe(
    "AUTH_REQUIRED",
  );

  function Reasons() {
    const { reason } = useExpertText();
    return (
      <div>
        <span data-testid="missing">{reason("MODEL_NOT_IN_CATALOG")}</span>
        <span data-testid="admission">{reason("EXPERT_ADMISSION_BLOCKED", "AUTH_REQUIRED")}</span>
        <span data-testid="start">{reason("MODEL_UNAVAILABLE_AT_START")}</span>
        <span data-testid="catalog">{reason("CATALOG_CHANGED")}</span>
      </div>
    );
  }

  await using reasons = await render(<Reasons />);
  expect(reasons.getByTestId("missing").element().textContent ?? "").toMatch(
    /not in the current Expert catalog|当前 Expert 模型目录中没有此模型/,
  );
  expect(reasons.getByTestId("admission").element().textContent ?? "").toMatch(
    /Sign in to this account|需要登录此账号/,
  );
  expect(reasons.getByTestId("start").element().textContent ?? "").toMatch(
    /rejected this model at start|启动时未接受此模型/,
  );
  expect(reasons.getByTestId("catalog").element().textContent ?? "").toMatch(
    /catalog changed|模型目录已更新/,
  );

  const entries = deriveProviderInstanceEntries([expertCatalogProvider(snapshot)]);
  const options = new Map([[snapshot.instanceId, entries[0]!.models]]);
  let selected = "original-model";
  function RetainedPicker() {
    const [model, setModel] = useState("original-model");
    return (
      <>
        <ProviderModelPicker
          environmentId={null}
          activeInstanceId={snapshot.instanceId}
          model={model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={options}
          onInstanceModelChange={(_, next) => {
            selected = next;
            setModel(next);
          }}
        />
        <output>{model}</output>
      </>
    );
  }

  await using picker = await render(<RetainedPicker />);
  await picker.getByRole("button", { name: "Original model", exact: true }).click();
  await page.getByRole("option", { name: /Retained model/ }).click();
  await vi.waitFor(() =>
    expect(picker.getByRole("button", { name: "Retained model", exact: true })).toBeDefined(),
  );
  expect(selected).toBe("retained-model");
});
