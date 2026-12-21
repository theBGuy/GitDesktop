// DiffPlaceholder centers its content while it fits and lets a taller one grow
// downward from the box's top instead of over what sits above, scrolling it
// inside its own box so a Retry stays reachable. jsdom lays nothing out and
// loads no stylesheet, so this pins the structure that gives that: a root that
// aligns its one child at the start and scrolls vertically, and a child whose
// auto margins do the centering.
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";

const ALIGNING = /(^|\s)(justify|items|content|place)-/;

describe("DiffPlaceholder", () => {
  // Controls: restore the root's justify-center centering, or drop its
  // overflow-y-auto; red: the root's classes.
  it("centers through its content's auto margins and scrolls what doesn't fit", () => {
    const { container } = render(
      <DiffPlaceholder
        message="Could not load this diff"
        action={<button type="button">Retry</button>}
      />,
    );
    const root = container.firstElementChild as HTMLElement;
    expect(root.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["flex", "flex-col", "overflow-y-auto"]),
    );
    expect(root.className).not.toMatch(ALIGNING);
    expect(root.className).not.toMatch(/(^|\s)safe/);
    expect(root.children).toHaveLength(1);
    const content = root.firstElementChild as HTMLElement;
    expect(content.className.split(/\s+/)).toContain("m-auto");
    expect(content).toContainElement(
      screen.getByText("Could not load this diff"),
    );
    expect(content).toContainElement(
      screen.getByRole("button", { name: "Retry" }),
    );
  });
});
