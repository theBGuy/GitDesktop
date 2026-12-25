/** Whether Escape was about to empty a combobox, which this refuses: call it first in both
 *  `onInputValueChange` and `onValueChange`. Base UI clears the field on that key while its
 *  list is closed, and keeps the key from the popover or dialog around it. Refused, the key
 *  travels on and only closes, and the user empties the field by deleting. */
export function refusesEscape(details: {
  reason: string;
  cancel: () => void;
  allowPropagation: () => void;
}): boolean {
  if (details.reason !== "escape-key") return false;
  details.cancel();
  details.allowPropagation();
  return true;
}
