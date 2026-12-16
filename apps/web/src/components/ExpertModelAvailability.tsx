import { useLocale } from "gt-react";
import { lazy, Suspense, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type EnvironmentId,
  type ExpertEligibility,
  type ExpertEngineReason,
  type ExpertModelCatalogModel,
  type ExpertModelAvailabilityReason,
  type ExpertModelFreshness,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expertCatalogModels } from "../expertModelCatalog";
import { useEnvironmentScope } from "../state/session";
import { managedInstanceLocks, useManagedPolicy } from "../state/managedPolicy";

const AddAccount = lazy(() =>
  import("./settings/CodexSetupSection").then((m) => ({ default: m.AddManagedCodexAccountDialog })),
);
export type ExpertRole = keyof ExpertEligibility["byEntry"];
export type ModelBlock =
  | ExpertEngineReason
  | ExpertModelAvailabilityReason
  | "CHECKING"
  | "UNKNOWN";
export function expertBlock(p: ServerProvider, role: ExpertRole): ModelBlock | null {
  const decision = p.expertEligibility?.byEntry[role];
  if (p.expertEligibility) {
    if (p.expertEligibility.version !== 1 || !decision) return "CHECK_FAILED";
    if (decision.state === "checking") return "CHECKING";
    if (decision.state === "blocked") return decision.reason;
    if (decision.state !== "ready") return "CHECK_FAILED";
    return null;
  }
  if (!["codex", "claudeAgent", "pi"].includes(p.driver)) return "DRIVER_UNSUPPORTED";
  if ((role === "coordinator-root" || role === "isolated-replay") && p.driver !== "pi")
    return "ROLE_RESTRICTED";
  if (!p.enabled || p.status === "disabled") return "DISABLED";
  if (!p.installed) return "NOT_INSTALLED";
  if (p.auth.status !== "authenticated") return "AUTH_REQUIRED";
  if (p.availability === "unavailable" || p.status === "error") return "PROVIDER_UNAVAILABLE";
  return p.linxExpertReady === true ? null : "UNKNOWN";
}

