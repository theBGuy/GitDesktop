import { act, render, screen } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TabPanel } from "@/features/repository/TabPanel";
import { useRepoVisitKey, useRepoVisitReset } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";

const A = "C:/repo-a";
const B = "C:/repo-b";
const st = () => useUiStore.getState();

// What each commit painted: the visit key and the probe's state, read in a
// layout effect, so a frame that shows the earlier visit's state is caught.
let commits: { key: string; value: string }[] = [];
const resets = vi.fn();

function Probe({ repoPath }: { repoPath: string }) {
  const key = useRepoVisitKey(repoPath);
  const [value, setValue] = useState("clean");
  useRepoVisitReset(repoPath, () => {
    resets();
    setValue("clean");
  });
  useLayoutEffect(() => {
    commits.push({ key, value });
  });
  return (
    <button type="button" onClick={() => setValue("dirty")}>
      {value}
    </button>
  );
}

// Away and back in one batch, the probe's path held at A: a panel hidden under
// Activity may never render the other repository, only the store's repoVisit.
function awayAndBack() {
  act(() => {
    useUiStore.setState({ repoPath: B, repoVisit: st().repoVisit + 1 });
    useUiStore.setState({ repoPath: A, repoVisit: st().repoVisit + 1 });
  });
}

function dirty() {
  act(() => screen.getByRole("button").click());
  expect(screen.getByRole("button")).toHaveTextContent("dirty");
  resets.mockClear();
  commits = [];
}

beforeEach(() => {
  useUiStore.setState({ repoPath: A, repoVisit: 3 });
  resets.mockClear();
  commits = [];
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState());
});

describe("useRepoVisitReset", () => {
  it("an away-and-back the probe never rendered resets it once, before any commit shows the earlier visit", () => {
    render(<Probe repoPath={A} />);
    dirty();

    awayAndBack();
    expect(resets).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button")).toHaveTextContent("clean");
    expect(commits).toEqual([{ key: `5\n${A}`, value: "clean" }]);
  });

  it("a path move with no visit change resets it once", () => {
    const { rerender } = render(<Probe repoPath={A} />);
    dirty();

    rerender(<Probe repoPath={B} />);
    expect(resets).toHaveBeenCalledTimes(1);
    expect(commits).toEqual([{ key: `3\n${B}`, value: "clean" }]);
  });

  it("a re-render on the same visit never resets it", () => {
    const { rerender } = render(<Probe repoPath={A} />);
    dirty();

    rerender(<Probe repoPath={A} />);
    act(() => useUiStore.setState({ repoTab: "history" }));
    expect(resets).not.toHaveBeenCalled();
    expect(screen.getByRole("button")).toHaveTextContent("dirty");
  });

  it("under a hidden TabPanel, an away-and-back passes unrendered and the reveal resets it once", () => {
    const panel = (active: boolean) => (
      <TabPanel active={active}>
        <Probe repoPath={A} />
      </TabPanel>
    );
    const { rerender } = render(panel(true));
    dirty();

    rerender(panel(false));
    act(() => {
      useUiStore.setState({ repoVisit: st().repoVisit + 1 });
      useUiStore.setState({ repoVisit: st().repoVisit + 1 });
    });
    // Hidden, the probe is not rendered for a store change.
    expect(resets).not.toHaveBeenCalled();

    rerender(panel(true));
    expect(resets).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button")).toHaveTextContent("clean");
    expect(commits.filter((c) => c.key === `5\n${A}`)).toEqual([
      { key: `5\n${A}`, value: "clean" },
    ]);
  });
});
