// Submit review's success clears only the pending comments it sent: a comment
// added or edited while the post runs stays pending. The real drafts store runs
// over one fake file, answered at the IPC layer the store plugin calls.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  SubmitReviewDialog,
  useEntityOpenChange,
} from "@/features/pulls/SubmitReviewDialog";
import { forgePrReviewSubmit } from "@/lib/git/api";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import {
  addDraft,
  listDrafts,
  type ReviewDraft,
  updateDraft,
  useAddReviewDraft,
  useRemoveReviewDraft,
  useUpdateReviewDraft,
} from "@/lib/pulls/review-drafts";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const REPO = "C:/repos/review";
const ID = "C:/repos/review/.git";
const FILE = "pr-review-drafts.json";

const D1: ReviewDraft = {
  id: "d1",
  path: "src/a.ts",
  line: 3,
  side: "new",
  body: "Rename this.",
  createdAt: "2026-11-01T00:00:00Z",
};
const D2: ReviewDraft = {
  id: "d2",
  path: "src/b.ts",
  line: 9,
  side: "new",
  body: "Added after the press.",
  createdAt: "2026-11-01T00:05:00Z",
};
const EDITED = "Rename this, and its callers.";

// One fake file per store name. The resource map outlives each test because the
// store module memoizes its opened store for the whole file.
const h = vi.hoisted(() => ({
  files: new Map<
    string,
    { disk: Record<string, unknown>; memory: Record<string, unknown> }
  >(),
  byRid: new Map<number, string>(),
  // While set, the named command's answer waits on it.
  gates: {
    save: null as Promise<void> | null,
    get: null as Promise<void> | null,
  },
  // Every gate armed in the current test, for afterEach to release.
  armedReleases: [] as Array<() => void>,
}));

/** Holds every `plugin:store|<cmd>` answer until the returned release runs. */
function armGate(cmd: "save" | "get"): () => void {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  h.gates[cmd] = gate;
  const release = () => {
    if (h.gates[cmd] === gate) h.gates[cmd] = null;
    open();
  };
  h.armedReleases.push(release);
  return release;
}

function file(path: string) {
  let f = h.files.get(path);
  if (f === undefined) {
    f = { disk: {}, memory: {} };
    h.files.set(path, f);
  }
  return f;
}

/** The store plugin's commands over `h.files`, one resource id per load. */
function mockStorePlugin() {
  mockIPC(async (cmd, payload) => {
    const args = (payload ?? {}) as {
      path?: string;
      rid?: number;
      key?: string;
      value?: unknown;
    };
    if (cmd === "plugin:store|load") {
      const path = args.path ?? "";
      file(path).memory = structuredClone(file(path).disk);
      const rid = h.byRid.size + 1;
      h.byRid.set(rid, path);
      return rid;
    }
    const path = h.byRid.get(args.rid ?? -1);
    if (path === undefined) throw new Error(`no store for ${cmd}`);
    const f = file(path);
    const key = args.key ?? "";
    switch (cmd) {
      case "plugin:store|get":
        if (h.gates.get !== null) await h.gates.get;
        return [structuredClone(f.memory[key]), key in f.memory];
      case "plugin:store|set":
        f.memory[key] = structuredClone(args.value);
        return null;
      case "plugin:store|delete": {
        const had = key in f.memory;
        delete f.memory[key];
        return had;
      }
      case "plugin:store|length":
        return Object.keys(f.memory).length;
      case "plugin:store|keys":
        return Object.keys(f.memory);
      case "plugin:store|entries":
        return Object.entries(structuredClone(f.memory));
      case "plugin:store|clear":
        f.memory = {};
        return null;
      case "plugin:store|save":
        if (h.gates.save !== null) await h.gates.save;
        f.disk = structuredClone(f.memory);
        return null;
      case "plugin:store|reload":
        f.memory = structuredClone(f.disk);
        return null;
      default:
        throw new Error(`unexpected ${cmd}`);
    }
  });
}

vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async () => ID,
  repoIdentityStrict: async () => ID,
}));
vi.mock("@/lib/app-store-lock", () => ({
  withAppStoreLock: async (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgePrReviewSubmit: vi.fn(),
}));
vi.mock("@/lib/git/host", () => ({ useForgeGhHost: () => null }));
// The editor stands in as a textarea; the dialog reads value/onChange/readOnly.
vi.mock("@/components/markdown-editor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    readOnly,
    "aria-label": label,
  }: {
    value: string;
    onChange: (v: string) => void;
    readOnly?: boolean;
    "aria-label": string;
  }) => (
    <textarea
      aria-label={label}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

function Host() {
  const [open, setOpen] = useState(true);
  return (
    <SubmitReviewDialog
      repoPath={REPO}
      number={7}
      open={open}
      onOpenChange={setOpen}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="Bitbucket"
      prNoun="pull request"
      lens="origin"
    />
  );
}

function deferredSubmit() {
  let finish: () => void = () => undefined;
  vi.mocked(forgePrReviewSubmit).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ posted: 1, total: 1, verdictApplied: false });
      }),
  );
  return { finish: () => finish() };
}

