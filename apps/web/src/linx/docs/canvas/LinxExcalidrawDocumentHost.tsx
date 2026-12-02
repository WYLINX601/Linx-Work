import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import {
  clearProjectFileQueryData,
  getProjectFileConflictReadAtom,
  getServerConfirmedProjectFileQueryData,
  submitConfirmedProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { resolveConflict, useFileSaveConflict } from "~/components/files/fileSaveSessions";
import { m } from "~/i18n/messages";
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
  // The bytes and digest of the one disk read that was adopted. The surface must
  // pair them until its contents prop catches up, even if a refresh has already
  // moved the regular query cache to a newer revision.
  const [adoptedRevision, setAdoptedRevision] = useState<{
    readonly contents: string;
    readonly sha256: string | null;
  } | null>(null);
  const [adoptNotice, setAdoptNotice] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the conflicting disk revision, which lives outside React.
  useEffect(() => {
    if (conflict === null) return;
    let cancelled = false;
    void executeAtomQuery(
      appAtomRegistry,
      getProjectFileConflictReadAtom(environmentId, cwd, relativePath),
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
    setAdoptNotice(null);
    const result = await executeAtomQuery(
      appAtomRegistry,
      getProjectFileConflictReadAtom(environmentId, cwd, relativePath),
      { label: "linx.canvas.conflictRead", refresh: true },
    );
    if (result._tag !== "Success") {
      // The disk side never loaded. Discarding the draft now would lose the only copy.
      setAdoptNotice(
        m(msg("The disk version could not be read, so your local draft is still here. Try again.")),
      );
      return;
    }
    const contents = result.value.exists === false ? "" : result.value.contents;
    const sha256 = result.value.sha256 ?? null;
    const resolved = await resolveConflict(target, "reload_disk", undefined, {
      contents,
      sha256,
      exists: result.value.exists !== false,
    });
    if (!resolved) return;
    // The mounted surface reads its scene from the host's cached contents; publish
    // the exact revision that was just adopted as server-confirmed. A draft overlay
    // (`saved: false`) would never yield to the next external read and would let a
    // later edit pair the adopted scene with a newer digest.
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    submitConfirmedProjectFileQueryData(
      environmentId,
      cwd,
      relativePath,
      contents,
      sha256,
      result.value.exists !== false,
    );
    setAdoptedRevision({ contents, sha256 });
  };

  const keepLocal = async () => {
    const resolved = await resolveConflict(target, "keep_local");
    if (!resolved) {
      setAdoptNotice(
        m(
          msg(
            "The canvas could not be saved over the disk version. Your local edits are still here; try again.",
          ),
        ),
      );
    }
  };

  const saveCopy = (copyPath: string) => resolveConflict(target, "save_copy", copyPath);

  return (
    <>
      <LinxExcalidrawSurface
        {...props}
        {...(adoptedRevision !== null && adoptedRevision.contents === props.contents
          ? { documentSha256: adoptedRevision.sha256 }
          : {})}
      />
      <FileRevisionConflictDialog
        open={conflict !== null}
        filePath={relativePath}
        baseContents={conflict?.baseContents ?? serverContents(relativePath, environmentId, cwd)}
        localContents={conflict?.localContents ?? ""}
        diskContents={diskContents}
        notice={adoptNotice}
        onAdoptDisk={adoptDisk}
        onKeepLocal={keepLocal}
        onSaveCopy={saveCopy}
      />
    </>
  );
}
