import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { LazyPanelFallback } from "@/components/lazy-panel-fallback";
import {
  type AgentDialog,
  closeAgentDialog,
  noteDialogClosed,
  useAgentDialogs,
} from "@/features/agent/store/dialogs";
import { DIALOG_CLAIM_MS } from "@/lib/focus-lost";

// On the boot path only as this host: the dialogs load when the first one opens.
const AgentDialogs = lazy(() =>
  import("./AgentDialogs").then((m) => ({ default: m.AgentDialogs })),
);

/** Where the Agent page's dialogs are mounted: outside the tab panels, since both the list
 *  and the session open them. Keeps the last one mounted until its close has completed. */
export function AgentDialogsHost() {
  const dialog = useAgentDialogs((s) => s.dialog);
  const [last, setLast] = useState<{
    opening: AgentDialog;
    key: number;
  } | null>(null);
  if (dialog !== null && last?.opening !== dialog)
    setLast({ opening: dialog, key: (last?.key ?? 0) + 1 });
  const open = dialog !== null && last?.opening === dialog;
  const fading = open ? null : (last?.opening ?? null);

  const hasClosed = (opening: AgentDialog) => {
    noteDialogClosed(opening);
    setLast((now) => (now?.opening === opening ? null : now));
  };
  const onBound = useEffectEvent(hasClosed);

  // For the close that nothing reports: the rename dialog's, or one before its chunk came.
  useEffect(() => {
    if (fading === null) return;
    const bound = setTimeout(() => onBound(fading), DIALOG_CLAIM_MS);
    return () => clearTimeout(bound);
  }, [fading]);

  // A dialog nobody can see would hold every later one. A hidden view runs this cleanup too
  // and keeps its dialog; only a real unmount has taken the node away by then.
  const markRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const mark = markRef.current;
    return () => {
      const { dialog: left } = useAgentDialogs.getState();
      if (left && !mark?.isConnected) closeAgentDialog(left);
    };
  }, []);

  return (
    <>
      <span hidden ref={markRef} />
      {last && (
        <Suspense
          fallback={
            <LazyPanelFallback
              name="the dialog"
              rows={[]}
              className="sr-only"
            />
          }
        >
          <AgentDialogs
            key={last.key}
            dialog={last.opening}
            open={open}
            onClosed={() => hasClosed(last.opening)}
          />
        </Suspense>
      )}
    </>
  );
}
