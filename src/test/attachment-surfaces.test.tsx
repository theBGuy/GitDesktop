import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";
import { CommentComposer as Composer } from "@/features/conversations/CommentComposer";
import { useRepoDrop } from "@/features/welcome/useRepoDrop";
import {
  createdWarning,
  FOLLOWUP_HEADING,
  partialCommentNotice,
  partialEditNotice,
  updatedWarning,
  withFailedReferences,
} from "@/lib/attachments/comment-post";
import { uploadingReason } from "@/lib/attachments/references";
import {
  type DraftAttachmentsHandle,
  uploadActFor,
} from "@/lib/attachments/use-draft-attachments";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

type Reservation = () => (() => boolean) | null;

// The claim functions run on the real request-order factory (wired in by the
// useOpenRepoByPath mock), so racing drops resolve as the app's opens do.
const drop = vi.hoisted(() => ({
  handler: null as null | ((e: unknown) => Promise<void>),
  claim: vi.fn((): (() => boolean) => () => true),
  reserve: vi.fn((): Reservation => () => null),
  /** Each reservation a drop took, in order, as a spy. */
  reservations: [] as Mock<Reservation>[],
  /** An open claimed elsewhere in the app, not by the drop. */
  claimElsewhere: (): (() => boolean) => () => true,
  validate: vi.fn(async (path: string) => ({ path })),
  open: vi.fn(async (_info: { path: string }, _stillCurrent: () => boolean) => {
    return undefined;
  }),
  offer: vi.fn(async (_path: string, _stillCurrent: () => boolean) => false),
  toast: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onDragDropEvent: (fn: (e: unknown) => Promise<void>) => {
      drop.handler = fn;
      return Promise.resolve(() => undefined);
    },
  }),
}));
vi.mock("@/features/repository/useOpenRepoByPath", async () => {
  const { createOpenClaims } = await import(
    "@/features/repository/open-claims"
  );
  const claims = createOpenClaims(() => 0);
  drop.claim.mockImplementation(claims.claim);
  drop.claimElsewhere = claims.claim;
  drop.reserve.mockImplementation(() => {
    const reservation = vi.fn(claims.reserve());
    drop.reservations.push(reservation);
    return reservation;
  });
  return {
    claimRepoOpen: drop.claim,
    openOrOfferInit: drop.offer,
    reserveRepoOpen: drop.reserve,
    useOpenRecordedRepo: () => drop.open,
  };
});
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: drop.toastError,
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  validateRepo: drop.validate,
}));
vi.mock("sonner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sonner")>();
  return {
    ...actual,
    toast: Object.assign(drop.toast, { error: vi.fn(), success: vi.fn() }),
  };
});

// The collapse preference is a persisted setting: each case seeds it.
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
});

afterEach(cleanup);

function handle(over: Partial<DraftAttachmentsHandle> = {}) {
  const h: DraftAttachmentsHandle = {
    draftKey: "issue-comment|C:/repo#origin#7",
    owner: {},
    images: [],
    gateReason: null,
    holdReason: null,
    status: null,
    notice: null,
    posting: 0,
    stage: vi.fn(async () => null),
    startAttach: vi.fn(() => () => true),
    appendReference: vi.fn(),
    noteBlocked: vi.fn(),
    noteEdited: vi.fn(),
    heldNoteStale: false,
    retireHeldNote: vi.fn(),
    attaching: false,
    noteSubmitHeld: vi.fn(),
    withHold: (reason) => ({ ...h, holdReason: reason ?? h.holdReason }),
    ...over,
  };
  return h;
}

