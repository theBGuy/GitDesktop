import {
  type MouseEvent,
  type PointerEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  crossedLiftThreshold,
  isCancelKey,
  isLiftPress,
} from "@/features/projects/drag/drag-model";
import { isTrustedEvent } from "@/features/projects/drag/trusted-event";
import { hasChordModifier } from "@/lib/hotkeys/binding";
import { cellOf } from "./strip-focus";
import { dropIndex } from "./tab-model";

/** A lifted tab and the full-order index a drop would move it to (null while the
 *  pointer is over no cell). */
export interface TabDrag {
  identity: string;
  to: number | null;
}

interface Session {
  identity: string;
  from: number;
  /** The strip order at the press; any change cancels the drag. */
  order: string;
  pointerId: number;
  x: number;
  y: number;
  lifted: boolean;
  stop: () => void;
}

const orderKey = (order: readonly string[]) => JSON.stringify(order);

/**
 * Pointer reorder for the strip's visible tabs. A plain primary mouse press on a
 * tab's pick button lifts after the board's threshold; the drop moves the tab to
 * the full-order index of the visible cell under the pointer, and the click that
 * ends a lifted drag is swallowed. A trusted Escape, pointercancel, lost capture,
 * a window blur or a change of the tab list cancel it with no write.
 */
export function useTabDrag({
  nav,
  order,
  onDrop,
}: {
  nav: RefObject<HTMLElement | null>;
  order: readonly string[];
  onDrop: (identity: string, toIndex: number) => void;
}) {
  const [drag, setDrag] = useState<TabDrag | null>(null);
  const session = useRef<Session | null>(null);
  const latest = useRef({ order, onDrop });
  const swallowClick = useRef(false);

  // The full-order index of the visible cell under `x`, read from the DOM, so a
  // folded tab (no cell) never takes part.
  const targetAt = (x: number): number | null => {
    const root = nav.current;
    if (root === null) return null;
    const cells = [...root.querySelectorAll<HTMLElement>("[data-strip-cell]")];
    const at = dropIndex(
      x,
      cells.map((cell) => {
        const box = cell.getBoundingClientRect();
        return { left: box.left, width: box.width };
      }),
    );
    const id = cells[at]?.dataset.stripCell;
    if (id === undefined) return null;
    const index = latest.current.order.indexOf(id);
    return index === -1 ? null : index;
  };

  const end = () => {
    const s = session.current;
    if (s === null) return;
    session.current = null;
    s.stop();
    setDrag(null);
  };

  useLayoutEffect(() => {
    latest.current = { order, onDrop };
    const s = session.current;
    if (s !== null && s.order !== orderKey(order)) end();
  });

  useEffect(
    () => () => {
      session.current?.stop();
      session.current = null;
    },
    [],
  );

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (
      !isLiftPress({
        pointerType: e.pointerType,
        isPrimary: e.isPrimary,
        button: e.button,
        modified: hasChordModifier(e) || e.shiftKey,
      })
    )
      return;
    // Only the pick button lifts; the close button keeps its plain press.
    const button =
      e.target instanceof Element
        ? e.target.closest<HTMLElement>("[data-strip-item]")
        : null;
    const identity = cellOf(button);
    if (button === null || identity === null) return;
    if (button.dataset.stripItem !== identity) return;
    const from = latest.current.order.indexOf(identity);
    if (from === -1) return;
    end();

    let captured: Element | null = null;
    const onMove = (ev: globalThis.PointerEvent) => {
      const s = session.current;
      if (s === null || ev.pointerId !== s.pointerId) return;
      if (!s.lifted) {
        if (!crossedLiftThreshold(ev.clientX - s.x, ev.clientY - s.y)) return;
        s.lifted = true;
        const cell = button.closest("[data-strip-cell]");
        try {
          cell?.setPointerCapture?.(s.pointerId);
          captured = cell;
          captured?.addEventListener("lostpointercapture", end);
        } catch {
          // No capture (the pointer is gone): the window listeners still see it.
        }
      }
      setDrag({ identity: s.identity, to: targetAt(ev.clientX) });
    };
    const onUp = (ev: globalThis.PointerEvent) => {
      const s = session.current;
      if (s === null || ev.pointerId !== s.pointerId) return;
      const lifted = s.lifted;
      const to = lifted ? targetAt(ev.clientX) : null;
      end();
      if (!lifted) return;
      // The click this release produces is the drag's, not a pick.
      swallowClick.current = true;
      window.setTimeout(() => {
        swallowClick.current = false;
      }, 0);
      if (to !== null && to !== s.from) latest.current.onDrop(s.identity, to);
    };
    const onCancel = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === session.current?.pointerId) end();
    };
    const onKey = (ev: KeyboardEvent) => {
      if (!isCancelKey({ key: ev.key, trusted: isTrustedEvent(ev) })) return;
      if (session.current?.lifted) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      end();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", end);
    session.current = {
      identity,
      from,
      order: orderKey(latest.current.order),
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      lifted: false,
      stop: () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKey, true);
        window.removeEventListener("blur", end);
        captured?.removeEventListener("lostpointercapture", end);
      },
    };
  };

  const onClickCapture = (e: MouseEvent<HTMLElement>) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  return { drag, onPointerDown, onClickCapture };
}