const dialog = () =>
  screen.queryByRole("dialog", { name: "Submit review", hidden: true });
const inDialog = () => within(dialog() as HTMLElement);

/** Mounts the dialog on PR 7 and presses Submit once it counts d1, leaving the
 *  post pending. */
async function pressSubmitWithPostPending() {
  const run = deferredSubmit();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await waitFor(() =>
    expect(
      inDialog().getByText(
        "Submits your verdict and summary with 1 pending comment on Bitbucket.",
      ),
    ).toBeInTheDocument(),
  );
  await user.click(
    inDialog().getByRole("button", { name: "Submit review", hidden: true }),
  );
  await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());
  return { run, client };
}

/** Lands the post, then waits for its success and for the clear it starts. */
async function finishPost(run: { finish: () => void }, client: QueryClient) {
  await act(async () => run.finish());
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  await waitFor(() => expect(client.isMutating()).toBe(0));
}

/** The dialog's drafts query, as `useReviewDrafts` keys it. */
const DRAFTS_KEY = ["repo", REPO, "pr", "origin", 7, "review-drafts"];

/** The post carried exactly the one comment of the press, with its original body. */
function expectSentOnlyThePress() {
  expect(forgePrReviewSubmit).toHaveBeenCalledTimes(1);
  expect(forgePrReviewSubmit).toHaveBeenCalledWith(
    REPO,
    expect.objectContaining({
      number: 7,
      comments: [
        { path: D1.path, line: D1.line, side: D1.side, body: D1.body },
      ],
    }),
    "origin",
  );
}

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(forgePrReviewSubmit).mockReset();
  vi.mocked(toast.success).mockClear();
  h.gates.save = null;
  h.gates.get = null;
  const seeded = { [ID]: { "origin#7": [D1] } };
  // Memory too: the store stays opened across tests, so no load re-reads disk.
  h.files.clear();
  h.files.set(FILE, {
    disk: structuredClone(seeded),
    memory: structuredClone(seeded),
  });
  mockStorePlugin();
});

