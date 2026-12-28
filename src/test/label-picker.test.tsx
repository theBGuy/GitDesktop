// The shared label picker in a small host harness: filtering, selected-first
// order, the Create row's rules, the create form and every late-settle arm.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { LabelPicker } from "@/features/conversations/LabelPicker";
import {
  LABEL_CREATE_NEEDS_WRITE,
  LABEL_CREATE_REMOTE_CHANGED,
  LABEL_NAME_INVALID,
  LABEL_NOT_LOADED_REASON,
  LABELS_EDIT_REMOTE_CHANGED,
} from "@/features/conversations/label-picker-model";
import { offlinePendingMessage } from "@/features/conversations/remote-section-state";
import {
  forgeCreateLabel,
  forgeEditLabels,
  forgeRepoLabels,
  forgeStatus,
} from "@/lib/git/api";
import {
  beginRemoteWrite,
  CREATED_LABEL_TTL_MS,
  markLabelCreated,
  remoteEpochOf,
  repoLabelsOptions,
  useCreateLabel,
  useEditPrLabels,
} from "@/lib/git/queries";
import type { ForgeStatus, RemoteLens, RepoLabel } from "@/lib/git/types";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeRepoLabels: vi.fn(),
  forgeCreateLabel: vi.fn(),
  forgeEditLabels: vi.fn(),
}));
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

const REPO = "C:/repo";
const LENS = "origin" as const;
const LABELS_KEY = repoLabelsOptions(REPO, LENS).queryKey;
const DUPLICATE = "A label with that name already exists.";

const lbl = (name: string, color = "0e8a16"): RepoLabel => ({
  id: `id-${name}`,
  name,
  color,
});

/** The row label `onToggle` hands over, matched on its name. */
const row = (name: string) => expect.objectContaining({ name });

type Provider = "github" | "gitlab" | null;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({
  initial = [],
  onToggle,
  onOpenChange,
  name = "Edit labels",
  createDisabledReason,
  repoPath = REPO,
  lens = LENS,
}: {
  createDisabledReason?: string;
  repoPath?: string;
  lens?: RemoteLens;
  initial?: string[];
  onToggle?: (name: string, on: boolean, row: RepoLabel) => void;
  onOpenChange?: (open: boolean) => void;
  name?: string;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initial));
  return (
    <>
      <LabelPicker
        repoPath={repoPath}
        lens={lens}
        enabled
        selected={selected}
        onToggle={(label, on, row) => {
          onToggle?.(label, on, row);
          setSelected((prev) => {
            const next = new Set(prev);
            if (on) next.add(label);
            else next.delete(label);
            return next;
          });
        }}
        onOpenChange={onOpenChange}
        trigger={<Button variant="outline" aria-label={name} />}
        triggerChildren="Labels"
        createDisabledReason={createDisabledReason}
      />
      <output data-testid={`${name}-selected`}>
        {[...selected].sort().join(",")}
      </output>
    </>
  );
}

function setup({
  labels = [lbl("bug"), lbl("docs"), lbl("enhancement")],
  provider = "github",
  initial,
  createDisabledReason,
}: {
  createDisabledReason?: string;
  labels?: RepoLabel[] | "pending" | "fail";
  /** "none" leaves the forge status unanswered. */
  provider?: Provider | "none";
  initial?: string[];
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (Array.isArray(labels)) {
    client.setQueryData(LABELS_KEY, labels);
    vi.mocked(forgeRepoLabels).mockResolvedValue(labels);
  } else if (labels === "pending") {
    vi.mocked(forgeRepoLabels).mockReturnValue(new Promise(() => undefined));
  } else {
    vi.mocked(forgeRepoLabels).mockRejectedValue({
      kind: "gh",
      message: "boom",
    });
  }
  if (provider === "none") {
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
  } else {
    const status = { provider } as ForgeStatus;
    client.setQueryData(["repo", REPO, "forge-status"], status);
    vi.mocked(forgeStatus).mockResolvedValue(status);
  }
  const onToggle = vi.fn();
  const onOpenChange = vi.fn();
  const user = userEvent.setup();
  let reason = createDisabledReason;
  let identity: { repoPath?: string; lens?: RemoteLens } = {};
  const ui = () => (
    <QueryClientProvider client={client}>
      <Harness
        initial={initial}
        onToggle={onToggle}
        onOpenChange={onOpenChange}
        createDisabledReason={reason}
        {...identity}
      />
    </QueryClientProvider>
  );
  const utils = render(ui());
  const setReason = (next: string | undefined) => {
    reason = next;
    utils.rerender(ui());
  };
  const setIdentity = (next: typeof identity) => {
    identity = next;
    utils.rerender(ui());
  };
  return {
    client,
    user,
    onToggle,
    onOpenChange,
    setReason,
    setIdentity,
    ...utils,
  };
}

async function openPicker(
  user: ReturnType<typeof userEvent.setup>,
  name = "Edit labels",
) {
  // With the search input inside the popup, Base UI gives the trigger the
  // combobox role.
  await user.click(screen.getByRole("combobox", { name }));
  const popup = await screen.findByRole("dialog", { name: "Labels" });
  // Focus reaches the search field a frame after the popup shows, and a test
  // that starts with a keystroke types into it.
  await waitFor(() => expect(search(popup)).toHaveFocus());
  return popup;
}

const search = (popup: HTMLElement) =>
  within(popup).getByRole("combobox", { name: "Search labels" });

const createRowIn = (popup: HTMLElement, name: string) =>
  within(popup).getByRole("option", { name: `Create label "${name}"` });

const optionNames = (popup: HTMLElement) =>
  within(popup)
    .queryAllByRole("option")
    .map((o) => o.textContent);

/** The rows' names alone, without a held row's reason line. */
const rowNames = (popup: HTMLElement) =>
  optionNames(popup).map((t) => t?.replace(LABEL_NOT_LOADED_REASON, ""));

async function openForm(
  user: ReturnType<typeof userEvent.setup>,
  popup: HTMLElement,
  query = "needs",
) {
  await user.type(search(popup), query);
  await user.click(
    within(popup).getByRole("option", {
      name: `Create label "${query.trim()}"`,
    }),
  );
  const field = await within(popup).findByLabelText("Name");
  await waitFor(() => expect(field).toHaveFocus());
  return field;
}

/** The vendored Empty pads itself whenever the list is empty; with no text it
 *  must not, or a blank strip shows under the status line. */
function expectNoBlankStrip(popup: HTMLElement) {
  const empty = popup.querySelector('[data-slot="combobox-empty"]');
  expect(empty, "the Empty region is mounted").not.toBeNull();
  expect(empty?.textContent).toBe("");
  const classes = empty?.className.split(/\s+/) ?? [];
  expect(classes).toContain("py-0");
  expect(classes).not.toContain("py-2");
}

/** Holds every exit animation until `finish`, so a closed popup stays mounted
 *  the way it does while a real exit animation plays. */
let releaseExit: (() => void) | null = null;
function holdExitAnimations() {
  let release!: () => void;
  const finished = new Promise<void>((r) => {
    release = r;
  });
  const spy = vi
    .spyOn(Element.prototype, "getAnimations")
    .mockReturnValue([{ finished } as unknown as Animation]);
  releaseExit = () => {
    spy.mockRestore();
    release();
  };
  return {
    finish: async () => {
      await act(async () => {
        releaseExit?.();
        releaseExit = null;
        await finished;
      });
    },
  };
}

const selectedText = () =>
  screen.getByTestId("Edit labels-selected").textContent;

/** Counts `<form>` elements added anywhere under the body since the last take,
 *  read from the mutation records, so a form already removed still counts. */
function recordFormMounts() {
  let count = 0;
  const tally = (records: MutationRecord[]) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (
          n instanceof Element &&
          (n.matches("form") || n.querySelector("form") !== null)
        )
          count += 1;
      }
    }
  };
  const observer = new MutationObserver(tally);
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    take: () => {
      tally(observer.takeRecords());
      const taken = count;
      count = 0;
      return taken;
    },
    stop: () => observer.disconnect(),
  };
}

beforeEach(() => {
  vi.mocked(forgeCreateLabel).mockReset();
  vi.mocked(forgeRepoLabels).mockReset();
  vi.mocked(forgeStatus).mockReset();
  vi.mocked(forgeEditLabels).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.info).mockReset();
});

