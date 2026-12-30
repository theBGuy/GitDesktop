import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { toast } from "sonner";
import { claimFileDrop, setFilesOver } from "@/features/agent/store/drop";
import {
  claimRepoOpen,
  openOrOfferInit,
  reserveRepoOpen,
  useOpenRecordedRepo,
} from "@/features/repository/useOpenRepoByPath";
import { validateRepo } from "@/lib/git/api";
import { platform } from "@/lib/hotkeys/binding";
import { isAppError } from "@/lib/tauri/invoke";
import { toastError } from "@/lib/toast";
import { useLatestRef } from "@/lib/use-latest-ref";
import { getZoomState } from "@/lib/zoom/zoom";
import { dropPlace } from "./drop-place";

const IMAGE_DROP_HINT =
  "To add an image to a comment, paste it or use Attach image.";

const BOX_TAKES_NONE = "The message box can't take files right now.";

/** An image dropped on the window is most likely meant for a comment. */
const IMAGE_PATH = /\.(png|jpe?g|gif|webp)$/i;

const view = () => ({
  platform,
  pixelRatio: window.devicePixelRatio,
  zoom: getZoomState().level,
});

/**
 * Opens a git repository by dropping its folder onto the window, and offers to make
 * one of a folder that isn't; the Agent screen hands anything but a repository to the
 * message box, which takes files and refuses a folder. Subscribes once; reads the latest
 * open tail via a ref so the native drag-drop handler isn't re-registered on every
 * render.
 */
export function useRepoDrop() {
  const openRecorded = useOpenRecordedRepo();
  const openRecordedRef = useLatestRef(openRecorded);

  useEffect(() => {
    const unlisten = getCurrentWindow().onDragDropEvent(async (event) => {
      const { payload } = event;
      const at =
        payload.type === "leave" ? null : dropPlace(payload.position, view());
      setFilesOver(payload.type === "drop" ? null : at);
      if (payload.type !== "drop" || !at) return;
      const { paths } = payload;
      const path = paths[0];
      if (!path) return;
      // The box is the one on screen at the drop, not after the wait for git.
      const claim = claimFileDrop(at);
      const attach = () => {
        if (!claim?.(paths)) toast.info(BOX_TAKES_NONE);
      };
      if (claim && paths.length > 1) {
        attach();
        return;
      }
      // A checkout's name can end in an image extension, so such a path is
      // asked about first. Its place in the request order is reserved at the
      // drop and claimed only once it proves a checkout: an image file is no
      // open request and must not retire one in flight. On the Agent screen any
      // path can be such a file.
      if (claim || IMAGE_PATH.test(path)) {
        const reservation = reserveRepoOpen();
        let info: Awaited<ReturnType<typeof validateRepo>>;
        try {
          info = await validateRepo(path);
        } catch (e) {
          // Only a path git calls no repository is the file; any other refusal
          // is git's reason about a checkout, shown as a drop shows it.
          if (!isAppError(e) || e.kind !== "notARepo") toastError(e);
          else if (claim) attach();
          else toast(IMAGE_DROP_HINT);
          return;
        }
        const stillCurrent = reservation();
        if (!stillCurrent) return;
        try {
          await openRecordedRef.current(info, stillCurrent);
        } catch (e) {
          toastError(e);
        }
        return;
      }
      // Claimed before validating, as a Recents click is: the drop is the request,
      // so a later open wins over it and a slow validate can't retire that one.
      const stillCurrent = claimRepoOpen();
      try {
        const info = await validateRepo(path);
        await openRecordedRef.current(info, stillCurrent);
      } catch (e) {
        if (!isAppError(e) || e.kind !== "notARepo") {
          toastError(e);
          return;
        }
        const open = openRecordedRef.current;
        await openOrOfferInit(path, stillCurrent, open, open);
      }
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, []);
}
