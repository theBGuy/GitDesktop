// The caret helper measures in a copy that has to wrap as the textarea does.
// jsdom has no layout, so only the copying itself is checked here.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { getCaretCoordinates } from "@/lib/textarea-caret";
import { unmockedCommands } from "./setup";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

it("copies the textarea's computed scrollbar-gutter onto its measuring copy", () => {
  const area = document.body.appendChild(document.createElement("textarea"));
  area.value = "some words";
  // jsdom may not know the property, so the computed read answers for it.
  const real = window.getComputedStyle(area);
  vi.spyOn(window, "getComputedStyle").mockReturnValue(
    new Proxy(real, {
      get(style, key) {
        if (key === "getPropertyValue")
          return (name: string) =>
            name === "scrollbar-gutter"
              ? "stable"
              : style.getPropertyValue(name);
        return Reflect.get(style, key, style);
      },
    }),
  );
  const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
  getCaretCoordinates(area, 4);
  expect(write).toHaveBeenCalledWith("scrollbar-gutter", "stable");
});