function wrap(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

function mount(
  props: Partial<Parameters<typeof Composer>[0]> & {
    attachments?: DraftAttachmentsHandle;
  },
) {
  return render(
    wrap(
      <Composer
        value=""
        onChange={() => undefined}
        onSubmit={() => undefined}
        submitLabel="Comment"
        ariaLabel="Leave a comment"
        placeholder="Leave a comment…"
        {...props}
      />,
    ),
  );
}

describe("CommentComposer attachments", () => {
  it("forwards attachments to the expanded editor, and adds nothing without them", () => {
    const { unmount } = mount({ attachments: handle() });
    expect(screen.getByRole("button", { name: "Attach image" })).toBeTruthy();
    unmount();
    mount({});
    expect(screen.queryByRole("button", { name: "Attach image" })).toBeNull();
    expect(document.querySelector("[aria-live]")).toBeNull();
  });

  it("offers no attach route while collapsed", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...DEFAULT_SETTINGS,
      commentComposerCollapsed: true,
    });
    mount({ attachments: handle() });
    // Expanded until the preference loads; collapsed, the hidden editor keeps
    // no Attach button and no file input in the DOM at all.
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Attach image", hidden: true }),
      ).toBeNull(),
    );
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(screen.getByRole("textbox", { hidden: true })).toBeInTheDocument();
  });

  it("renders the partial-failure strip for one and several images, and nothing without a notice", () => {
    const { rerender } = mount({ attachments: handle() });
    expect(screen.queryByText(/didn't upload/)).toBeNull();
    const one = partialCommentNotice(["image-2.png"]);
    expect(one).toBe(
      "Comment posted, but image-2.png didn't upload. It's still attached here, so you can post it in a follow-up comment.",
    );
    rerender(
      wrap(
        <Composer
          value=""
          onChange={() => undefined}
          onSubmit={() => undefined}
          submitLabel="Comment"
          ariaLabel="Leave a comment"
          placeholder="Leave a comment…"
          attachments={handle({ notice: { failed: ["image-2.png"] } })}
        />,
      ),
    );
    // Visible strip plus the always-mounted polite region carry the sentence.
    expect(screen.getAllByText(one)).toHaveLength(2);
    const live = screen
      .getAllByText(one)
      .find((el) => el.getAttribute("aria-live") === "polite");
    expect(live).toBeTruthy();
    expect(partialCommentNotice(["a.png", "b.png", "c.png"])).toBe(
      "Comment posted, but 3 images didn't upload. They're still attached here, so you can post them in a follow-up comment.",
    );
  });

  it("shows the read-only rider, adding the draft sentence only with a draft and Clear", () => {
    const reason = "This conversation is locked.";
    const { rerender } = mount({ readOnlyReason: reason });
    expect(screen.queryByText(/Your draft is kept/)).toBeNull();
    rerender(
      wrap(
        <Composer
          value="draft text"
          onChange={() => undefined}
          onSubmit={() => undefined}
          onClear={() => undefined}
          submitLabel="Comment"
          ariaLabel="Leave a comment"
          placeholder="Leave a comment…"
          readOnlyReason={reason}
        />,
      ),
    );
    expect(screen.getByText(/Your draft is kept; Clear discards it\./)).toBe(
      screen.getByText(/Your draft is kept/),
    );
    // The rider is plain text: never a second live region for the reason.
    const rider = screen.getByText(/Your draft is kept/).closest("p");
    expect(rider?.getAttribute("aria-live")).toBeNull();
    expect(rider?.getAttribute("role")).toBeNull();
  });

  it("lays the composer's hold over the handle", () => {
    mount({
      attachments: handle(),
      busy: true,
      reason: "Uploading 1 image and posting…",
      value: "x",
    });
    expect(
      screen.getByRole("button", { name: "Attach image" }),
    ).toHaveAccessibleDescription("Uploading 1 image and posting…");
  });
});

