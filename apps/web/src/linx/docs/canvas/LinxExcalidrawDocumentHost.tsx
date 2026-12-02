import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import {
  clearProjectFileQueryData,
  getProjectFileConflictReadAtom,
  submitConfirmedProjectFileQueryData,
  useServerConfirmedProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { resolveConflict, useFileSaveConflict } from "~/components/files/fileSaveSessions";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { FileRevisionConflictDialog } from "../markdown/FileRevisionConflictDialog";
import type { LinxDocPreviewProps } from "../types";
import { LinxExcalidrawSurface } from "./LinxExcalidrawSurface";

/**
 * Hosts the Excalidraw surface and raises the revision dialog when its required-revision save
 * session pauses on a conflict. The dialog's reload refreshes the read query first so both the
 * session and the mounted scene adopt the actual disk revision.
 */
export function LinxExcalidrawDocumentHost(props: LinxDocPreviewProps) {
  const { environmentId, cwd, relativePath } = props;
  const target = { environmentId, cwd, relativePath };
  const conflict = useFileSaveConflict(target);
  const [diskRead, setDiskRead] = useState<{
    readonly forConflict: NonNullable<typeof conflict>;
    readonly contents: string;
    readonly truncated: boolean;
  } | null>(null);
  const currentDisk = diskRead !== null && diskRead.forConflict === conflict ? diskRead : null;
  const diskTooLarge = currentDisk?.truncated === true;
  // The adopted digest bridges the handoff to the regular query when that query
  // does not yet confirm the bytes the preview is displaying.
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
      setDiskRead({
        forConflict: conflict,
        contents:
          result.value.exists === false || result.value.truncated ? "" : result.value.contents,
        truncated: result.value.truncated,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [conflict, environmentId, cwd, relativePath]);

  const adoptDisk = async () => {
    if (conflict === null || diskTooLarge) return;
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
    if (result.value.truncated) {
      setDiskRead({ forConflict: conflict, contents: "", truncated: true });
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

  const serverRevision = useServerConfirmedProjectFileQueryData(environmentId, cwd, relativePath);
  const documentSha256 =
    serverRevision?.contents === props.contents &&
    !serverRevision.truncated &&
    serverRevision.sha256 !== undefined
      ? serverRevision.sha256
      : adoptedRevision?.contents === props.contents
        ? adoptedRevision.sha256
        : undefined;

  return (
    <>
      <LinxExcalidrawSurface
        {...props}
        {...(documentSha256 !== undefined ? { documentSha256 } : {})}
      />
      <FileRevisionConflictDialog
        open={conflict !== null}
        filePath={relativePath}
        baseContents={conflict?.baseContents ?? ""}
        localContents={conflict?.localContents ?? ""}
        diskContents={currentDisk?.contents ?? ""}
        adoptDisabled={diskTooLarge}
        notice={
          diskTooLarge
            ? m(
                msg(
                  "The disk file exceeds the read limit. Save a copy of your draft or open the disk file in an external editor.",
                ),
              )
            : adoptNotice
        }
        onAdoptDisk={adoptDisk}
        onKeepLocal={keepLocal}
        onSaveCopy={saveCopy}
      />
    </>
  );
}
