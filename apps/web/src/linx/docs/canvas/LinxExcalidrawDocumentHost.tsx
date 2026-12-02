import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useState } from "react";

import {
  getProjectFileQueryAtom,
  getServerConfirmedProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { resolveConflict, useFileSaveConflict } from "~/components/files/fileSaveSessions";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { FileRevisionConflictDialog } from "../markdown/FileRevisionConflictDialog";
import type { LinxDocPreviewProps } from "../types";
import { LinxExcalidrawSurface } from "./LinxExcalidrawSurface";

function serverContents(
  relativePath: string,
  environmentId: LinxDocPreviewProps["environmentId"],
  cwd: string,
): string {
  return getServerConfirmedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? "";
}

/**
 * Hosts the Excalidraw surface and raises the revision dialog when its required-revision save
 * session pauses on a conflict. The dialog's reload refreshes the read query first so both the
 * session and the mounted scene adopt the actual disk revision.
 */
export function LinxExcalidrawDocumentHost(props: LinxDocPreviewProps) {
  const { environmentId, cwd, relativePath } = props;
  const target = { environmentId, cwd, relativePath };
  const conflict = useFileSaveConflict(target);
  const [diskContents, setDiskContents] = useState("");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the conflicting disk revision, which lives outside React.
  useEffect(() => {
    if (conflict === null) return;
    let cancelled = false;
    void executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, cwd, relativePath),
      { label: "linx.canvas.conflictRead", refresh: true },
    ).then((result) => {
      if (cancelled || result._tag !== "Success") return;
      setDiskContents(result.value.exists === false ? "" : result.value.contents);
    });
    return () => {
      cancelled = true;
    };
  }, [conflict, environmentId, cwd, relativePath]);

  const adoptDisk = async () => {
    await executeAtomQuery(
      appAtomRegistry,
      getProjectFileQueryAtom(environmentId, cwd, relativePath),
      { label: "linx.canvas.conflictRead", refresh: true },
    );
    await resolveConflict(target, "reload_disk");
  };

  const keepLocal = async () => {
    await resolveConflict(target, "keep_local");
  };

  const saveCopy = (copyPath: string) => resolveConflict(target, "save_copy", copyPath);

  return (
    <>
      <LinxExcalidrawSurface {...props} />
      <FileRevisionConflictDialog
        open={conflict !== null}
        filePath={relativePath}
        baseContents={conflict?.baseContents ?? serverContents(relativePath, environmentId, cwd)}
        localContents={conflict?.localContents ?? ""}
        diskContents={diskContents}
        onAdoptDisk={adoptDisk}
        onKeepLocal={keepLocal}
        onSaveCopy={saveCopy}
      />
    </>
  );
}