describe("post copy helpers", () => {
  it("builds the Create PR warning and the failed-references merge", () => {
    expect(createdWarning("pr", ["image-1.png"], null)).toBe(
      "Pull request created, but image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(createdWarning("pr", ["a.png", "b.png"], null)).toBe(
      "Pull request created, but 2 images didn't upload. Edit the description to add them again.",
    );
    expect(withFailedReferences("", "![image](image-2.png)")).toBe(
      "![image](image-2.png)",
    );
    expect(withFailedReferences("typed\n", "![image](image-2.png)")).toBe(
      "typed\n\n![image](image-2.png)",
    );
  });

  it("builds the created warnings for an issue, one image and several", () => {
    expect(createdWarning("issue", ["image-1.png"], null)).toBe(
      "Issue created, but image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(createdWarning("issue", ["a.png", "b.png", "c.png"], null)).toBe(
      "Issue created, but 3 images didn't upload. Edit the description to add them again.",
    );
  });

  it("leads with the follow-up sentence, alone or with the image sentence", () => {
    const PR_FOLLOWUP =
      "Pull request created, but its labels and assignees may not have been applied. Check them on the pull request.";
    const ISSUE_FOLLOWUP =
      "Issue created, but some of its details may not have been applied. Check its labels, assignees, milestone and type.";
    expect(createdWarning("pr", [], "HTTP 422")).toBe(PR_FOLLOWUP);
    expect(createdWarning("issue", [], "HTTP 422")).toBe(ISSUE_FOLLOWUP);
    expect(createdWarning("pr", ["image-1.png"], "HTTP 422")).toBe(
      `${PR_FOLLOWUP} Also, image-1.png didn't upload. Edit the description to add it again.`,
    );
    expect(createdWarning("pr", ["a.png", "b.png"], "HTTP 422")).toBe(
      `${PR_FOLLOWUP} Also, 2 images didn't upload. Edit the description to add them again.`,
    );
    expect(createdWarning("issue", ["image-1.png"], "HTTP 422")).toBe(
      `${ISSUE_FOLLOWUP} Also, image-1.png didn't upload. Edit the description to add it again.`,
    );
    expect(createdWarning("issue", ["a.png", "b.png"], "HTTP 422")).toBe(
      `${ISSUE_FOLLOWUP} Also, 2 images didn't upload. Edit the description to add them again.`,
    );
    expect(FOLLOWUP_HEADING).toEqual({
      pr: "Its labels and assignees may not have been applied",
      issue: "Some of its details may not have been applied",
    });
  });

  it("has no warning for a clean create", () => {
    expect(createdWarning("pr", [], null)).toBeNull();
    expect(createdWarning("issue", [], null)).toBeNull();
  });

  it("names the steps a numberless create skipped (T22)", () => {
    expect(createdWarning("issue", [], null, { skipped: ["sub-issue"] })).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't linked to its parent issue. Finish that from the issue.",
    );
    expect(createdWarning("issue", [], null, { skipped: ["project"] })).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't added to the project. Finish that from the issue.",
    );
    expect(createdWarning("issue", [], null, { skipped: ["projects"] })).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't added to the projects. Finish that from the issue.",
    );
    expect(
      createdWarning("issue", [], null, { skipped: ["project", "sub-issue"] }),
    ).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't added to the project and it wasn't linked to its parent issue. Finish that from the issue.",
    );
    expect(
      createdWarning("pr", [], null, { skipped: ["reviewer-notes"] }),
    ).toBe(
      "Opened pull request, but its number couldn't be read, so your notes for reviewers weren't posted. Finish that from the pull request.",
    );
    expect(
      createdWarning("pr", [], null, {
        skipped: ["reviewer-notes"],
        noun: "merge request",
      }),
    ).toBe(
      "Opened merge request, but its number couldn't be read, so your notes for reviewers weren't posted. Finish that from the merge request.",
    );
    expect(
      createdWarning("pr", [], "HTTP 422", { skipped: ["reviewer-notes"] }),
    ).toBe(
      "Opened pull request, but its number couldn't be read, so your notes for reviewers weren't posted. Finish that from the pull request. Its labels and assignees may not have been applied.",
    );
    expect(
      createdWarning("pr", ["image-1.png"], "HTTP 422", {
        skipped: ["reviewer-notes"],
      }),
    ).toBe(
      "Opened pull request, but its number couldn't be read, so your notes for reviewers weren't posted. Finish that from the pull request. Its labels and assignees may not have been applied. Also, image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(
      createdWarning("issue", ["image-1.png"], null, {
        skipped: ["sub-issue"],
      }),
    ).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't linked to its parent issue. Finish that from the issue. Also, image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(
      createdWarning("issue", [], "HTTP 422", { skipped: ["sub-issue"] }),
    ).toBe(
      "Opened issue, but its number couldn't be read, so it wasn't linked to its parent issue. Finish that from the issue. Some of its details may not have been applied.",
    );
    // No skipped step: exactly the three-argument result, its item named by
    // the noun when one is given.
    const plain = createdWarning("pr", ["image-1.png"], "HTTP 422");
    expect(
      createdWarning("pr", ["image-1.png"], "HTTP 422", { skipped: [] }),
    ).toBe(plain);
    expect(
      createdWarning("pr", ["image-1.png"], "HTTP 422", {
        noun: "merge request",
      }),
    ).toBe(
      "Merge request created, but its labels and assignees may not have been applied. Check them on the merge request. Also, image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(createdWarning("issue", [], null, { skipped: [] })).toBeNull();
  });

  it("builds the edit copy: the in-dialog line and the fallback toast", () => {
    expect(partialEditNotice(["image-1.png"])).toBe(
      "Saved, but image-1.png didn't upload. It's still attached here. Save again to add it.",
    );
    expect(partialEditNotice(["a.png", "b.png"])).toBe(
      "Saved, but 2 images didn't upload. They're still attached here. Save again to add them.",
    );
    expect(updatedWarning("issue", ["image-1.png"])).toBe(
      "Issue updated, but image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(updatedWarning("issue", ["a.png", "b.png"])).toBe(
      "Issue updated, but 2 images didn't upload. Edit the description to add them again.",
    );
    expect(updatedWarning("pr", ["image-1.png"])).toBe(
      "Pull request updated, but image-1.png didn't upload. Edit the description to add it again.",
    );
    expect(updatedWarning("pr", ["a.png", "b.png"])).toBe(
      "Pull request updated, but 2 images didn't upload. Edit the description to add them again.",
    );
  });

  it("names the act of each surface's in-flight post", () => {
    expect(uploadActFor("issue-comment|r#origin#1")).toBe("posting");
    expect(uploadActFor("pr-comment|r#origin#1")).toBe("posting");
    expect(uploadActFor("pr-create|r1")).toBe("creating");
    expect(uploadActFor("issue-create|r1")).toBe("creating");
    expect(uploadActFor("issue-edit|r#origin#7")).toBe("saving");
    expect(uploadActFor("pr-edit|r#origin#7")).toBe("saving");
    expect(uploadingReason(1, uploadActFor("pr-edit|r#origin#7"))).toBe(
      "Uploading 1 image and saving…",
    );
    expect(uploadingReason(4, uploadActFor("issue-edit|r#origin#7"))).toBe(
      "Uploading 4 images and saving…",
    );
  });
});

