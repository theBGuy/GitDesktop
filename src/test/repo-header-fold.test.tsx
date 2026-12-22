import { render } from "@testing-library/react";
import { afterAll, expect, it, vi } from "vitest";
import { RepoHeader } from "@/features/repository/RepoHeader";
import { unmockedCommands } from "./setup";

// The header's own two elements are under test; each child is a named stub, so
// their order reads straight off the row.
const stub = vi.hoisted(() => (name: string) => () => (
  <span data-stub={name} />
));
vi.mock("@/features/repository/RepoSwitcher", () => ({
  RepoSwitcher: stub("RepoSwitcher"),
}));
vi.mock("@/features/repository/RepositoryMenu", () => ({
  RepositoryMenu: stub("RepositoryMenu"),
}));
vi.mock("@/features/repository/BranchSwitcher", () => ({
  BranchSwitcher: stub("BranchSwitcher"),
}));
vi.mock("@/features/actions/BranchCiBadge", () => ({
  BranchCiBadge: stub("BranchCiBadge"),
}));
vi.mock("@/features/actions/BranchJiraBadge", () => ({
  BranchJiraBadge: stub("BranchJiraBadge"),
}));
vi.mock("@/features/repository/SyncControls", () => ({
  SyncControls: stub("SyncControls"),
}));
vi.mock("@/features/activity/ActivityDock", () => ({
  ActivityDock: stub("ActivityDock"),
}));
vi.mock("@/features/repository/HeaderHelpSettings", () => ({
  HeaderHelpSettings: stub("HeaderHelpSettings"),
}));

afterAll(() => expect(unmockedCommands).toEqual([]));

it("the header is the container and an inner row carries the gap that folds", () => {
  const { container } = render(<RepoHeader repoPath="C:/repos/fold" />);
  const header = container.querySelector("header") as HTMLElement;
  // An element never answers its own container query.
  for (const c of ["gap-2", "flex", "items-center"])
    expect(header).not.toHaveClass(c);
  expect(header).toHaveClass(
    "@container/repo-header",
    "border-b",
    "px-3",
    "py-2",
  );
  expect(header.children).toHaveLength(1);
  const row = header.children[0];
  expect(row).toHaveClass(
    "flex",
    "items-center",
    "gap-2",
    "@max-5xl/repo-header:gap-1",
  );
  expect(
    [...row.children].map(
      (el) =>
        el.getAttribute("data-stub") ??
        el.getAttribute("aria-label") ??
        el.getAttribute("data-slot") ??
        el.className,
    ),
  ).toEqual([
    "Back to repositories",
    "RepoSwitcher",
    "RepositoryMenu",
    "separator",
    "BranchSwitcher",
    "BranchCiBadge",
    "BranchJiraBadge",
    "flex-1",
    "SyncControls",
    "ActivityDock",
    "HeaderHelpSettings",
  ]);
});
