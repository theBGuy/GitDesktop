// The detail views' label picker sends at close only what the user toggled
// since it opened: a label someone else added or removed while it was open,
// which a details refetch hands in as new `labels`, is left alone.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LabelsPopover } from "@/features/conversations/LabelsPopover";
import {
  LABEL_LIST_BOUND,
  labelsNotRemovedLine,
} from "@/features/conversations/label-picker-model";
import {
  forgeEditLabels,
  forgeRepoLabels,
  forgeRepoWriteAccess,
  forgeStatus,
} from "@/lib/git/api";
import { beginRemoteWrite, repoLabelsOptions } from "@/lib/git/queries";
import type { ForgeStatus, RepoLabel } from "@/lib/git/types";

vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    dismiss: vi.fn(),
  }),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeRepoLabels: vi.fn(),
  forgeRepoWriteAccess: vi.fn(),
  forgeEditLabels: vi.fn(),
}));

const REPO = "C:/repo";
const LENS = "origin" as const;
type Provider = "github" | "gitlab";

/** The repository's label list: GitHub rows carry node ids, GitLab's none. */
const listed = (provider: Provider, name: string): RepoLabel => ({
  id: provider === "github" ? `id-${name}` : "",
  name,
  color: "0e8a16",
});
/** A label as the item's details embed it: no id on either forge. */
const embedded = (name: string): RepoLabel => ({
  id: "",
  name,
  color: "0e8a16",
});

beforeEach(() => {
  for (const fn of [
    forgeStatus,
    forgeRepoLabels,
    forgeRepoWriteAccess,
    forgeEditLabels,
  ])
    vi.mocked(fn).mockReset();
  vi.mocked(toast.info).mockReset();
});

/** Applied labels: a bare name is embedded (no id), a label is taken as is. */
type Applied = (string | RepoLabel)[];
const asApplied = (labels: Applied) =>
  labels.map((l) => (typeof l === "string" ? embedded(l) : l));

function setup(provider: Provider, applied: Applied) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const labels = ["bug", "docs"].map((n) => listed(provider, n));
  client.setQueryData(repoLabelsOptions(REPO, LENS).queryKey, labels);
  vi.mocked(forgeRepoLabels).mockResolvedValue(labels);
  const status = { provider, authenticated: true } as ForgeStatus;
  client.setQueryData(["repo", REPO, "forge-status"], status);
  vi.mocked(forgeStatus).mockResolvedValue(status);
  vi.mocked(forgeRepoWriteAccess).mockReturnValue(new Promise(() => undefined));
  vi.mocked(forgeEditLabels).mockResolvedValue(undefined);
  const tree = (names: Applied) => (
    <QueryClientProvider client={client}>
      <LabelsPopover
        repoPath={REPO}
        enabled
        number={7}
        target={provider === "github" ? "issue" : "mr"}
        labelableId="I_7"
        labels={asApplied(names)}
        lens={LENS}
      />
    </QueryClientProvider>
  );
  const view = render(tree(applied));
  return {
    client,
    user: userEvent.setup(),
    /** A details refetch while the picker is open: the item's labels as
     *  someone else left them. */
    refetch: (names: Applied) => view.rerender(tree(names)),
  };
}

type User = ReturnType<typeof userEvent.setup>;

async function open(user: User) {
  await user.click(screen.getByRole("combobox", { name: "Edit labels" }));
  const popup = await screen.findByRole("dialog", { name: "Labels" });
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

const toggle = (user: User, popup: HTMLElement, name: string) =>
  user.click(within(popup).getByRole("option", { name }));

async function close(user: User) {
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
  );
  // Lets a mutation the close started reach the api.
  await act(() => new Promise((r) => setTimeout(r, 0)));
}

const sent = () => {
  expect(forgeEditLabels).toHaveBeenCalledTimes(1);
  const call = vi.mocked(forgeEditLabels).mock.calls[0];
  return {
    addIds: call[4],
    removeIds: call[5],
    addNames: call[6],
    removeNames: call[7],
  };
};

