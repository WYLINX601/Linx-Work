import {
  AuthProvidersManageScope,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";

import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { StudioSuiteV2Page } from "./StudioSuiteV2Page";

export function StudioSuitesPage({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const suiteSession = resolveSuiteSessionCapabilities(capabilities);

  return (
    <StudioSuiteV2Page
      key={environmentId}
      environmentId={environmentId}
      summaryOnly={!canManage || !suiteSession.manage}
      canWrite={
        canManage &&
        suiteSession.manage &&
        capabilities?.studioManagementV2 === true &&
        capabilities?.suiteManualsV2 === true
      }
    />
  );
}