afterEach(() => {
  releaseExit?.();
  releaseExit = null;
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe("label picker, list view", () => {
  it("typing filters by name", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "doc");
    expect(
      within(popup).queryByRole("option", { name: "bug" }),
      "typing `doc` hides the `bug` row",
    ).toBeNull();
    expect(within(popup).getByRole("option", { name: "docs" })).toBeTruthy();
  });

  it("lists selected labels first, and a toggle never moves a row", async () => {
    const { user, onToggle } = setup({
      labels: [lbl("a"), lbl("b"), lbl("c")],
      initial: ["c"],
    });
    const popup = await openPicker(user);
    expect(optionNames(popup)).toEqual(["c", "a", "b"]);
    await user.click(within(popup).getByRole("option", { name: "b" }));
    expect(onToggle).toHaveBeenCalledWith("b", true, row("b"));
    expect(optionNames(popup)).toEqual(["c", "a", "b"]);
    expect(selectedText()).toBe("b,c");
  });

  it("the query survives a toggle", async () => {
    const { user, onToggle } = setup({
      labels: [lbl("needs-review"), lbl("needs-docs"), lbl("bug")],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "needs");
    await user.click(within(popup).getByRole("option", { name: "needs-docs" }));
    expect(
      search(popup),
      "the search text is still `needs` after toggling a row",
    ).toHaveValue("needs");
    expect(onToggle).toHaveBeenCalledWith(
      "needs-docs",
      true,
      row("needs-docs"),
    );
  });

  it("Enter toggles the highlighted row", async () => {
    const { user, onToggle } = setup();
    const popup = await openPicker(user);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onToggle).toHaveBeenCalledWith("bug", true, row("bug"));
    expect(within(popup).getByRole("option", { name: "bug" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("Space with a row highlighted types into the search and toggles nothing", async () => {
    const { user, onToggle } = setup();
    const popup = await openPicker(user);
    await user.keyboard("{ArrowDown}");
    await user.keyboard(" ");
    expect(search(popup)).toHaveValue(" ");
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("the list keeps a height cap", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    const tokens = within(popup).getByRole("listbox").className.split(/\s+/);
    expect(tokens).toContain("overflow-y-auto");
    expect(
      tokens.some((t) => t.startsWith("max-h-") && t !== "max-h-none"),
      "the list carries a max-h- token other than max-h-none",
    ).toBe(true);
    expect(tokens).not.toContain("max-h-none");
  });

  it("Down from the input reaches rows past the first screenful", async () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      lbl(`label-${String(i).padStart(3, "0")}`),
    );
    const { user, onToggle } = setup({ labels: many });
    const popup = await openPicker(user);
    expect(optionNames(popup)).toHaveLength(150);
    await user.keyboard(`${"{ArrowDown}".repeat(40)}{Enter}`);
    expect(onToggle).toHaveBeenCalledWith("label-039", true, row("label-039"));
  });
});

/** Opens the picker from the trigger with a key, or by pointer. */
async function openBy(
  user: ReturnType<typeof userEvent.setup>,
  how: "Enter" | "ArrowDown" | "pointer",
) {
  const trigger = screen.getByRole("combobox", { name: "Edit labels" });
  if (how === "pointer") {
    await user.click(trigger);
  } else {
    trigger.focus();
    await user.keyboard(`{${how}}`);
  }
  const popup = await screen.findByRole("dialog", { name: "Labels" });
  await waitFor(() =>
    expect(popup.contains(document.activeElement)).toBe(true),
  );
  return popup;
}

const highlighted = (popup: HTMLElement) =>
  popup.querySelector('[role="option"][data-highlighted]')?.textContent ?? null;

describe("label picker, highlight on open", () => {
  it.each(["Enter", "ArrowDown", "pointer"] as const)(
    "%s with nothing selected highlights no row",
    async (how) => {
      const { user } = setup();
      const popup = await openBy(user, how);
      expect(highlighted(popup)).toBeNull();
    },
  );

  it.each(["Enter", "ArrowDown", "pointer"] as const)(
    "%s with a selection highlights only the first selected row",
    async (how) => {
      const { user } = setup({ initial: ["enhancement"] });
      const popup = await openBy(user, how);
      expect(optionNames(popup)).toEqual(["enhancement", "bug", "docs"]);
      const row = highlighted(popup);
      if (how !== "pointer")
        expect(row, "a keyboard open highlights a row").not.toBeNull();
      if (row !== null)
        expect(row, "the highlighted row is the first selected one").toBe(
          "enhancement",
        );
    },
  );

  it("a reopen during the exit animation keeps the order and highlights the row still selected", async () => {
    const { user } = setup({ initial: ["enhancement"] });
    const popup = await openBy(user, "pointer");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await user.click(
      within(popup).getByRole("option", { name: "enhancement" }),
    );
    const trigger = screen.getByRole("combobox", { name: "Edit labels" });
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "false"),
    );
    expect(document.body.contains(popup), "the closing popup is mounted").toBe(
      true,
    );
    trigger.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "true"),
    );
    expect(document.body.contains(popup), "the same popup reopened").toBe(true);
    // A reopen starts from the first selected row, not the last pressed one
    // ("enhancement", turned off above): the row a reopen after a full close
    // highlights too, as the test after this one shows.
    await waitFor(() =>
      expect(
        highlighted(popup),
        "the highlight is on the row still selected",
      ).toBe("bug"),
    );
    expect(optionNames(popup)).toEqual(["enhancement", "bug", "docs"]);
    await exit.finish();
  });

  it("a reopen after toggling highlights the first selected row of the new order", async () => {
    const { user } = setup({ initial: ["enhancement"] });
    const popup = await openBy(user, "pointer");
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await user.click(
      within(popup).getByRole("option", { name: "enhancement" }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    const again = await openBy(user, "Enter");
    expect(optionNames(again)).toEqual(["bug", "docs", "enhancement"]);
    expect(
      highlighted(again),
      "the highlighted row is the first selected one",
    ).toBe("bug");
  });
});

/** Six labels in the forge's order, `docs` selected so selected-first is in
 *  play; `api` and `auth`, when a refetch adds them, sort above every row. */
const SIX = ["bug", "build", "docs", "enhancement", "question", "wontfix"];

/** Delivers a refetch's answer through the labels entry the picker reads, and
 *  waits out react-query's notify batch (a zero timeout), so the picker has
 *  rendered the answer before the caller reads the rows. */
async function refetchAnswers(client: QueryClient, names: string[]) {
  await act(async () => {
    client.setQueryData(
      LABELS_KEY,
      names.map((n) => lbl(n)),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Arrows down until `name` is the highlighted row. */
async function arrowTo(
  user: ReturnType<typeof userEvent.setup>,
  popup: HTMLElement,
  name: string,
) {
  for (let i = 0; i < 10 && highlighted(popup) !== name; i += 1)
    await user.keyboard("{ArrowDown}");
  expect(highlighted(popup)).toBe(name);
}

describe("label picker, rows held while open", () => {
  it("a refetch adding a label above the highlighted row moves nothing, and Enter toggles that row", async () => {
    const { user, client, onToggle } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await arrowTo(user, popup, "build");
    const before = optionNames(popup);
    await refetchAnswers(client, ["api", ...SIX]);
    expect(optionNames(popup), "the refetch lists no new row").toEqual(before);
    expect(highlighted(popup), "the highlight stays on build").toBe("build");
    await user.keyboard("{Enter}");
    expect(
      onToggle,
      "Enter toggles the highlighted label",
    ).toHaveBeenCalledWith("build", true, row("build"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("with a typed query, a refetch adding a match above the highlighted row moves nothing", async () => {
    const { user, client, onToggle } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "u");
    const rows = ["bug", "build", "question", 'Create label "u"'];
    expect(optionNames(popup)).toEqual(rows);
    await arrowTo(user, popup, "build");
    await refetchAnswers(client, ["auth", ...SIX]);
    expect(optionNames(popup), "the refetch lists no new row").toEqual(rows);
    expect(highlighted(popup), "the highlight stays on build").toBe("build");
    await user.keyboard("{Enter}");
    expect(
      onToggle,
      "Enter toggles the highlighted label",
    ).toHaveBeenCalledWith("build", true, row("build"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("a refetch removing labels keeps their rows; an unchecked one is held and a checked one can only be unchecked", async () => {
    const { user, client, onToggle } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await arrowTo(user, popup, "build");
    const before = rowNames(popup);
    await refetchAnswers(
      client,
      SIX.filter((n) => n !== "bug" && n !== "docs"),
    );
    expect(rowNames(popup), "the removed labels keep their rows").toEqual(
      before,
    );
    expect(highlighted(popup)).toContain("build");
    await user.keyboard("{Enter}");
    expect(
      onToggle,
      "Enter toggles the highlighted label",
    ).toHaveBeenCalledWith("build", true, row("build"));
    expect(onToggle).toHaveBeenCalledTimes(1);
    onToggle.mockClear();

    // Unchecked and gone from the read: held, with its reason, and inert.
    const bug = within(popup).getByRole("option", { name: "bug" });
    expect(bug).toHaveAttribute("aria-disabled", "true");
    expect(bug).toHaveAccessibleDescription(LABEL_NOT_LOADED_REASON);
    await user.keyboard("{ArrowUp}");
    expect(highlighted(popup)).toContain("bug");
    await user.keyboard("{Enter}");
    await user.click(bug);
    expect(onToggle, "a held row toggles nothing").not.toHaveBeenCalled();
    expect(bug).toHaveAttribute("aria-selected", "false");

    // Checked and gone: shows the reason, stays enabled, and unchecks once.
    const docs = within(popup).getByRole("option", { name: "docs" });
    expect(docs).not.toHaveAttribute("aria-disabled");
    expect(docs).toHaveAccessibleDescription(LABEL_NOT_LOADED_REASON);
    await user.keyboard("{ArrowUp}");
    expect(highlighted(popup)).toContain("docs");
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("docs", false, row("docs"));
    expect(docs, "once unchecked, it is held").toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Enter}");
    expect(onToggle, "a second Enter toggles nothing").toHaveBeenCalledTimes(1);
    expect(rowNames(popup), "no row moved").toEqual(before);
    expect(highlighted(popup)).toContain("docs");
    expect(selectedText()).toBe("build");
  });

  it("a label a refetch added shows at the next query change and at the next open", async () => {
    const { user, client } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await refetchAnswers(client, ["api", ...SIX]);
    expect(optionNames(popup)).not.toContain("api");
    await user.type(search(popup), "a");
    expect(optionNames(popup), "the keystroke lists the new label").toContain(
      "api",
    );
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    const again = await openPicker(user);
    expect(optionNames(again), "the next open lists it in order").toEqual([
      "docs",
      "api",
      ...SIX.filter((n) => n !== "docs"),
    ]);
  });

  it("the no-match line describes the listed rows until the query changes", async () => {
    const { user, client } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "api");
    expect(await within(popup).findByText("No matching labels")).toBeTruthy();
    await refetchAnswers(client, ["api", ...SIX]);
    expect(
      within(popup).queryByText("No matching labels"),
      "the line still shows after a refetch adds a match",
    ).not.toBeNull();
    expect(optionNames(popup)).toEqual(['Create label "api"']);
    await user.keyboard("{Backspace}");
    expect(optionNames(popup)).toContain("api");
    await waitFor(() =>
      expect(within(popup).queryByText("No matching labels")).toBeNull(),
    );
  });

  it("a keystroke that leaves the trimmed query unchanged keeps the rows", async () => {
    const { user, client } = setup({
      labels: SIX.map((n) => lbl(n)),
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "b");
    const before = optionNames(popup);
    await refetchAnswers(client, ["api", "bat", ...SIX]);
    await user.type(search(popup), " ");
    expect(search(popup)).toHaveValue("b ");
    expect(optionNames(popup), "a trailing space re-takes nothing").toEqual(
      before,
    );
  });

  it("a toggle keeps its row through the next keystrokes", async () => {
    const { user } = setup({
      labels: [lbl("a"), lbl("b"), lbl("c")],
      initial: ["c"],
    });
    const popup = await openPicker(user);
    await user.click(within(popup).getByRole("option", { name: "b" }));
    await user.type(search(popup), "x{Backspace}");
    expect(
      optionNames(popup),
      "a re-take sorts against the selection at open",
    ).toEqual(["c", "a", "b"]);
  });

  it("rows appear when the first answer lands while the popup shows", async () => {
    const { user, client } = setup({ labels: "pending" });
    const popup = await openPicker(user);
    expect(optionNames(popup)).toEqual([]);
    await refetchAnswers(client, ["bug", "docs"]);
    await waitFor(() => expect(optionNames(popup)).toEqual(["bug", "docs"]));
  });

  it("a retry after a failed first read shows the rows", async () => {
    const { user, client } = setup({ labels: "fail" });
    const popup = await openPicker(user);
    await within(popup).findByText("Couldn't load labels.");
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug"), lbl("docs")]);
    await act(() => client.refetchQueries({ queryKey: LABELS_KEY }));
    await waitFor(() => expect(optionNames(popup)).toEqual(["bug", "docs"]));
  });

  it("a first read refused because a remote write ran during it reads as loading", async () => {
    const { user, client } = setup({ labels: "pending" });
    const popup = await openPicker(user);
    let settleWrite: () => void = () => undefined;
    act(() => {
      settleWrite = beginRemoteWrite(client, REPO);
    });
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
    await act(() => client.resetQueries({ queryKey: LABELS_KEY }));
    await waitFor(() => {
      const state = client.getQueryState(LABELS_KEY);
      expect(state?.status).toBe("error");
      expect(state?.fetchStatus).toBe("idle");
    });
    // Lets the settled error render before the line is read.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The status line may carry a trailing joiner, hence the prefix match.
    expect(
      within(popup).getByText(/^Loading labels…/),
      "the refused read still loads",
    ).toBeTruthy();
    expect(within(popup).queryByText(/Couldn't load labels/)).toBeNull();
    act(() => settleWrite());
    await act(() => client.refetchQueries({ queryKey: LABELS_KEY }));
    await waitFor(() => expect(optionNames(popup)).toEqual(["bug"]));
  });

  it("an empty repository's hint describes the listed rows until the query changes", async () => {
    const { user, client } = setup({ labels: [] });
    const popup = await openPicker(user);
    const hint = "This repository has no labels. Type a name to create one.";
    expect(await within(popup).findByText(hint)).toBeTruthy();
    await refetchAnswers(client, ["bug"]);
    expect(optionNames(popup), "the refetch lists no row").toEqual([]);
    expect(within(popup).getByText(hint)).toBeTruthy();
    await user.type(search(popup), "b");
    expect(optionNames(popup)).toEqual(["bug", 'Create label "b"']);
  });
});

/** The popup is still open: the trigger says so and no close was committed. */
function expectStillOpen(onOpenChange: ReturnType<typeof vi.fn>) {
  expect(
    screen.getByRole("combobox", { name: "Edit labels" }),
    "the trigger still reports the popup open",
  ).toHaveAttribute("aria-expanded", "true");
  expect(onOpenChange, "no close was committed").not.toHaveBeenCalledWith(
    false,
  );
}

describe("label picker, Enter after typing", () => {
  it("a query that matches labels highlights the first filtered row, and Enter toggles it", async () => {
    const { user, onToggle, onOpenChange } = setup({
      labels: [lbl("alpha"), lbl("bug"), lbl("bugfix")],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "bu");
    expect(highlighted(popup), "typing highlights the first filtered row").toBe(
      "bug",
    );
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("bug", true, row("bug"));
    expectStillOpen(onOpenChange);
    expect(search(popup)).toHaveValue("bu");
  });

  it("a name that matches nothing highlights the Create row, and Enter opens the form with it", async () => {
    const { user, onToggle, onOpenChange } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "zz-x");
    expect(highlighted(popup)).toBe('Create label "zz-x"');
    await user.keyboard("{Enter}");
    expect(await within(popup).findByLabelText("Name")).toHaveValue("zz-x");
    expect(onToggle).not.toHaveBeenCalled();
    expectStillOpen(onOpenChange);
  });

  it("with the Create row held, Enter on a name that matches nothing does nothing", async () => {
    const { user, onToggle, onOpenChange } = setup({
      createDisabledReason: LABEL_CREATE_NEEDS_WRITE,
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "zz-x");
    const row = within(popup).getByRole("option", {
      name: 'Create label "zz-x"',
    });
    expect(row).toHaveAttribute("data-highlighted");
    const mounts = recordFormMounts();
    await user.keyboard("{Enter}");
    expect(mounts.take(), "Enter on the held row mounts no form").toBe(0);
    mounts.stop();
    expect(onToggle).not.toHaveBeenCalled();
    expectStillOpen(onOpenChange);
    expect(search(popup)).toHaveValue("zz-x");
  });

  it.each([
    ["labels loading, with a query", "pending", "x", "Loading labels…"],
    ["labels loading, with no query", "pending", "", "Loading labels…"],
    ["a failed read, with a query", "fail", "x", "Couldn't load labels."],
    [
      "an empty repository, with no query",
      [],
      "",
      "This repository has no labels. Type a name to create one.",
    ],
  ] as const)(
    "%s: Enter in the search keeps the picker open",
    async (_case, labels, query, line) => {
      const { user, onToggle, onOpenChange } = setup({
        labels: labels === "pending" || labels === "fail" ? labels : [],
      });
      const popup = await openPicker(user);
      expect(await within(popup).findByText(line)).toBeTruthy();
      if (query !== "") await user.type(search(popup), query);
      expect(search(popup)).toHaveFocus();
      expect(highlighted(popup), "no row is highlighted").toBeNull();
      await user.keyboard("{Enter}");
      expectStillOpen(onOpenChange);
      expect(onToggle).not.toHaveBeenCalled();
      expect(document.body.contains(popup)).toBe(true);
    },
  );

  it("after a pick the picked row stays highlighted, so Enter again undoes it", async () => {
    const { user, onToggle, onOpenChange } = setup({
      labels: [lbl("alpha"), lbl("bug"), lbl("bugfix")],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "bu");
    await user.keyboard("{ArrowDown}");
    expect(highlighted(popup)).toBe("bugfix");
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenLastCalledWith("bugfix", true, row("bugfix"));
    expect(search(popup)).toHaveValue("bu");
    expect(optionNames(popup)).toEqual(["bug", "bugfix", 'Create label "bu"']);
    expect(highlighted(popup), "the picked row keeps the highlight").toBe(
      "bugfix",
    );
    await user.keyboard("{Enter}");
    expect(onToggle).toHaveBeenLastCalledWith("bugfix", false, row("bugfix"));
    expect(highlighted(popup)).toBe("bugfix");
    expectStillOpen(onOpenChange);
  });

  it("Space keeps the highlighted row, and the next letter highlights the first filtered row", async () => {
    const { user, onToggle } = setup();
    const popup = await openPicker(user);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(highlighted(popup)).toBe("docs");
    await user.keyboard(" ");
    expect(search(popup)).toHaveValue(" ");
    expect(highlighted(popup), "a bare space filters nothing").toBe("docs");
    await user.keyboard("e");
    expect(optionNames(popup)).toEqual(["enhancement", 'Create label "e"']);
    expect(highlighted(popup)).toBe("enhancement");
    expect(onToggle).not.toHaveBeenCalled();
  });
});

describe("label picker, arrow keys at the list edges", () => {
  // Rows: bug, bugfix, Create "bu" with the query; alpha, bug, bugfix without.
  async function edgeSetup(query: string, createDisabledReason?: string) {
    const ctx = setup({
      labels: [lbl("alpha"), lbl("bug"), lbl("bugfix")],
      createDisabledReason,
    });
    const popup = await openPicker(ctx.user);
    if (query === "") await ctx.user.keyboard("{ArrowDown}");
    else await ctx.user.type(search(popup), query);
    return { ...ctx, popup };
  }
  const EDGES = [
    ["no query", "", "alpha", "bugfix"],
    ["a query", "bu", "bug", 'Create label "bu"'],
  ] as const;

  it.each(EDGES)(
    "with %s, ArrowUp on the first row wraps to the last, never to the search",
    async (_case, query, first, last) => {
      const { user, popup } = await edgeSetup(query);
      expect(highlighted(popup)).toBe(first);
      await user.keyboard("{ArrowUp}");
      expect(highlighted(popup)).toBe(last);
      expect(search(popup)).toHaveAttribute("aria-activedescendant");
    },
  );

  it.each(EDGES)(
    "with %s, ArrowDown on the last row wraps to the first, never to the search",
    async (_case, query, first, last) => {
      const { user, popup } = await edgeSetup(query);
      await user.keyboard("{ArrowDown}{ArrowDown}");
      expect(highlighted(popup)).toBe(last);
      await user.keyboard("{ArrowDown}");
      expect(highlighted(popup)).toBe(first);
      expect(search(popup)).toHaveAttribute("aria-activedescendant");
    },
  );

  it("a held Create row under matching labels is reached by ArrowDown", async () => {
    const { user, popup } = await edgeSetup("bu", LABEL_CREATE_NEEDS_WRITE);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    const row = within(popup).getByRole("option", {
      name: 'Create label "bu"',
    });
    expect(row).toHaveAttribute("data-highlighted");
    expect(search(popup)).toHaveAttribute("aria-activedescendant", row.id);
  });
});

describe("label picker, Create row", () => {
  it("shows partial matches above the Create row", async () => {
    const { user } = setup({ labels: [lbl("bug"), lbl("bugfix"), lbl("x")] });
    const popup = await openPicker(user);
    await user.type(search(popup), "bu");
    expect(optionNames(popup)).toEqual(["bug", "bugfix", 'Create label "bu"']);
    expect(within(popup).queryByText("No matching labels")).toBeNull();
  });

  it("puts the Create row under the no-match line when nothing matches", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "zzz");
    expect(optionNames(popup)).toEqual(['Create label "zzz"']);
    expect(within(popup).getByText("No matching labels")).toBeTruthy();
  });

  it("hides the Create row on an exact match, ignoring case on GitHub", async () => {
    const { user } = setup({ labels: [lbl("Bug")] });
    const popup = await openPicker(user);
    await user.type(search(popup), "Bug");
    expect(optionNames(popup)).toEqual(["Bug"]);
    await user.clear(search(popup));
    await user.type(search(popup), "bug");
    expect(optionNames(popup)).toEqual(["Bug"]);
  });

  it("GitLab offers Create for a case twin", async () => {
    const { user, onToggle } = setup({
      labels: [lbl("bug"), lbl("Bug")],
      provider: "gitlab",
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "BUG");
    expect(
      optionNames(popup),
      "with `bug` and `Bug` loaded on GitLab, typing `BUG` offers the Create row",
    ).toEqual(["bug", "Bug", 'Create label "BUG"']);
    await user.click(within(popup).getByRole("option", { name: "Bug" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("Bug", true, row("Bug"));
  });

  it("GitLab offers Create for a lower-case twin of one loaded label", async () => {
    const { user } = setup({ labels: [lbl("Bug")], provider: "gitlab" });
    const popup = await openPicker(user);
    await user.type(search(popup), "bug");
    expect(
      optionNames(popup),
      "with `Bug` loaded on GitLab, typing `bug` offers the Create row",
    ).toContain('Create label "bug"');
  });

  it("a settled null provider uses the GitHub rule", async () => {
    const { user } = setup({ labels: [lbl("Bug")], provider: null });
    const popup = await openPicker(user);
    await user.type(search(popup), "bug");
    expect(
      optionNames(popup),
      "with `Bug` loaded, typing `bug` offers no Create row",
    ).toEqual(["Bug"]);
  });

  it("no forge status falls back to exact match", async () => {
    const { user } = setup({ labels: [lbl("Bug")], provider: "none" });
    const popup = await openPicker(user);
    await user.type(search(popup), "bug");
    expect(optionNames(popup)).toContain('Create label "bug"');
  });

  it("a trailing space still shows the Create row, for the trimmed name", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "needs ");
    expect(optionNames(popup)).toEqual(['Create label "needs"']);
  });

  it("loading shows no no-match line", async () => {
    const { user } = setup({ labels: "pending" });
    const popup = await openPicker(user);
    await user.type(search(popup), "x");
    // The live regions insert their first text late; wait for this one so the
    // absence below is read after both have settled.
    expect(await within(popup).findByText("Loading labels…")).toBeTruthy();
    expect(
      within(popup).queryByText("No matching labels"),
      "the text No matching labels is absent",
    ).toBeNull();
    expect(optionNames(popup)).toEqual([]);
    expectNoBlankStrip(popup);
  });

  it("a failed read shows no no-match line and no Create row", async () => {
    const { user } = setup({ labels: "fail" });
    const popup = await openPicker(user);
    await within(popup).findByText("Couldn't load labels.");
    await user.type(search(popup), "x");
    expect(within(popup).queryByText("No matching labels")).toBeNull();
    expect(optionNames(popup)).toEqual([]);
    expectNoBlankStrip(popup);
  });

  it("offline shows no no-match line and no Create row", async () => {
    onlineManager.setOnline(false);
    const { user } = setup({ labels: "pending" });
    const popup = await openPicker(user);
    await user.type(search(popup), "x");
    // A live region's mount-time text carries an invisible marker for a short
    // while, so an exact-text absence reads only after its sibling line shows.
    expect(
      await within(popup).findByText(offlinePendingMessage("labels")),
    ).toBeTruthy();
    expect(within(popup).queryByText("No matching labels")).toBeNull();
    expect(within(popup).queryByText("Loading labels…")).toBeNull();
    expect(optionNames(popup)).toEqual([]);
    expectNoBlankStrip(popup);
  });

  it("an empty repository shows the hint alone, then offers Create", async () => {
    const { user } = setup({ labels: [] });
    const popup = await openPicker(user);
    expect(
      await within(popup).findByText(
        "This repository has no labels. Type a name to create one.",
      ),
    ).toBeTruthy();
    expect(within(popup).queryByText("No matching labels")).toBeNull();
    expectNoBlankStrip(popup);
    await user.type(search(popup), "first");
    expect(optionNames(popup)).toEqual(['Create label "first"']);
    expect(within(popup).getByText("No matching labels")).toBeTruthy();
  });

  it("an empty repository read before going offline gives no hint to create", async () => {
    onlineManager.setOnline(false);
    const { user } = setup({ labels: [] });
    const popup = await openPicker(user);
    expect(
      await within(popup).findByText("This repository has no labels."),
    ).toBeTruthy();
    expect(within(popup).queryByText(/create one/)).toBeNull();
  });

  it("an empty repository with Create held says only that it has no labels", async () => {
    const { user } = setup({
      labels: [],
      createDisabledReason: LABEL_CREATE_NEEDS_WRITE,
    });
    const popup = await openPicker(user);
    expect(
      await within(popup).findByText("This repository has no labels."),
    ).toBeTruthy();
    expect(within(popup).queryByText(/create one/)).toBeNull();
  });

  it("a failed refresh over an empty list says it couldn't load, not that there are none", async () => {
    const { user, client } = setup({ labels: [] });
    vi.mocked(forgeRepoLabels).mockRejectedValue({ kind: "gh", message: "x" });
    await client
      .refetchQueries({ queryKey: LABELS_KEY })
      .catch(() => undefined);
    const popup = await openPicker(user);
    expect(
      await within(popup).findByText("Couldn't load labels."),
    ).toBeTruthy();
    expect(within(popup).queryByText(/no labels/)).toBeNull();
  });

  it("a failed refetch over loaded labels keeps the rows and the Create row", async () => {
    const { user, client } = setup();
    vi.mocked(forgeRepoLabels).mockRejectedValue({ kind: "gh", message: "x" });
    await client
      .refetchQueries({ queryKey: LABELS_KEY })
      .catch(() => undefined);
    const popup = await openPicker(user);
    await user.type(search(popup), "bu");
    expect(optionNames(popup)).toEqual(["bug", 'Create label "bu"']);
  });

  it("picking the Create row leaves the selection alone", async () => {
    const { user, onToggle } = setup({ initial: ["docs"] });
    const popup = await openPicker(user);
    await user.type(search(popup), "needs");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onToggle, "`onToggle` was not called").not.toHaveBeenCalled();
    expect(selectedText()).toBe("docs");
    expect(await within(popup).findByLabelText("Name")).toHaveValue("needs");
  });

  it("picking the Create row by pointer opens the form, and Cancel keeps the query", async () => {
    const { user, onToggle } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    expect(onToggle).not.toHaveBeenCalled();
    expect(name).toHaveValue("needs");
    await user.click(within(popup).getByRole("button", { name: "Cancel" }));
    expect(within(popup).queryByLabelText("Name")).toBeNull();
    expect(search(popup)).toHaveValue("needs");
    await waitFor(() => expect(search(popup)).toHaveFocus());
    expect(optionNames(popup)).toContain('Create label "needs"');
  });
});

describe("label picker, held Create row", () => {
  it("shows the reason in the row and is reachable by arrow keys", async () => {
    const { user } = setup({ createDisabledReason: LABEL_CREATE_NEEDS_WRITE });
    const popup = await openPicker(user);
    await user.type(search(popup), "needs");
    const row = within(popup).getByRole("option", {
      name: 'Create label "needs"',
    });
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveAccessibleDescription(LABEL_CREATE_NEEDS_WRITE);
    expect(within(row).getByText(LABEL_CREATE_NEEDS_WRITE)).toBeTruthy();
    await user.keyboard("{ArrowDown}");
    expect(search(popup)).toHaveAttribute("aria-activedescendant", row.id);
    expect(within(popup).queryByText("No matching labels")).not.toBeNull();
  });

  it("Enter and a click on the held row open no form and leave the selection", async () => {
    const { user, onToggle } = setup({
      createDisabledReason: LABEL_CREATE_NEEDS_WRITE,
      initial: ["docs"],
    });
    const popup = await openPicker(user);
    await user.type(search(popup), "needs");
    // Records every form mount, also one a later commit takes away again: the
    // picker sends a form shown under a reason back to the list on its own.
    const mounts = recordFormMounts();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(mounts.take(), "Enter on the held row mounts no form").toBe(0);
    await user.click(
      within(popup).getByRole("option", { name: 'Create label "needs"' }),
    );
    expect(mounts.take(), "a click on the held row mounts no form").toBe(0);
    mounts.stop();
    expect(onToggle).not.toHaveBeenCalled();
    expect(selectedText()).toBe("docs");
    expect(search(popup)).toHaveValue("needs");
  });

  it("the reason turning on while the form shows returns to the list", async () => {
    const { user, setReason } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    setReason(LABEL_CREATE_NEEDS_WRITE);
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
    expect(search(popup)).toHaveValue("needs");
    await waitFor(() => expect(search(popup)).toHaveFocus());
  });

  it("a create sent before the reason turned on still lands, then the list shows", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, setReason } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    setReason(LABEL_CREATE_NEEDS_WRITE);
    expect(
      within(popup).queryByLabelText("Name"),
      "the form stays while its create runs",
    ).not.toBeNull();
    run.resolve(lbl("needs"));
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
    expect(onToggle).toHaveBeenCalledWith("needs", true, row("needs"));
    expect(selectedText()).toBe("needs");
    expect(search(popup)).toHaveValue("needs");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a create failing after the reason turned on returns to the list and reports it in a toast", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, setReason } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    setReason(LABEL_CREATE_NEEDS_WRITE);
    run.reject({ kind: "gh", message: DUPLICATE });
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
    expect(search(popup)).toHaveValue("needs");
  });

  it("a create failing before the reason arrives reports the failure once, in a toast", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, setReason } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    run.reject({ kind: "gh", message: DUPLICATE });
    expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
    expect(
      toast.error,
      "the form shows the failure itself",
    ).not.toHaveBeenCalled();
    setReason(LABEL_CREATE_NEEDS_WRITE);
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
    expect(
      toast.error,
      "the failure the removed form showed goes to one toast",
    ).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("a failure the fields were edited away from is dropped when the reason arrives", async () => {
    vi.mocked(forgeCreateLabel).mockRejectedValue({
      kind: "gh",
      message: DUPLICATE,
    });
    const { user, setReason } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
    await user.type(name, "-two");
    expect(within(popup).queryByText(DUPLICATE)).toBeNull();
    setReason(LABEL_CREATE_NEEDS_WRITE);
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
    expect(
      toast.error,
      "no toast for a failure no longer shown",
    ).not.toHaveBeenCalled();
  });

  it("a reason arriving during the exit animation leaves focus on the trigger", async () => {
    const { user, setReason } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    const trigger = screen.getByRole("combobox", { name: "Edit labels" });
    const exit = holdExitAnimations();
    await user.click(trigger);
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "false"),
    );
    expect(document.body.contains(popup), "the closing popup is mounted").toBe(
      true,
    );
    setReason(LABEL_CREATE_NEEDS_WRITE);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(
      document.activeElement,
      "focus stays on the trigger while the popup closes",
    ).toBe(trigger);
    await exit.finish();
    await waitFor(() => expect(document.body.contains(popup)).toBe(false));
    expect(document.activeElement, "focus stays on the trigger").toBe(trigger);
  });
});

describe("label picker, create form", () => {
  it("couples the swatches and the hex, and previews the chip", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    const hex = within(popup).getByLabelText("Hex");
    expect(hex).toHaveValue("#6e7781");
    const radio = (n: string) => within(popup).getByRole("radio", { name: n });
    expect(radio("Gray")).toHaveAttribute("aria-checked", "true");
    await user.click(radio("Blue"));
    expect(hex).toHaveValue("#1d76db");
    expect(radio("Blue")).toHaveAttribute("aria-checked", "true");
    await user.clear(hex);
    await user.type(hex, "FBCA04");
    expect(radio("Yellow")).toHaveAttribute("aria-checked", "true");
    await user.clear(hex);
    await user.type(hex, "#123456");
    for (const r of within(popup).getAllByRole("radio"))
      expect(r).toHaveAttribute("aria-checked", "false");
    expect(within(popup).getByText("needs", { selector: "span" })).toBeTruthy();
    await user.clear(name);
    expect(within(popup).getByText("label", { selector: "span" })).toBeTruthy();
    expect(forgeCreateLabel).not.toHaveBeenCalled();
  });

  it("an invalid hex marks the field and holds the submit", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    const hex = within(popup).getByLabelText("Hex");
    await user.clear(hex);
    await user.type(hex, "12345");
    expect(hex).toHaveAttribute("aria-invalid", "true");
    expect(
      within(popup).getByText("Use six hex digits, like #1d76db."),
    ).toBeTruthy();
    expect(
      within(popup).getByRole("button", { name: "Create label" }),
    ).toHaveAttribute("aria-disabled", "true");
    await user.click(name);
    await user.keyboard("{Enter}");
    expect(forgeCreateLabel).not.toHaveBeenCalled();
  });

  it("sends the trimmed name, six lowercase digits and a null empty description", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs", "1d76db"));
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup, "  needs ");
    expect(name).toHaveValue("needs");
    const hex = within(popup).getByLabelText("Hex");
    await user.clear(hex);
    await user.type(hex, "#1D76DB");
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    expect(forgeCreateLabel).toHaveBeenCalledWith(
      REPO,
      "needs",
      "1d76db",
      null,
      LENS,
    );
  });

  it("caps a GitHub description at 100 and counts it", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    const desc = within(popup).getByLabelText("Description (optional)");
    expect(desc).toHaveAttribute("maxLength", "100");
    expect(within(popup).getByText("0/100")).toBeTruthy();
    expect(desc).toHaveAccessibleDescription("0/100");
    await user.click(desc);
    await user.paste("x".repeat(101));
    expect(desc).toHaveValue("x".repeat(100));
    expect(within(popup).getByText("100/100")).toBeTruthy();
    expect(desc).toHaveAccessibleDescription("100/100");
  });

  it("a settled null provider caps the description too", async () => {
    const { user } = setup({ provider: null });
    const popup = await openPicker(user);
    await openForm(user, popup);
    expect(
      within(popup).getByLabelText("Description (optional)"),
    ).toHaveAttribute("maxLength", "100");
    expect(within(popup).getByText("0/100")).toBeTruthy();
  });

  it("GitLab has no description limit or count", async () => {
    const { user } = setup({ provider: "gitlab" });
    const popup = await openPicker(user);
    await openForm(user, popup);
    const desc = within(popup).getByLabelText("Description (optional)");
    expect(desc).not.toHaveAttribute("maxLength");
    expect(within(popup).queryByText("0/100")).toBeNull();
    expect(desc).not.toHaveAttribute("aria-describedby");
    await user.click(desc);
    await user.paste("y".repeat(120));
    expect(desc).toHaveValue("y".repeat(120));
    expect(desc).not.toHaveAttribute("aria-invalid");
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(forgeCreateLabel).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeCreateLabel).mock.calls[0][3]).toBe("y".repeat(120));
  });

  it.each([
    // Enter's implicit submit is a click on the held button, which swallows
    // it; the chord bypasses the button, so only submit()'s re-check stops it.
    ["Enter, whose implicit submit the held button swallows", "{Enter}"],
    [
      "the submit chord, which only the submit re-check stops",
      "{Control>}{Enter}{/Control}",
    ],
  ])(
    "holds a description over GitHub's limit when the rule settles after typing; a click and %s send nothing",
    async (_name, keys) => {
      const { user, client } = setup({ provider: "none" });
      const popup = await openPicker(user);
      await openForm(user, popup);
      const desc = within(popup).getByLabelText("Description (optional)");
      await user.click(desc);
      await user.paste("z".repeat(150));
      act(() => {
        client.setQueryData(["repo", REPO, "forge-status"], {
          provider: "github",
        } as ForgeStatus);
      });
      expect(await within(popup).findByText("150/100")).toBeTruthy();
      const submit = within(popup).getByRole("button", {
        name: "Create label",
      });
      expect(submit).toHaveAttribute("aria-disabled", "true");
      expect(submit).toHaveAccessibleDescription(
        "A GitHub label description can be at most 100 characters.",
      );
      expect(desc).toHaveAttribute("aria-invalid", "true");
      const settle = () =>
        act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      await user.click(submit);
      await settle();
      expect(forgeCreateLabel, "a click sends nothing").not.toHaveBeenCalled();
      await user.click(desc);
      await user.keyboard(keys);
      await settle();
      expect(forgeCreateLabel, "the key sends nothing").not.toHaveBeenCalled();
    },
  );

  it("success lands the label checked, back in the list", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs", "6e7781"));
    const { user, onToggle } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    expect(within(popup).queryByLabelText("Name")).toBeNull();
    expect(search(popup)).toHaveValue("needs");
    expect(onToggle).toHaveBeenCalledWith("needs", true, row("needs"));
    expect(selectedText()).toBe("needs");
    expect(optionNames(popup)).toEqual(["needs"]);
    expect(
      within(popup).getByRole("option", { name: "needs" }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("a create that lands after an in-app remote change neither checks nor lists the label", async () => {
    const create = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(create.promise);
    const { user, client, onToggle } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(forgeCreateLabel).toHaveBeenCalledTimes(1));
    act(() => beginRemoteWrite(client, REPO)());
    await act(async () => {
      create.resolve(lbl("needs"));
    });
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        `Created label "needs". It wasn't checked because a change to this repository's remotes ran while it was being created.`,
      ),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    expect(onToggle, "nothing is checked").not.toHaveBeenCalled();
    expect(selectedText()).toBe("");
    expect(rowNames(popup), "no row lists it").not.toContain("needs");
  });

  it.each([
    ["started and settled", true],
    ["still running", false],
  ])(
    "a remote write %s after the form opened refuses the create unsent and returns to the list",
    async (_shape, settles) => {
      vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
      const { user, client, onToggle } = setup();
      const popup = await openPicker(user);
      await openForm(user, popup);
      let settleWrite: () => void = () => undefined;
      act(() => {
        settleWrite = beginRemoteWrite(client, REPO);
        if (settles) settleWrite();
      });
      await user.click(
        within(popup).getByRole("button", { name: "Create label" }),
      );
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(LABEL_CREATE_REMOTE_CHANGED),
      );
      await waitFor(() => expect(search(popup)).toHaveFocus());
      expect(
        forgeCreateLabel,
        "the forge is never asked",
      ).not.toHaveBeenCalled();
      expect(within(popup).queryByLabelText("Name")).toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
      expect(onToggle, "nothing is checked").not.toHaveBeenCalled();
      act(() => settleWrite());
    },
  );

  it("a remote write that settled before the form opened leaves the create to go out and land", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs", "6e7781"));
    const { user, client, onToggle } = setup();
    const popup = await openPicker(user);
    act(() => beginRemoteWrite(client, REPO)());
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    expect(forgeCreateLabel).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith("needs", true, row("needs"));
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("a form opened while a remote write runs refuses the create after the write settles", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const { user, client, onToggle } = setup();
    const popup = await openPicker(user);
    let settleWrite: () => void = () => undefined;
    act(() => {
      settleWrite = beginRemoteWrite(client, REPO);
    });
    await openForm(user, popup);
    act(() => settleWrite());
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(LABEL_CREATE_REMOTE_CHANGED),
    );
    expect(forgeCreateLabel).not.toHaveBeenCalled();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("an Enter held on the Create row never submits the new form; a fresh Enter does", async () => {
    // Never settles, so a create a repeat sent would keep the form showing.
    vi.mocked(forgeCreateLabel).mockReturnValue(new Promise(() => undefined));
    const { user } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "needs");
    // The first keydown picks the Create row; the repeats land on Name.
    await user.keyboard("{Enter>3}");
    expect(within(popup).getByLabelText("Name")).toHaveFocus();
    // The mutation calls the api a few microtasks after the submit.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      forgeCreateLabel,
      "an auto-repeated Enter sends no create",
    ).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(forgeCreateLabel).toHaveBeenCalledTimes(1));
  });

  it("after a success, Down and Enter toggle a shown row and never reopen the form", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs", "6e7781"));
    const { user, onToggle } = setup({
      labels: [lbl("needs-review"), lbl("bug")],
    });
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    onToggle.mockClear();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(within(popup).queryByLabelText("Name")).toBeNull();
    expect(onToggle).toHaveBeenCalledTimes(1);
    const [toggled] = onToggle.mock.calls[0];
    expect(optionNames(popup)).toContain(toggled);
  });

  it.each(["gh", "glab"])(
    "a duplicate refused under %s shows the forge's sentence and keeps the form",
    async (kind) => {
      vi.mocked(forgeCreateLabel).mockRejectedValue({
        kind,
        message: DUPLICATE,
      });
      const { user, onToggle } = setup();
      const popup = await openPicker(user);
      const name = await openForm(user, popup);
      const desc = within(popup).getByLabelText("Description (optional)");
      await user.type(desc, "why");
      const reads = vi.mocked(forgeRepoLabels).mock.calls.length;
      await user.click(
        within(popup).getByRole("button", { name: "Create label" }),
      );
      expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
      expect(name).toHaveValue("needs");
      expect(desc).toHaveValue("why");
      expect(onToggle).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(vi.mocked(forgeRepoLabels).mock.calls.length).toBeGreaterThan(
          reads,
        ),
      );
    },
  );

  it("Escape in the form returns to the list", async () => {
    const { user, onOpenChange } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Labels" }),
      "the popup is still open",
    ).not.toBeNull();
    expect(within(popup).queryByLabelText("Name")).toBeNull();
    expect(search(popup)).toHaveValue("needs");
    await waitFor(() => expect(search(popup)).toHaveFocus());
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("Escape and Cancel are refused while a create runs", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    const submit = within(popup).getByRole("button", { name: "Create label" });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Escape}");
    expect(within(popup).queryByLabelText("Name")).not.toBeNull();
    await user.click(within(popup).getByRole("button", { name: "Cancel" }));
    expect(within(popup).queryByLabelText("Name")).not.toBeNull();
    run.resolve(lbl("needs"));
    await waitFor(() =>
      expect(within(popup).queryByLabelText("Name")).toBeNull(),
    );
  });

  it("a create left running by a close holds only the submit of a later form", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await user.click(document.body);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    const again = await openPicker(user);
    await openForm(user, again, "other");
    expect(
      within(again).getByRole("button", { name: "Create label" }),
      "a duplicate create still can't start",
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      within(again).getByRole("button", { name: "Cancel" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    expect(
      within(again).getByText("Esc returns to the list."),
      "Escape works here, so the footer says so",
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(within(again).queryByLabelText("Name")).toBeNull(),
    );
    expect(search(again)).toHaveValue("other");
    await user.click(createRowIn(again, "other"));
    await within(again).findByLabelText("Name");
    await user.click(within(again).getByRole("button", { name: "Cancel" }));
    expect(within(again).queryByLabelText("Name")).toBeNull();
    run.resolve(lbl("needs"));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("a comma in the name shows why and holds the submit", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    await user.type(name, ",x");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription(LABEL_NAME_INVALID);
    const submit = within(popup).getByRole("button", { name: "Create label" });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).toHaveAccessibleDescription(LABEL_NAME_INVALID);
    await user.click(name);
    await user.keyboard("{Enter}");
    // The submit chord calls the form's submit directly, past the held button.
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(forgeCreateLabel).not.toHaveBeenCalled();
  });

  it("a failed create's line describes the submit", async () => {
    vi.mocked(forgeCreateLabel).mockRejectedValue({
      kind: "gh",
      message: DUPLICATE,
    });
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    const submit = within(popup).getByRole("button", { name: "Create label" });
    expect(submit).not.toHaveAccessibleDescription(DUPLICATE);
    await user.click(submit);
    expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
    expect(submit).toHaveAccessibleDescription(DUPLICATE);
  });

  it.each(["Name", "Hex", "Description (optional)"])(
    "editing the %s field takes a failure away",
    async (field) => {
      vi.mocked(forgeCreateLabel).mockRejectedValue({
        kind: "gh",
        message: DUPLICATE,
      });
      const { user } = setup();
      const popup = await openPicker(user);
      await openForm(user, popup);
      const submit = within(popup).getByRole("button", {
        name: "Create label",
      });
      await user.click(submit);
      expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
      await user.type(within(popup).getByLabelText(field), "1");
      expect(within(popup).queryByText(DUPLICATE)).toBeNull();
      expect(submit).not.toHaveAccessibleDescription(
        expect.stringContaining(DUPLICATE),
      );
    },
  );

  it("a failure settling after the name changed is not shown against the new name", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await user.type(name, "-two");
    await act(async () => run.reject({ kind: "gh", message: DUPLICATE }));
    await waitFor(() =>
      expect(
        within(popup).getByRole("button", { name: "Create label" }),
      ).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(within(popup).queryByText(DUPLICATE)).toBeNull();
  });

  it("while the form's own create runs, the footer gives no Escape hint", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    expect(within(popup).getByText("Esc returns to the list.")).toBeTruthy();
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    expect(within(popup).queryByText("Esc returns to the list.")).toBeNull();
    run.reject({ kind: "gh", message: DUPLICATE });
    expect(await within(popup).findByText(DUPLICATE)).toBeTruthy();
    expect(within(popup).getByText("Esc returns to the list.")).toBeTruthy();
  });

  it("offline holds the submit with its reason", async () => {
    onlineManager.setOnline(false);
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    const submit = within(popup).getByRole("button", { name: "Create label" });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).toHaveAccessibleDescription(
      expect.stringContaining("You're offline"),
    );
    // The held button cancels implicit submission, so the chord is the path
    // that reaches the fire-time re-check.
    await user.click(name);
    await user.keyboard("{Control>}{Enter}{/Control}");
    expect(forgeCreateLabel).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });
});

