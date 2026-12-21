import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CommitRow,
  CommitsList,
  useCommitRowLanding,
} from "@/features/conversations/CommitsList";

const row = (id: string): CommitRow => ({
  id,
  subject: `Commit ${id}`,
  shortSha: id,
  author: "Ada",
});

/** A pull request's Commits section, drilled into `opened`, with Back. */
function Section({
  identity,
  section,
  commits,
  opened,
}: {
  identity: string;
  section: "commits" | "files";
  commits: CommitRow[];
  opened: string;
}) {
  const [drilled, setDrilled] = useState<string | null>(opened);
  const landing = useCommitRowLanding(
    identity,
    section === "commits" && drilled === null,
  );
  if (section !== "commits") return <p>Files</p>;
  if (drilled !== null)
    return (
      <button
        type="button"
        onClick={() => {
          landing.leave(drilled);
          setDrilled(null);
        }}
      >
        Back to commits
      </button>
    );
  return (
    <CommitsList
      commits={commits}
      emptyMessage="No commits."
      onSelect={setDrilled}
      selectedId={drilled}
      listRef={landing.listRef}
    />
  );
}

// Frames run only when a test flushes them, so a switch can land between the
// list's render and the landing.
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  frames = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const flushFrames = () =>
  act(() => {
    for (const cb of frames.splice(0)) cb(0);
  });

async function back() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Back to commits" }));
}

describe("Back from a commit drill-in", () => {
  it("lands focus on the opened commit's row", async () => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c2"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    expect(document.activeElement?.getAttribute("data-row")).toBe("c2");
  });

  it("lands on the first row when the opened commit left the list", async () => {
    render(
      <Section
        identity="pr-1"
        section="commits"
        commits={[row("c1"), row("c3")]}
        opened="c2"
      />,
    );
    await back();
    flushFrames();
    expect(document.activeElement?.getAttribute("data-row")).toBe("c1");
  });

  it("lands on the list's scroll viewport when the list is empty", async () => {
    render(
      <Section identity="pr-1" section="commits" commits={[]} opened="c2" />,
    );
    await back();
    flushFrames();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement?.getAttribute("data-slot")).toBe(
      "scroll-area-viewport",
    );
    expect(document.activeElement).toContainElement(
      screen.getByText("No commits."),
    );
  });

  it("lands nothing on the list once another pull request shows before the landing", async () => {
    const commits = [row("c1"), row("c2")];
    const { rerender } = render(
      <Section
        identity="pr-1"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    await back();
    rerender(
      <Section
        identity="pr-2"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("lands nothing once another section shows before the landing", async () => {
    const commits = [row("c1"), row("c2")];
    const { rerender } = render(
      <Section
        identity="pr-1"
        section="commits"
        commits={commits}
        opened="c2"
      />,
    );
    await back();
    rerender(
      <Section identity="pr-1" section="files" commits={commits} opened="c2" />,
    );
    flushFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves focus the user moved before the landing", async () => {
    render(
      <>
        <button type="button">Elsewhere</button>
        <Section
          identity="pr-1"
          section="commits"
          commits={[row("c1"), row("c2")]}
          opened="c2"
        />
      </>,
    );
    const user = userEvent.setup();
    await back();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    flushFrames();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Elsewhere" }),
    );
  });
});