const labels: Record<ModelBlock, readonly [string, string]> = {
  DRIVER_UNSUPPORTED: ["Not supported for Experts", "尚未适配 Expert"],
  ROLE_RESTRICTED: ["This role requires Pi Agent", "此角色仅支持 Pi Agent"],
  HOST_RESTRICTED: ["Not available for Experts on this host", "当前环境未开放此 Expert 引擎"],
  DISABLED: ["Provider disabled", "提供方未启用"],
  NOT_INSTALLED: ["Installation not detected", "未检测到安装"],
  AUTH_REQUIRED: ["Sign in to this account", "需要登录此账号"],
  PROVIDER_UNAVAILABLE: ["Refresh the provider catalog", "请刷新提供方目录"],
  VERSION_UNSUPPORTED: ["Unsupported CLI version or platform", "CLI 版本或平台不受支持"],
  MANAGED_PROFILE_REQUIRED: ["A managed Codex account is required", "需要受管的 Codex 账号"],
  PROFILE_INVALID: ["Check the private profile", "请检查专用运行配置"],
  NO_MODELS: ["No models reported", "没有可用模型，请刷新目录"],
  CHECK_FAILED: ["Unable to verify. Refresh and retry.", "无法验证，请刷新后重试"],
  EXPERT_ADMISSION_BLOCKED: [
    "This provider cannot run the selected Expert role",
    "此提供方当前不能运行选中的 Expert 角色",
  ],
  MODEL_NOT_IN_CATALOG: [
    "This model is not in the current Expert catalog",
    "当前 Expert 模型目录中没有此模型",
  ],
  MODEL_OPTIONS_INVALID: ["These model options are not supported", "当前模型选项不受支持"],
  PROJECT_DISABLED: ["Disabled for this project", "当前项目未启用此实例"],
  BINDING_LOCKED: ["This thread is bound to another instance", "当前会话已锁定其他实例"],
  CATALOG_CHANGED: [
    "The Expert model catalog changed. Refresh and retry.",
    "Expert 模型目录已更新，请刷新后重试",
  ],
  MODEL_UNAVAILABLE_AT_START: [
    "The provider rejected this model at start",
    "提供方启动时未接受此模型",
  ],
  MODEL_OPTIONS_UNSUPPORTED_AT_START: [
    "The provider rejected these model options at start",
    "提供方启动时未接受这些模型选项",
  ],
  CHECKING: ["Checking availability…", "正在检查可用性…"],
  UNKNOWN: ["No eligibility details from server", "服务端未提供详细原因"],
};
export function useExpertText() {
  const zh = useLocale().startsWith("zh");
  return {
    text: (en: string, cn: string) => (zh ? cn : en),
    reason: (code: ModelBlock, admissionReason?: ExpertEngineReason) => {
      const resolved =
        code === "EXPERT_ADMISSION_BLOCKED" && admissionReason !== undefined
          ? admissionReason
          : code;
      return (labels[resolved] ?? labels[code] ?? labels.CHECK_FAILED)[zh ? 1 : 0];
    },
  };
}
export type BlockedEngine = {
  provider: ServerProvider;
  block: ModelBlock;
  admissionReason?: ExpertEngineReason;
  freshness?: ExpertModelFreshness | null;
  models?: ReadonlyArray<ExpertModelCatalogModel>;
};
export function expertCatalogBlock(
  catalog: ReadonlyArray<BlockedEngine> | undefined,
  instanceId: ProviderInstanceId,
  model: string,
): { block: ModelBlock; admissionReason?: ExpertEngineReason } | undefined {
  const row = catalog?.find(
    (candidate) =>
      candidate.provider.instanceId === instanceId &&
      (candidate.models ?? expertCatalogModels(candidate.provider)).some(
        (candidateModel) => candidateModel.slug === model,
      ),
  );
  return row === undefined
    ? undefined
    : {
        block: row.block,
        ...(row.admissionReason === undefined ? {} : { admissionReason: row.admissionReason }),
      };
}
export function ExpertModelAvailability({
  environmentId,
  blocked,
  empty,
  showUnavailableProviders = true,
  showModels = false,
  locked = false,
}: {
  environmentId: EnvironmentId;
  blocked: readonly BlockedEngine[];
  empty: boolean;
  showUnavailableProviders?: boolean;
  showModels?: boolean;
  locked?: boolean;
}) {
  const { text, reason } = useExpertText();
  const [adding, setAdding] = useState(false);
  const router = useRouter({ warn: false });
  const policy = useManagedPolicy(environmentId);
  const manage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const rows = [...blocked].sort(
    (a, b) => Number(a.block === "DRIVER_UNSUPPORTED") - Number(b.block === "DRIVER_UNSUPPORTED"),
  );
  const codex = rows.find((r) => r.block === "MANAGED_PROFILE_REQUIRED")?.provider;
  const canAdd =
    codex &&
    !locked &&
    manage &&
    isManagedDriverAllowed(policy, codex.driver) &&
    !managedInstanceLocks(policy, codex.driver)?.configKeys.has("setupMode");
  if (!empty && !blocked.length && !adding) return null;
  return (
    <div className="min-w-0 space-y-1 text-xs text-muted-foreground">
      {empty && (
        <div role="status">
          {blocked.length
            ? text("No compatible Expert model is available.", "当前没有可用的 Expert 模型。")
            : text("Waiting for the provider catalog…", "正在等待提供方目录…")}
        </div>
      )}
      {canAdd && (empty || showModels) && (
        <button
          type="button"
          className="text-primary underline underline-offset-2"
          onClick={() => setAdding(true)}
        >
          {text("Add managed Codex account", "添加受管 Codex 账号")}
        </button>
      )}
      {codex && empty && !locked && !canAdd && (
        <p>
          {text("Ask an administrator to add a managed account.", "请联系管理员添加受管账号。")}
        </p>
      )}
      {locked && empty && (
        <p>
          {text(
            "Restore the bound instance or start a new conversation.",
            "请恢复原实例或新建会话。",
          )}
        </p>
      )}
      {showUnavailableProviders && blocked.length > 0 && (
        <details open={empty} className="min-w-0">
          <summary className="cursor-pointer">
            {text("Unavailable providers", "不可用的提供方")} ({blocked.length})
          </summary>
          <ul className="mt-1 max-h-36 space-y-1 overflow-y-auto">
            {rows.map(({ provider: p, block, admissionReason, models }) => {
              const unavailableModels = (models ?? expertCatalogModels(p)).filter(
                (model) => model.slug !== "default",
              );
              const rowKey = [
                p.instanceId,
                block,
                admissionReason ?? "",
                unavailableModels.map((model) => model.slug).join(","),
              ].join(":");
              return (
                <li key={rowKey} className="break-words">
                  <span className="font-medium">{p.displayName || p.instanceId}</span> ·{" "}
                  {reason(block, admissionReason)}
                  {manage &&
                    router &&
                    [
                      "DISABLED",
                      "AUTH_REQUIRED",
                      "NOT_INSTALLED",
                      "PROFILE_INVALID",
                      "VERSION_UNSUPPORTED",
                      "PROVIDER_UNAVAILABLE",
                      "NO_MODELS",
                      "CHECK_FAILED",
                      "UNKNOWN",
                    ].includes(block) && (
                      <button
                        type="button"
                        className="ms-2 text-primary underline"
                        onClick={() =>
                          void router.navigate({
                            to: "/settings/providers",
                            search: { environmentId, instanceId: p.instanceId },
                          })
                        }
                      >
                        {text("Settings", "设置")}
                      </button>
                    )}
                  {showModels && unavailableModels.length > 0 && (
                    <details>
                      <summary className="cursor-pointer">{text("Models", "模型")}</summary>
                      {unavailableModels.map((m) => (
                        <div key={m.slug} aria-disabled="true" className="ps-3 opacity-70">
                          {m.name || m.slug}
                        </div>
                      ))}
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {adding && (
        <Suspense fallback={null}>
          <AddAccount environmentId={environmentId} onClose={() => setAdding(false)} />
        </Suspense>
      )}
    </div>
  );
}
