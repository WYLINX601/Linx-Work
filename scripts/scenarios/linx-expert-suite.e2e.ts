// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { WS_METHODS } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { APP_DIR, T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Published Expert and Suite appear in Studio and LinxRolePicker selects the Expert",
  WEB,
  async ({ t3, app, screen }) => {
    await t3.project("linx-ui-smoke", {
      "docs/suite-brief.md": "Brief\n",
    });

    const unique = NodeCrypto.randomUUID().slice(0, 8);
    const expertTitle = `UI Smoke Expert ${unique}`;
    const suiteTitle = `UI Smoke Suite ${unique}`;
    const skillPath = NodePath.join(APP_DIR, "scripts/linx/fixtures/e2e-skills/e2e-standard-skill");

    const created = await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        const preview = yield* client[WS_METHODS.linxSkillsPreview]({ path: skillPath });
        const skill = yield* client[WS_METHODS.linxSkillsImport]({
          path: skillPath,
          expectedContentHash: preview.contentHash,
        });
        const skillRef = {
          packageId: skill.packageId,
          revision: skill.currentRevision,
          contentHash: skill.contentHash,
        };

        const coordPreview = yield* client[WS_METHODS.linxExpertsPreviewSkills]({
          skillRoots: [skillRef],
        });
        const coordinator = yield* client[WS_METHODS.linxExpertsPublishV2]({
          clientRequestId: NodeCrypto.randomUUID(),
          approvedAssemblyHash: coordPreview.assembly.assemblyHash,
          configuration: {
            title: `${expertTitle} Lead`,
            description: "UI smoke coordinator",
            roleType: "coordinator",
            persona: "Coordinate UI smoke verification.",
            instructions: "Follow instructions.",
            roleSource: null,
            skillRoots: [skillRef],
            references: [],
            nativeTools: [],
            mcpGrants: [],
          },
        });

        const specPreview = yield* client[WS_METHODS.linxExpertsPreviewSkills]({
          skillRoots: [skillRef],
        });
        const specialist = yield* client[WS_METHODS.linxExpertsPublishV2]({
          clientRequestId: NodeCrypto.randomUUID(),
          approvedAssemblyHash: specPreview.assembly.assemblyHash,
          configuration: {
            title: expertTitle,
            description: "UI smoke specialist",
            roleType: "specialist",
            persona: "Verify UI smoke Expert launch picker.",
            instructions: "Follow instructions.",
            roleSource: null,
            skillRoots: [skillRef],
            references: [],
            nativeTools: [],
            mcpGrants: [],
          },
        });

        const suite = yield* client[WS_METHODS.linxSuitesPublishV2]({
          clientRequestId: NodeCrypto.randomUUID(),
          configuration: {
            name: suiteTitle,
            instructions: "UI smoke suite",
            policy: {
              maxActiveDelegations: 2,
              sandbox: "read-only",
              workspaceIsolation: "shared",
              approval: "never",
            },
            coordinator: {
              memberKey: "lead",
              expertId: coordinator.expertId,
              expertRevision: coordinator.currentRevision,
              title: "Lead",
              responsibilities: "Lead UI smoke",
              roleType: "coordinator",
              enabled: true,
            },
            specialists: [
              {
                memberKey: "specialist",
                expertId: specialist.expertId,
                expertRevision: specialist.currentRevision,
                title: "Specialist",
                responsibilities: "Verify UI smoke",
                roleType: "specialist",
                enabled: true,
              },
            ],
            workflows: [],
            referenceSelectors: [],
          },
        });

        return { coordinator, specialist, suite };
      }).pipe(Effect.scoped),
    );

    try {
      await t3.open("/studio/experts");
      await expect(screen.getByText(expertTitle).first()).toBeVisible({ timeout: 20_000 });
      await app.screenshot("studio-experts");

      await t3.open("/studio/suites");
      await expect(screen.getByText(suiteTitle).first()).toBeVisible({ timeout: 20_000 });
      await app.screenshot("studio-suites");

      await t3.open("/");
      const pickerTrigger = screen.getByRole("button", "Choose an Expert or Suite");
      await expect(pickerTrigger).toBeVisible({ timeout: 20_000 });
      await pickerTrigger.tap();

      const expertsMenu = screen.getByRole("button", "Experts");
      await expect(expertsMenu).toBeVisible();
      await expertsMenu.tap();

      const expertRow = screen.getByRole("button", expertTitle);
      await expect(expertRow).toBeVisible();
      await expertRow.tap();

      await expect(
        screen.getByRole("button", `${expertTitle}, choose an Expert or Suite`),
      ).toBeVisible();
      await app.screenshot("role-picker-selected");
    } finally {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client[WS_METHODS.linxSuitesArchiveV2]({
            suiteId: created.suite.suiteId,
            expectedRevision: created.suite.revision,
          }).pipe(Effect.ignore);
          yield* client[WS_METHODS.linxExpertsArchiveV2]({
            expertId: created.specialist.expertId,
            expectedRevision: created.specialist.currentRevision,
          }).pipe(Effect.ignore);
          yield* client[WS_METHODS.linxExpertsArchiveV2]({
            expertId: created.coordinator.expertId,
            expectedRevision: created.coordinator.currentRevision,
          }).pipe(Effect.ignore);
        }).pipe(Effect.scoped),
      );
    }
  },
);