describe("label picker, closing", () => {
  it("a close from the form reopens on the list with an empty search", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(document.body);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    const again = await openPicker(user);
    expect(within(again).queryByLabelText("Name")).toBeNull();
    expect(search(again)).toHaveValue("");
    expect(optionNames(again)).toEqual(["bug", "docs", "enhancement"]);
  });

  it("a key typed during the exit animation reopens with the query plus that key", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await user.type(search(popup), "en");
    const trigger = screen.getByRole("combobox", { name: "Edit labels" });
    const exit = holdExitAnimations();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "false"),
    );
    expect(search(popup), "the fading search keeps focus").toHaveFocus();
    await user.keyboard("h");
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "true"),
    );
    expect(search(popup), "the typed key is kept").toHaveValue("enh");
    expect(optionNames(popup)).toEqual(["enhancement", 'Create label "enh"']);
    await exit.finish();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(search(popup)).toHaveValue("enh");
  });
});

describe("label picker, focus", () => {
  it("Tab stays in the popup", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    await user.keyboard("{Tab}");
    expect(
      popup.contains(document.activeElement),
      "focus is still inside the popup after Tab from the search input",
    ).toBe(true);
    expect(search(popup)).toHaveFocus();
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(search(popup)).toHaveFocus();
  });

  it("Tab cycles the form's stops and wraps", async () => {
    const { user } = setup();
    const popup = await openPicker(user);
    const name = await openForm(user, popup);
    const order = [
      within(popup).getByRole("radio", { name: "Gray" }),
      within(popup).getByLabelText("Hex"),
      within(popup).getByLabelText("Description (optional)"),
      within(popup).getByRole("button", { name: "Cancel" }),
      within(popup).getByRole("button", { name: "Create label" }),
      name,
    ];
    for (const el of order) {
      await user.keyboard("{Tab}");
      expect(el).toHaveFocus();
    }
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(order[4]).toHaveFocus();
  });
});

