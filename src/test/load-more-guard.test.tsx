import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLoadMoreGuard } from "@/features/conversations/useLoadMoreGuard";
import { useUiStore } from "@/lib/stores/ui";

const st = () => useUiStore.getState();

// The caller's limit is a prop the test moves by hand, so a rollback the guard
// asks for through `setLimit` stays unsynced until the test applies it. Any
// read past the first page fails.
const setLimit = vi.fn();
function Harness({ limit }: { limit: number }) {
  const more = useLoadMoreGuard({ identity: "repo\nopen", limit, setLimit });
  const failing = more.limit > 100;
  const shown = more.observe({
    isSuccess: !failing,
    isError: failing,
    isPlaceholderData: false,
    isFetching: false,
    isPaused: false,
  });
  return (
    <div>
      <output data-testid="limit">{more.limit}</output>
      {shown.loadMoreFailed && <p>Couldn't load more</p>}
      <button type="button" onClick={shown.retryLoadMore}>
        Retry
      </button>
    </div>
  );
}

const limitShown = () => Number(screen.getByTestId("limit").textContent);
const notice = () => screen.queryByText("Couldn't load more");

// Away and back in one batch, the caller's limit untouched: a panel hidden
// under Activity may never render the other repository, only the visit.
function awayAndBack() {
  act(() => {
    useUiStore.setState({ repoVisit: st().repoVisit + 1 });
    useUiStore.setState({ repoVisit: st().repoVisit + 1 });
  });
}

/** A Load more to 200 that fails, its rollback to 100 left unsynced. */
function failedLoadMore() {
  const view = render(<Harness limit={100} />);
  view.rerender(<Harness limit={200} />);
  expect(limitShown()).toBe(100);
  expect(notice()).not.toBeNull();
  expect(setLimit).toHaveBeenLastCalledWith(100);
  setLimit.mockClear();
  return view;
}

beforeEach(() => {
  useUiStore.setState({ repoVisit: 7 });
  setLimit.mockClear();
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState());
});

describe("useLoadMoreGuard across repository visits", () => {
  it("a new visit keeps an unsynced rollback and hides the notice and its Retry", () => {
    failedLoadMore();

    awayAndBack();
    expect(limitShown()).toBe(100);
    expect(notice()).toBeNull();
    act(() => screen.getByRole("button", { name: "Retry" }).click());
    expect(setLimit).not.toHaveBeenCalledWith(200);
  });

  it("a Load more that fails again in the new visit shows the notice", () => {
    const view = failedLoadMore();
    awayAndBack();
    expect(notice()).toBeNull();

    view.rerender(<Harness limit={100} />);
    expect(notice()).toBeNull();
    view.rerender(<Harness limit={200} />);
    expect(limitShown()).toBe(100);
    expect(notice()).not.toBeNull();
  });

  it("a failure in the same visit shows the notice, and its Retry asks for the failed limit", () => {
    failedLoadMore();

    act(() => screen.getByRole("button", { name: "Retry" }).click());
    expect(setLimit).toHaveBeenCalledWith(200);
  });
});
