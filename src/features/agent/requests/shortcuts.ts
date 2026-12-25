// Which card the app's shortcuts and the command palette answer, over both conversations on
// screen: the one with the focus, or the only one there is.
import { type RefObject, useEffectEvent, useId, useLayoutEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { JUST_MOVED, TOO_SOON } from "./card";
import { isPalettePick, onPaletteOpen } from "./palette";
import { takesShortcut } from "./presses";

type CardAction =
  "agent-allow-once" | "agent-allow-session" | "agent-decline-request";

interface Card {
  key: string;
  node: Element | null;
  can: string[];
  run: (action: CardAction) => void;
  say: (text: string) => void;
}

/** The cards on screen. One in a hidden pane isn't here: its effects are off. */
const useCards = create<Card[]>()(() => []);

export const severalOpen = (count: number): string =>
  `${count === 2 ? "Two" : count} requests are open. Use the buttons on the card you mean.`;

interface Seen {
  up: string[];
  focused: string | undefined;
}
const seenFrom = (focused: Element | null): Seen => {
  const cards = useCards.getState();
  return {
    up: cards.map(({ key }) => key),
    focused: cards.find(({ node }) => node?.contains(focused))?.key,
  };
};

/** A pick is meant for what stood there as the palette opened: another card can be in its
 *  place by then. */
let atOpening: Seen = { up: [], focused: undefined };
onPaletteOpen((from) => {
  atOpening = seenFrom(from);
});

function answer(action: CardAction) {
  const { up, focused } = isPalettePick()
    ? atOpening
    : seenFrom(document.activeElement);
  const cards = useCards.getState();
  const meant = focused ?? (up.length === 1 ? up[0] : undefined);
  const card = cards.find(({ key }) => key === meant);
  if (card?.can.includes(action)) {
    if (takesShortcut(card.key)) card.run(action);
    else card.say(TOO_SOON);
  } else if (cards.length > 1) toast.info(severalOpen(cards.length));
  else if (!card) cards.at(0)?.say(JUST_MOVED);
}

/** Lets the shortcuts reach this card. An absent action is one it can't take now. */
export function useCardShortcuts(
  cardRef: RefObject<Element | null>,
  actions: Partial<Record<CardAction, () => void>>,
  say: (text: string) => void,
) {
  const key = useId();
  const run = useEffectEvent((action: CardAction) => actions[action]?.());
  const tell = useEffectEvent(say);
  const can = Object.keys(actions).join();
  useLayoutEffect(() => {
    const card: Card = {
      key,
      node: cardRef.current,
      can: can.split(","),
      run: (action) => run(action),
      say: (text) => tell(text),
    };
    useCards.setState(
      (all) =>
        all.some((one) => one.key === key)
          ? all.map((one) => (one.key === key ? card : one))
          : [...all, card],
      true,
    );
  }, [key, can, cardRef]);
  useLayoutEffect(
    () => () =>
      useCards.setState((all) => all.filter((one) => one.key !== key), true),
    [key],
  );

  // Each card registers for all of them: whichever registration runs, `answer` finds the
  // card that is meant.
  const offered = useCards((all) => all.flatMap((one) => one.can).join());
  const takes = (action: CardAction) => offered.split(",").includes(action);
  useHotkeyAction(
    "agent-allow-once",
    () => answer("agent-allow-once"),
    takes("agent-allow-once"),
  );
  useHotkeyAction(
    "agent-allow-session",
    () => answer("agent-allow-session"),
    takes("agent-allow-session"),
  );
  useHotkeyAction(
    "agent-decline-request",
    () => answer("agent-decline-request"),
    takes("agent-decline-request"),
  );
}
