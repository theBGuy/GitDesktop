import { expect } from "vitest";

/** Leaves focus on the page's body, as a browser does with an element it hides.
 *  jsdom keeps it there and ignores a blur, so it goes with a control that
 *  leaves the page. */
export function dropFocus() {
  const leaving = document.body.appendChild(document.createElement("input"));
  leaving.focus();
  leaving.remove();
  expect(document.body).toHaveFocus();
}
