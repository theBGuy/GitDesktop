import {
  BrowsersIcon,
  MinusIcon,
  SquareIcon,
  XIcon,
} from "@phosphor-icons/react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type ReactNode, useEffect, useState } from "react";
import { BrandMark } from "@/components/BrandMark";
import { isMac, isWindows } from "@/lib/hotkeys/binding";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";

function usesUnifiedTitleBar() {
  return (isWindows || isMac) && isTauri();
}

export function WindowTitleBar({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const unified = usesUnifiedTitleBar();

  return (
    <header
      className="flex shrink-0 border-b bg-background"
      data-tauri-drag-region={unified ? "" : undefined}
    >
      {unified && isMac && <div aria-hidden className="w-24 shrink-0" />}
      <div
        className={cn("flex min-w-0 flex-1 items-center", className)}
        data-tauri-drag-region={unified ? "" : undefined}
      >
        {children}
      </div>
      {unified && isWindows && <WindowControls />}
    </header>
  );
}

export function WindowDragSpace() {
  return (
    <div
      aria-hidden
      className="min-w-3 flex-1 self-stretch"
      data-tauri-drag-region={usesUnifiedTitleBar() ? "" : undefined}
    />
  );
}

export function StartupTitleBar() {
  if (!usesUnifiedTitleBar()) return null;

  return (
    <WindowTitleBar className="gap-2 px-4 py-3">
      <BrandMark className="size-5" />
      <span className="text-sm font-medium">GitDesktop</span>
      <WindowDragSpace />
    </WindowTitleBar>
  );
}

const CAPTION_BUTTON_CLASS =
  "relative inline-flex w-9 items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground active:bg-accent focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&_svg]:size-3.5";

function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const maximizeLabel = maximized ? "Restore window" : "Maximize window";

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let active = true;
    let unlisten: (() => void) | undefined;

    function updateMaximized() {
      void appWindow
        .isMaximized()
        .then((value) => {
          if (active) setMaximized(value);
        })
        .catch(() => undefined);
    }

    void appWindow
      .onResized(updateMaximized)
      .then((stop) => {
        if (!active) {
          stop();
          return;
        }
        unlisten = stop;
        updateMaximized();
      })
      .catch(updateMaximized);

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return (
    <div className="flex shrink-0">
      <button
        type="button"
        className={CAPTION_BUTTON_CLASS}
        aria-label="Minimize window"
        title="Minimize window"
        onClick={() => void getCurrentWindow().minimize().catch(toastError)}
      >
        <MinusIcon aria-hidden />
      </button>
      <button
        type="button"
        className={CAPTION_BUTTON_CLASS}
        aria-label={maximizeLabel}
        title={maximizeLabel}
        onClick={() =>
          void getCurrentWindow().toggleMaximize().catch(toastError)
        }
      >
        {maximized ? <BrowsersIcon aria-hidden /> : <SquareIcon aria-hidden />}
      </button>
      <button
        type="button"
        className={cn(
          CAPTION_BUTTON_CLASS,
          "hover:bg-destructive/15 hover:text-foreground active:bg-destructive/25",
        )}
        aria-label="Close window"
        title="Close window"
        onClick={() => void getCurrentWindow().close().catch(toastError)}
      >
        <XIcon aria-hidden />
      </button>
    </div>
  );
}