describe("label picker, created labels in the query layer", () => {
  it("a second picker lists the created label", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const { user, client } = setup();
    render(
      <QueryClientProvider client={client}>
        <Harness name="Second picker" />
      </QueryClientProvider>,
    );
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    const second = await openPicker(user, "Second picker");
    expect(
      optionNames(second),
      "the second picker lists the created label",
    ).toContain("needs");
  });

  it("a refetch without the created label still lists it, until the TTL ends", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const { user, client } = setup({ labels: [lbl("bug")] });
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await waitFor(() => expect(search(popup)).toHaveFocus());
    await client.invalidateQueries({ queryKey: LABELS_KEY, exact: true });
    // A query change re-takes the held rows from the refetched answer.
    await user.keyboard("{Backspace}");
    expect(
      optionNames(popup),
      "rows re-taken after the refetch list the label",
    ).toContain("needs");
    expect(
      client.getQueryData<RepoLabel[]>(LABELS_KEY)?.map((l) => l.name),
      "a read answering without the label still lists it",
    ).toEqual(["bug", "needs"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + CREATED_LABEL_TTL_MS + 1);
    await client.invalidateQueries({ queryKey: LABELS_KEY, exact: true });
    expect(
      client.getQueryData<RepoLabel[]>(LABELS_KEY)?.map((l) => l.name),
    ).toEqual(["bug"]);
  });
});

