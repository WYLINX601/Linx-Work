import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { useSkillExport } from "./StudioSkillPackages";
import { StudioSync } from "./StudioSync";

export function StudioSkillsPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const exportPackage = useSkillExport(environmentId);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <StudioSync
        kind="skills"
        environmentId={environmentId}
        canManage={canManage}
        exportPackage={exportPackage}
      />
    </div>
  );
}