afterEach(() => {
  // A failed assertion must not leave the store's queue waiting on a held answer.
  for (const release of h.armedReleases) release();
  h.armedReleases.length = 0;
  clearMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("a success clears only the comments it sent", () => {
  it("keeps a comment added while the post was in flight", async () => {
    const { run, client } = await pressSubmitWithPostPending();
    await addDraft(REPO, "origin", 7, D2);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([D1, D2]);
    await finishPost(run, client);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([D2]);
  });

  it("keeps a comment edited while the post was in flight, with its new text", async () => {
    const { run, client } = await pressSubmitWithPostPending();
    await updateDraft(REPO, "origin", 7, "d1", EDITED);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([
      { ...D1, body: EDITED },
    ]);
    await finishPost(run, client);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([
      { ...D1, body: EDITED },
    ]);
  });

  it("keeps a comment the dialog saw added while the post was in flight", async () => {
    const { run, client } = await pressSubmitWithPostPending();
    await addDraft(REPO, "origin", 7, D2);
    await act(() => client.invalidateQueries({ queryKey: DRAFTS_KEY }));
    await waitFor(() =>
      expect(
        inDialog().getByText(
          "Submits your verdict and summary with 2 pending comments on Bitbucket.",
        ),
      ).toBeInTheDocument(),
    );
    await finishPost(run, client);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([D2]);
    expectSentOnlyThePress();
  });

  it("keeps a comment the dialog saw edited while the post was in flight, with its new text", async () => {
    const { run, client } = await pressSubmitWithPostPending();
    await updateDraft(REPO, "origin", 7, "d1", EDITED);
    await act(() => client.invalidateQueries({ queryKey: DRAFTS_KEY }));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(client.getQueryData(DRAFTS_KEY)).toEqual([{ ...D1, body: EDITED }]);
    await finishPost(run, client);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([
      { ...D1, body: EDITED },
    ]);
    expectSentOnlyThePress();
  });

  // Pin: the sent comments still clear when nothing changed in flight.
  it("clears the sent comments when nothing changed in flight", async () => {
    const { run, client } = await pressSubmitWithPostPending();
    await finishPost(run, client);
    expect(await listDrafts(REPO, "origin", 7)).toEqual([]);
  });
});

const entity = {
  /** The host's open flag as last rendered. */
  open: false,
  setNumber: (_n: number) => undefined as void,
  setOpen: (_o: boolean) => undefined as void,
};

// RemotePrView's wiring: one open flag for every pull request, closed by a
// switch, and the dialog keyed per pull request.
function EntityView() {
  const [number, setNumber] = useState(7);
  const [open, setOpen] = useState(true);
  const entityKey = `${REPO}#origin#${number}`;
  const [lastEntity, setLastEntity] = useState(entityKey);
  if (entityKey !== lastEntity) {
    setLastEntity(entityKey);
    setOpen(false);
  }
  entity.setNumber = setNumber;
  entity.setOpen = setOpen;
  entity.open = open;
  const onOpenChange = useEntityOpenChange(entityKey, setOpen);
  return (
    <SubmitReviewDialog
      key={entityKey}
      repoPath={REPO}
      number={number}
      open={open}
      onOpenChange={onOpenChange}
      caps={{ canApprove: true, canRequestChanges: true }}
      remoteLabel="Bitbucket"
      prNoun="pull request"
      lens="origin"
    />
  );
}

interface Writes {
  add: () => Promise<unknown>;
  edit: () => Promise<unknown>;
  delete: () => Promise<unknown>;
}
/** The writes of pull request `number`'s comments in `lens`, handed to a test. */
function Writer({
  lens,
  number,
  give,
}: {
  lens: "origin" | "upstream";
  number: number;
  give: (writes: Writes) => void;
}) {
  const { mutateAsync: add } = useAddReviewDraft(REPO, lens, number);
  const { mutateAsync: edit } = useUpdateReviewDraft(REPO, lens, number);
  const { mutateAsync: remove } = useRemoveReviewDraft(REPO, lens, number);
  useEffect(
    () =>
      give({
        add: () => add(D2),
        edit: () => edit({ id: D1.id, body: EDITED }),
        delete: () => remove(D1.id),
      }),
    [give, add, edit, remove],
  );
  return null;
}

const submitButton = () =>
  inDialog().getByRole("button", { name: "Submit review", hidden: true });
const flushTask = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe("a dialog left open through an earlier post's success", () => {
  it("holds Submit until the sent comments have left the list", async () => {
    const run = deferredSubmit();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <EntityView />
      </QueryClientProvider>,
    );
    const user = userEvent.setup();
    const ONE_PENDING =
      "Submits your verdict and summary with 1 pending comment on Bitbucket.";
    await waitFor(() =>
      expect(inDialog().getByText(ONE_PENDING)).toBeInTheDocument(),
    );
    await user.click(submitButton());
    await waitFor(() => expect(forgePrReviewSubmit).toHaveBeenCalled());

    act(() => entity.setNumber(8));
    await waitFor(() => expect(dialog()).toBeNull());
    act(() => entity.setNumber(7));
    act(() => entity.setOpen(true));
    await waitFor(() =>
      expect(inDialog().getByText(ONE_PENDING)).toBeInTheDocument(),
    );

    const releaseSave = armGate("save");
    await act(async () => run.finish());
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await flushTask();
    // (a) The clear is held at its save, so only the cache arm can hold here.
    // The get gate is armed only after this on purpose: the post's settle
    // invalidates the whole repo, which re-reads this list too; ungated that read
    // ends in microtasks before the flushed task, while armed now `isFetching`
    // would hold (a) as well and hide a missing cache arm.
    expect(entity.open).toBe(true);
    expect(dialog()).not.toBeNull();
    expect(submitButton()).toHaveAttribute("aria-disabled", "true");
    expect(submitButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);

    // (b) The clear has settled, and the list's re-read is held at its get.
    const releaseGet = armGate("get");
    releaseSave();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await flushTask();
    expect(submitButton()).toHaveAttribute("aria-disabled", "true");

    releaseGet();
    await waitFor(() =>
      expect(submitButton()).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(inDialog().getByText(/^No pending comments/)).toBeInTheDocument();
  });
});

it.each([
  ["add", "this pull request", "origin", 7, true],
  ["edit", "this pull request", "origin", 7, true],
  ["delete", "this pull request", "origin", 7, true],
  ["add", "another one", "origin", 8, false],
  ["add", "the same number in the other lens", "upstream", 7, false],
] as const)(
  "a pending comment's %s, on %s, holds Submit only for its own",
  async (write, _of, lens, number, holds) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let writes: Writes | undefined;
    const give = (next: Writes) => {
      writes = next;
    };
    render(
      <QueryClientProvider client={client}>
        <Host />
        <Writer lens={lens} number={number} give={give} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(submitButton()).not.toHaveAttribute("aria-disabled", "true"),
    );
    const release = armGate("save");
    await act(async () => void writes?.[write]());
    await flushTask();
    expect(client.isMutating()).toBe(1);
    expect(client.isFetching()).toBe(0);
    if (holds) {
      expect(submitButton()).toHaveAttribute("aria-disabled", "true");
      expect(submitButton()).toHaveAccessibleDescription(ACT_PENDING_REASON);
    } else expect(submitButton()).not.toHaveAttribute("aria-disabled", "true");
    release();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() =>
      expect(submitButton()).not.toHaveAttribute("aria-disabled", "true"),
    );
  },
);