describe("label picker, create hook", () => {
  const wrapperFor =
    (client: QueryClient) =>
    ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );

  it("a create with no cached list invalidates it, writes none, and the next read lists the label", async () => {
    vi.mocked(forgeCreateLabel).mockResolvedValue(lbl("needs"));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useCreateLabel(REPO, LENS), {
      wrapper: wrapperFor(client),
    });
    await act(() =>
      result.current.mutateAsync({
        name: "needs",
        color: "6e7781",
        description: null,
        epoch: remoteEpochOf(client, REPO),
      }),
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: LABELS_KEY,
      exact: true,
    });
    expect(
      client.getQueryData(LABELS_KEY),
      "no list is written into the empty entry",
    ).toBeUndefined();
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
    const read = await client.fetchQuery(repoLabelsOptions(REPO, LENS));
    expect(read.map((l) => l.name)).toEqual(["bug", "needs"]);
  });

  it("a label recorded under origin never lists under upstream", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    markLabelCreated(client, LABELS_KEY, lbl("needs"));
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
    const upstream = await client.fetchQuery(
      repoLabelsOptions(REPO, "upstream"),
    );
    expect(upstream.map((l) => l.name)).toEqual(["bug"]);
    const origin = await client.fetchQuery(repoLabelsOptions(REPO, LENS));
    expect(origin.map((l) => l.name)).toEqual(["bug", "needs"]);
  });

  it("an answer holding a recorded label's id under another name drops it; one lacking the id keeps it", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    markLabelCreated(client, LABELS_KEY, lbl("needs"));
    vi.mocked(forgeRepoLabels).mockResolvedValue([
      { ...lbl("triage"), id: "id-needs" },
    ]);
    const renamed = await client.fetchQuery({
      ...repoLabelsOptions(REPO, LENS),
      staleTime: 0,
    });
    expect(renamed.map((l) => l.name)).toEqual(["triage"]);
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug")]);
    const lagging = await client.fetchQuery({
      ...repoLabelsOptions(REPO, LENS),
      staleTime: 0,
    });
    expect(lagging.map((l) => l.name)).toEqual(["bug", "needs"]);
  });

  it("an id-less record stays listed beside id-less labels under other names", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    markLabelCreated(client, LABELS_KEY, { ...lbl("needs"), id: "" });
    vi.mocked(forgeRepoLabels).mockResolvedValue([
      { ...lbl("triage"), id: "" },
    ]);
    const read = await client.fetchQuery(repoLabelsOptions(REPO, LENS));
    expect(read.map((l) => l.name)).toEqual(["triage", "needs"]);
  });
});