describe("useRepoDrop image hint", () => {
  function Host() {
    useRepoDrop();
    return null;
  }
  const NOT_A_REPO = {
    kind: "notARepo",
    message: "Not a Git repository",
  };
  beforeEach(() => {
    drop.claim.mockClear();
    drop.reserve.mockClear();
    drop.reservations.length = 0;
    drop.validate.mockReset();
    drop.validate.mockImplementation(async (path: string) => ({ path }));
    drop.open.mockClear();
    drop.offer.mockClear();
    drop.toast.mockClear();
    drop.toastError.mockClear();
  });

  async function dropPath(path: string) {
    render(wrap(<Host />));
    await drop.handler?.({
      payload: { type: "drop", paths: [path], position: { x: 1, y: 1 } },
    });
  }

  it.each(["C:/shots/photo.png", "C:/shots/PHOTO.PNG", "/x/a.webp"])(
    "hints for the image file %s, never claiming or naming the error",
    async (path) => {
      drop.validate.mockRejectedValueOnce(NOT_A_REPO);
      await dropPath(path);
      expect(drop.toast).toHaveBeenCalledWith(
        "To add an image to a comment, paste it or use Attach image.",
      );
      expect(drop.toastError).not.toHaveBeenCalled();
      expect(drop.claim).not.toHaveBeenCalled();
      expect(drop.reservations).toHaveLength(1);
      expect(drop.reservations[0]).not.toHaveBeenCalled();
      expect(drop.open).not.toHaveBeenCalled();
    },
  );

  it("names any other refusal of an image-named path, with no hint", async () => {
    const missing = { kind: "gitNotFound", message: "git was not found" };
    drop.validate.mockRejectedValueOnce(missing);
    await dropPath("C:/repos/diagram.png");
    expect(drop.toastError).toHaveBeenCalledWith(missing);
    expect(drop.toast).not.toHaveBeenCalled();
    expect(drop.claim).not.toHaveBeenCalled();
  });

  it("opens a repository whose folder name ends in an image extension", async () => {
    await dropPath("C:/repos/diagram.png");
    expect(drop.validate).toHaveBeenCalledWith("C:/repos/diagram.png");
    expect(drop.reservations).toHaveLength(1);
    expect(drop.reservations[0]).toHaveBeenCalledTimes(1);
    expect(drop.open).toHaveBeenCalledWith(
      { path: "C:/repos/diagram.png" },
      expect.any(Function),
    );
    expect(drop.toast).not.toHaveBeenCalled();
  });

  it("yields to an open that arrived while it asked", async () => {
    drop.validate.mockImplementationOnce(async (path: string) => {
      drop.claimElsewhere();
      return { path };
    });
    await dropPath("C:/repos/diagram.png");
    expect(drop.open).not.toHaveBeenCalled();
  });

  // a is dropped before b; the later drop lands either way, and an earlier one
  // validating last is dropped silently.
  it.each([
    {
      first: "a",
      order: ["C:/repos/a.png", "C:/repos/b.png"],
      opened: ["C:/repos/a.png", "C:/repos/b.png"],
    },
    {
      first: "b",
      order: ["C:/repos/b.png", "C:/repos/a.png"],
      opened: ["C:/repos/b.png"],
    },
  ])(
    "opens the later of two image-named checkouts when $first validates first",
    async ({ order, opened }) => {
      const pending = new Map<string, () => void>();
      drop.validate.mockImplementation(
        (path: string) =>
          new Promise((resolve) => pending.set(path, () => resolve({ path }))),
      );
      render(wrap(<Host />));
      const drops = new Map(
        ["C:/repos/a.png", "C:/repos/b.png"].map((path) => [
          path,
          drop.handler?.({
            payload: { type: "drop", paths: [path], position: { x: 1, y: 1 } },
          }),
        ]),
      );
      for (const path of order) {
        pending.get(path)?.();
        await drops.get(path);
      }
      expect(drop.open.mock.calls.map(([info]) => info.path)).toEqual(opened);
      const landed = drop.open.mock.calls
        .filter(([, stillCurrent]) => stillCurrent())
        .map(([info]) => info.path);
      expect(landed).toEqual(["C:/repos/b.png"]);
      expect(drop.toast).not.toHaveBeenCalled();
      expect(drop.toastError).not.toHaveBeenCalled();
    },
  );

  it("an image file dropped while a folder open is in flight leaves that open standing", async () => {
    let finish: () => void = () => undefined;
    drop.validate.mockImplementationOnce(
      (path: string) =>
        new Promise((resolve) => (finish = () => resolve({ path }))),
    );
    render(wrap(<Host />));
    const folder = drop.handler?.({
      payload: {
        type: "drop",
        paths: ["C:/repos/project"],
        position: { x: 1, y: 1 },
      },
    });
    drop.validate.mockRejectedValueOnce(NOT_A_REPO);
    await drop.handler?.({
      payload: {
        type: "drop",
        paths: ["C:/shots/photo.png"],
        position: { x: 1, y: 1 },
      },
    });
    expect(drop.toast).toHaveBeenCalledWith(
      "To add an image to a comment, paste it or use Attach image.",
    );
    finish();
    await folder;
    expect(drop.open).toHaveBeenCalledTimes(1);
    const [info, stillCurrent] = drop.open.mock.calls[0];
    expect(info.path).toBe("C:/repos/project");
    expect(stillCurrent()).toBe(true);
  });

  it("hands a plain folder that is no repository on, with the drop's own claim", async () => {
    drop.validate.mockRejectedValueOnce(NOT_A_REPO);
    await dropPath("C:/x/project");
    expect(drop.claim).toHaveBeenCalledTimes(1);
    expect(drop.offer.mock.calls).toEqual([
      ["C:/x/project", drop.claim.mock.results[0]?.value, drop.open, drop.open],
    ]);
    expect(drop.toastError).not.toHaveBeenCalled();
    expect(drop.toast).not.toHaveBeenCalled();
  });

  it.each(["C:/repos/project", "C:/x/photo.png.txt", "C:/x/logo.svg"])(
    "keeps today's path for %s",
    async (path) => {
      await dropPath(path);
      expect(drop.toast).not.toHaveBeenCalled();
      expect(drop.claim).toHaveBeenCalledTimes(1);
      expect(drop.validate).toHaveBeenCalledWith(path);
      expect(drop.open).toHaveBeenCalledTimes(1);
    },
  );
});
