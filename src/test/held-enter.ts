/** Watches a held Enter's auto-repeats (user-event `{Enter>N}` with a
 *  `delay`) on `button`: calls `land` on the first repeat that finds it busy,
 *  so the page answers while the key is still down. `states[0] === "true"`
 *  proves the busy hold rendered under the key; `liveAfterBusy()` proves a
 *  later repeat reached that same button re-enabled (a repeat that landed
 *  anywhere else, `<body>` included, never counts). */
export function watchHeldEnter(button: Element, land: () => void) {
  const states: (string | null)[] = [];
  let busySeen = false;
  let liveAfterBusy = false;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !e.repeat || !(e.target instanceof Element))
      return;
    const onButton = e.target === button;
    const state = onButton
      ? e.target.getAttribute("aria-disabled")
      : "elsewhere";
    if (onButton && state === "true" && !busySeen) {
      busySeen = true;
      land();
    } else if (busySeen && onButton && state !== "true") {
      liveAfterBusy = true;
    }
    states.push(state);
  };
  document.addEventListener("keydown", onKeyDown, true);
  return {
    states,
    liveAfterBusy: () => liveAfterBusy,
    stop: () => document.removeEventListener("keydown", onKeyDown, true),
  };
}