describe("label picker, edit hook", () => {
  function mountEdit() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const hook = renderHook(() => useEditPrLabels(REPO, LENS), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    const vars = () => ({
      kind: "issue" as const,
      number: 7,
      labelableId: "I_7",
      addIds: ["id-bug"],
      removeIds: [],
      addNames: ["bug"],
      removeNames: [],
      epoch: remoteEpochOf(client, REPO),
    });
    return { client, hook, vars };
  }

  const pausedIn = (client: QueryClient) =>
    client
      .getMutationCache()
      .getAll()
      .some((m) => m.state.isPaused);

  it("an edit whose epoch no longer holds is refused unsent and says why", async () => {
    const { client, hook, vars } = mountEdit();
    const sent = vars();
    act(() => beginRemoteWrite(client, REPO)());
    act(() => {
      // The hook toasts the failure; the rejection is the caller's to drop.
      void hook.result.current.mutateAsync(sent).catch(() => undefined);
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        LABELS_EDIT_REMOTE_CHANGED,
        expect.anything(),
      ),
    );
    expect(forgeEditLabels).not.toHaveBeenCalled();
  });

  it("an edit parked offline is refused on reconnect when the remote changed meanwhile", async () => {
    const { client, hook, vars } = mountEdit();
    act(() => onlineManager.setOnline(false));
    act(() => {
      void hook.result.current.mutateAsync(vars()).catch(() => undefined);
    });
    await waitFor(() => expect(pausedIn(client)).toBe(true));
    act(() => beginRemoteWrite(client, REPO)());
    act(() => onlineManager.setOnline(true));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        LABELS_EDIT_REMOTE_CHANGED,
        expect.anything(),
      ),
    );
    expect(forgeEditLabels).not.toHaveBeenCalled();
  });

  it("an edit parked offline with no remote change goes out on reconnect", async () => {
    vi.mocked(forgeEditLabels).mockResolvedValue(undefined);
    const { client, hook, vars } = mountEdit();
    act(() => onlineManager.setOnline(false));
    act(() => {
      void hook.result.current.mutateAsync(vars()).catch(() => undefined);
    });
    await waitFor(() => expect(pausedIn(client)).toBe(true));
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(forgeEditLabels).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("label picker, late settles", () => {
  it.each([
    ["repository", { repoPath: "C:/other" }],
    ["lens", { lens: "upstream" as const }],
  ])(
    "a create settling after a %s switch raises a toast and toggles nothing",
    async (_axis, next) => {
      const run = deferred<RepoLabel>();
      vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
      const { user, onToggle, setIdentity } = setup();
      const popup = await openPicker(user);
      await openForm(user, popup);
      await user.click(
        within(popup).getByRole("button", { name: "Create label" }),
      );
      setIdentity(next);
      run.resolve(lbl("needs"));
      await waitFor(() =>
        expect(
          onToggle.mock.calls.length +
            vi.mocked(toast.success).mock.calls.length,
        ).toBeGreaterThan(0),
      );
      expect(
        onToggle,
        "the old body's create lands no toggle",
      ).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith('Created label "needs".');
    },
  );

  it("a create settling while an Activity hide is in force toggles nothing", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(LABELS_KEY, [lbl("bug"), lbl("docs")]);
    vi.mocked(forgeRepoLabels).mockResolvedValue([lbl("bug"), lbl("docs")]);
    client.setQueryData(["repo", REPO, "forge-status"], {
      provider: "github",
    } as ForgeStatus);
    const onToggle = vi.fn();
    const user = userEvent.setup();
    const tree = (mode: "visible" | "hidden") => (
      <QueryClientProvider client={client}>
        {createElement(Activity, {
          mode,
          children: <Harness onToggle={onToggle} />,
        })}
      </QueryClientProvider>
    );
    const { rerender } = render(tree("visible"));
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    rerender(tree("hidden"));
    run.resolve(lbl("needs"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Created label "needs".'),
    );
    expect(onToggle).not.toHaveBeenCalled();
    rerender(tree("visible"));
    const shown = await screen.findByRole("dialog", { name: "Labels" });
    expect(within(shown).queryByLabelText("Name")).toBeNull();
    expect(selectedText()).toBe("");
    expect(search(shown)).toHaveValue("needs");
    expect(
      optionNames(shown),
      "the held rows list the created label, and Create no longer offers it",
    ).toEqual(["needs"]);
  });

  it("a create settling after the popover closed lands nothing", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, onOpenChange } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    await user.click(document.body);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull(),
    );
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    run.resolve(lbl("needs"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Created label "needs".'),
    );
    expect(onToggle, "`onToggle` was not called").not.toHaveBeenCalled();
  });

  it("a create failing after the picker unmounted raises a toast and lands nothing", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, unmount } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    unmount();
    run.reject({ kind: "gh", message: DUPLICATE });
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("a create succeeding after the picker unmounted raises a toast", async () => {
    const run = deferred<RepoLabel>();
    vi.mocked(forgeCreateLabel).mockReturnValue(run.promise);
    const { user, onToggle, unmount } = setup();
    const popup = await openPicker(user);
    await openForm(user, popup);
    await user.click(
      within(popup).getByRole("button", { name: "Create label" }),
    );
    unmount();
    run.resolve(lbl("needs"));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Created label "needs".'),
    );
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("an Activity hide drops the form but keeps the popover and the toggles", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(LABELS_KEY, [lbl("bug"), lbl("docs")]);
    client.setQueryData(["repo", REPO, "forge-status"], {
      provider: "github",
    } as ForgeStatus);
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const tree = (mode: "visible" | "hidden") => (
      <QueryClientProvider client={client}>
        {createElement(Activity, {
          mode,
          children: <Harness onOpenChange={onOpenChange} />,
        })}
      </QueryClientProvider>
    );
    const { rerender } = render(tree("visible"));
    const popup = await openPicker(user);
    await user.click(within(popup).getByRole("option", { name: "bug" }));
    await openForm(user, popup);
    rerender(tree("hidden"));
    rerender(tree("visible"));
    const shown = await screen.findByRole("dialog", { name: "Labels" });
    expect(
      within(shown).queryByLabelText("Name"),
      "the form's Name field is absent after the tab is shown again",
    ).toBeNull();
    expect(search(shown)).toBeTruthy();
    expect(selectedText()).toBe("bug");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });
});
