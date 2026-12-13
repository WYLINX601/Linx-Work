import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { resolveSuiteSessionCapabilities } from "../../lib/linxSuiteSession";
import { suiteDelegationPage } from "../../state/linx";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";

export function SuiteDetailsDrawer({
  environmentId,
  parentThreadId,
  suiteContextId,
}: {
  environmentId: EnvironmentId;
  parentThreadId: ThreadId;
  suiteContextId: string;
}) {
  const gt = useGT();
  const capabilities = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment
    .capabilities;
  const enabled =
    capabilities?.linxSuiteSession?.delegations === true &&
    resolveSuiteSessionCapabilities(capabilities).history;
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const query = useEnvironmentQuery(
    enabled
      ? suiteDelegationPage({
          environmentId,
          input: { suiteContextId, parentThreadId, ...(cursor ? { cursor } : {}) },
        })
      : null,
  );
  if (!enabled) return null;
  const page =
    query.isSuccess &&
    !query.isPending &&
    query.data?.suiteContextId === suiteContextId &&
    query.data.delegations?.every((t) => t.parentThreadId === parentThreadId)
      ? query.data
      : null;
  const next = page?.nextCursor;
  return (
    <section className="space-y-2 px-3 py-2 text-xs">
      <h3 className="font-medium">{gt("Delegated tasks")}</h3>
      {!page ? (
        <p role="status">
          {query.isPending ? gt("Loading tasks…") : gt("Task details unavailable")}
        </p>
      ) : page.delegations?.length === 0 ? (
        <p>{gt("No delegated tasks")}</p>
      ) : (
        <ul>
          {page.delegations?.map((task) => (
            <li className="py-1" key={task.taskId}>
              <span>
                {task.memberKey} · {task.status}
              </span>
              {task.delivery && <span> · {task.delivery}</span>}
              <time className="block text-muted-foreground" dateTime={task.updatedAt}>
                {new Date(task.updatedAt).toLocaleString()}
              </time>
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <Button size="sm" variant="outline" onClick={() => setCursors(cursors.slice(0, -1))}>
          {gt("Previous")}
        </Button>
      )}
      {next && (
        <Button size="sm" variant="outline" onClick={() => setCursors([...cursors, next])}>
          {gt("Next")}
        </Button>
      )}
    </section>
  );
}