describe("the detail label picker's close delta", () => {
  it.each<Provider>(["github", "gitlab"])(
    "%s: a label added underneath, closed untouched, sends nothing",
    async (provider) => {
      const { user, refetch } = setup(provider, ["bug"]);
      await open(user);
      refetch(["bug", "docs"]);
      await close(user);
      expect(forgeEditLabels).not.toHaveBeenCalled();
    },
  );

  it("an untouched close sends and says nothing after a refetch and a remote change", async () => {
    const { user, client, refetch } = setup("github", ["bug"]);
    await open(user);
    refetch(["docs"]);
    act(() => beginRemoteWrite(client, REPO)());
    await close(user);
    expect(forgeEditLabels).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("GitHub: unchecking bug after docs was added underneath removes only bug, by id", async () => {
    const { user, refetch } = setup("github", ["bug"]);
    const popup = await open(user);
    refetch(["bug", "docs"]);
    await toggle(user, popup, "bug");
    await close(user);
    expect(sent()).toEqual({
      addIds: [],
      removeIds: ["id-bug"],
      addNames: [],
      removeNames: ["bug"],
    });
  });

  it("GitLab: unchecking bug after docs was added underneath removes only bug, by name", async () => {
    const { user, refetch } = setup("gitlab", ["bug"]);
    const popup = await open(user);
    refetch(["bug", "docs"]);
    await toggle(user, popup, "bug");
    await close(user);
    expect(sent()).toEqual({
      addIds: [],
      removeIds: [],
      addNames: [],
      removeNames: ["bug"],
    });
  });

  it.each<[Provider, string[]]>([
    ["github", ["id-docs"]],
    ["gitlab", []],
  ])(
    "%s: bug removed underneath, docs checked, adds only docs",
    async (provider, addIds) => {
      const { user, refetch } = setup(provider, ["bug"]);
      const popup = await open(user);
      refetch([]);
      await toggle(user, popup, "docs");
      await close(user);
      expect(sent()).toEqual({
        addIds,
        removeIds: [],
        addNames: ["docs"],
        removeNames: [],
      });
    },
  );

  it.each<Provider>(["github", "gitlab"])(
    "%s: docs checked while someone else adds it sends no add",
    async (provider) => {
      const { user, refetch } = setup(provider, ["bug"]);
      const popup = await open(user);
      await toggle(user, popup, "docs");
      refetch(["bug", "docs"]);
      await close(user);
      expect(forgeEditLabels).not.toHaveBeenCalled();
    },
  );

  /** A labels read answering while the picker is open, without bug. */
  const relist = async (client: QueryClient, labels: RepoLabel[]) => {
    vi.mocked(forgeRepoLabels).mockResolvedValue(labels);
    await act(() =>
      client.refetchQueries({
        queryKey: repoLabelsOptions(REPO, LENS).queryKey,
        exact: true,
      }),
    );
  };
  const bound = (provider: Provider) => [
    listed(provider, "docs"),
    ...Array.from({ length: LABEL_LIST_BOUND - 1 }, (_, i) =>
      listed(provider, `l${i}`),
    ),
  ];

  it.each<[string, Provider, (p: Provider) => RepoLabel[], string[], string[]]>(
    [
      [
        "GitHub, whole list: only the add",
        "github",
        (p) => [listed(p, "docs")],
        [],
        [],
      ],
      [
        "GitHub, list at the bound: the remove too",
        "github",
        bound,
        ["id-bug"],
        ["bug"],
      ],
      [
        "GitLab: the remove too, by name",
        "gitlab",
        (p) => [listed(p, "docs")],
        [],
        ["bug"],
      ],
    ],
  )(
    "a label gone from the list while open, unchecked beside an add: %s",
    async (_what, provider, list, removeIds, removeNames) => {
      const { user, client } = setup(provider, ["bug"]);
      const popup = await open(user);
      await relist(client, list(provider));
      await toggle(user, popup, "bug");
      await toggle(user, popup, "docs");
      await close(user);
      expect(sent()).toEqual({
        addIds: provider === "github" ? ["id-docs"] : [],
        removeIds,
        addNames: ["docs"],
        removeNames,
      });
      expect(toast.info).not.toHaveBeenCalled();
    },
  );

  const renamed = (from: RepoLabel, name: string): RepoLabel => ({
    ...from,
    name,
  });

  it.each<[string, Applied, Applied]>([
    [
      "its id",
      [listed("github", "docs")],
      [renamed(listed("github", "docs"), "Docs")],
    ],
    ["no id", ["docs"], ["Docs"]],
  ])(
    "GitHub: an uncheck whose label the list and the item, with %s, both rename in case only removes it by id",
    async (_what, applied, after) => {
      const docs = listed("github", "docs");
      const { user, client, refetch } = setup("github", applied);
      const popup = await open(user);
      await toggle(user, popup, "docs");
      await relist(client, [listed("github", "bug"), renamed(docs, "Docs")]);
      refetch(after);
      await close(user);
      expect(sent()).toEqual({
        addIds: [],
        removeIds: ["id-docs"],
        addNames: [],
        removeNames: ["docs"],
      });
      expect(toast.info).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Applied]>([
    ["its id at open", [listed("github", "docs")]],
    ["no id at open, its row's id", ["docs"]],
  ])(
    "GitHub: an uncheck of a label renamed away, by %s, is not removed while a new label takes its name",
    async (_what, applied) => {
      const { user, client, refetch } = setup("github", applied);
      const popup = await open(user);
      await toggle(user, popup, "docs");
      const newDocs = { ...listed("github", "docs"), id: "id-new" };
      await relist(client, [
        listed("github", "bug"),
        renamed(listed("github", "docs"), "security"),
        newDocs,
      ]);
      refetch([newDocs]);
      await close(user);
      expect(toast.info).toHaveBeenCalledWith(labelsNotRemovedLine(["docs"]));
      expect(forgeEditLabels).not.toHaveBeenCalled();
    },
  );

  it("GitHub: an uncheck of a label the whole list lost, beside a new label of its name, sends and says nothing", async () => {
    const { user, client } = setup("github", [listed("github", "docs")]);
    const popup = await open(user);
    await toggle(user, popup, "docs");
    await relist(client, [
      listed("github", "bug"),
      { ...listed("github", "docs"), id: "id-new" },
    ]);
    await close(user);
    expect(forgeEditLabels).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("an uncheck of a label someone else already removed sends nothing", async () => {
    const { user, refetch } = setup("github", ["bug"]);
    const popup = await open(user);
    await toggle(user, popup, "bug");
    refetch([]);
    await close(user);
    expect(forgeEditLabels).not.toHaveBeenCalled();
  });
});
