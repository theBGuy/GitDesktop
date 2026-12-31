import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSandboxField } from "@/features/settings/AgentSandboxField";
import {
  buildCustomImage,
  type CustomImageStatus,
  customImageStatus,
  detectContainerSandbox,
  prepareContainerSandbox,
} from "@/lib/ai/sandbox";
import { NODE_VERSIONS } from "@/lib/settings/api";
import { toastError } from "@/lib/toast";

vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  detectContainerSandbox: vi.fn(),
  customImageStatus: vi.fn(),
  buildCustomImage: vi.fn(),
  prepareContainerSandbox: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

let client: QueryClient;
function showField(status: CustomImageStatus) {
  vi.mocked(customImageStatus).mockResolvedValue(status);
  client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <AgentSandboxField
        value="container"
        onChange={() => undefined}
        nodeVersion={NODE_VERSIONS[0]}
        onNodeVersion={() => undefined}
        providers={["claude"]}
        onProviders={() => undefined}
        repoPath="/repo"
      />
    </QueryClientProvider>,
  );
}

async function openReview(status: CustomImageStatus, action: string) {
  showField(status);
  await userEvent.click(await screen.findByRole("button", { name: action }));
  return screen.findByRole("dialog");
}

beforeEach(() => {
  vi.mocked(toastError).mockClear();
  vi.mocked(buildCustomImage).mockReset().mockResolvedValue(undefined);
  vi.mocked(detectContainerSandbox).mockResolvedValue({
    runtime: "docker",
    ready: true,
    imagePresent: true,
    imageMatches: true,
    opencodeOutdated: false,
  });
});

const textOf = (dialog: HTMLElement) =>
  dialog.querySelector("pre")?.textContent;

describe("Settings > AI, the review of an agent Dockerfile that can't be used", () => {
  /** What the row and the dialog say, whatever is wrong with the file. */
  function expectUnusableWords(dialog: HTMLElement) {
    expect(
      screen.getByText(
        "This repo's .gitdesktop/agent.Dockerfile can't be used.",
      ),
    ).toBeInTheDocument();
    expect(dialog).toHaveAccessibleName("This Dockerfile can't be used");
    expect(dialog).toHaveAccessibleDescription(
      "Container sessions for this repo run in the base image until it's fixed.",
    );
    // The footer's own Close, beside the corner's.
    expect(
      within(dialog)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Close", "Close"]);
    expect(dialog.textContent).not.toMatch(/build|cancel/i);
  }

  it("shows the reason alone when the file couldn't be read", async () => {
    const error = "Couldn't read .gitdesktop/agent.Dockerfile: it's too large.";
    const dialog = await openReview(
      { state: "invalid", dockerfile: null, error },
      "See why",
    );
    expect(within(dialog).getByText(error)).toBeInTheDocument();
    expect(dialog.querySelector("pre")).toBeNull();
    expectUnusableWords(dialog);
  });

  it("shows the reason above the text when it could", async () => {
    const error = "The first instruction must be the managed base image.";
    const dialog = await openReview(
      { state: "invalid", dockerfile: "FROM alpine", error },
      "See why",
    );
    expect(within(dialog).getByText(error)).toBeInTheDocument();
    expect(textOf(dialog)).toBe("FROM alpine");
    expectUnusableWords(dialog);
  });
});

describe("Settings > AI, the review of an agent Dockerfile that can be built", () => {
  const OLD = "FROM gitdesktop-agent:latest\nRUN old";
  const NEW = "FROM gitdesktop-agent:latest\nRUN new";
  const needsBuild = (dockerfile: string): CustomImageStatus => ({
    state: "needsBuild",
    dockerfile,
    error: null,
  });
  const review = () => openReview(needsBuild(OLD), "Review & build…");
  const build = (dialog: HTMLElement) =>
    within(dialog).getByRole("button", { name: "Build image", hidden: true });
  const refuseBuild = () =>
    vi.mocked(buildCustomImage).mockRejectedValue(new Error("refused"));

  /** Keeps a closing dialog in the page, as its exit animation does. */
  let exit: { mockRestore: () => void } | undefined;
  const holdExit = () => {
    exit = vi
      .spyOn(Element.prototype, "getAnimations")
      .mockReturnValue([
        { finished: new Promise(() => undefined) } as unknown as Animation,
      ]);
  };
  afterEach(() => {
    exit?.mockRestore();
    exit = undefined;
  });

  it("warns about running its commands and offers the build", async () => {
    const dialog = await review();
    expect(dialog).toHaveAccessibleName("Build custom agent image");
    expect(dialog).toHaveAccessibleDescription(
      "This builds a per-repo image from .gitdesktop/agent.Dockerfile and runs the commands in it. Only build repositories you trust.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Cancel" }),
    ).toBeVisible();
    expect(build(dialog)).toBeEnabled();
  });

  it("holds the build with its reason while the base image is missing", async () => {
    vi.mocked(detectContainerSandbox).mockResolvedValue({
      runtime: "docker",
      ready: true,
      imagePresent: false,
      imageMatches: false,
      opencodeOutdated: false,
    });
    const held = build(await review());
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription(
      "Build the base agent image first.",
    );
    held.focus();
    expect(held).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    fireEvent.click(held);
    expect(buildCustomImage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the engine isn't ready",
      () =>
        vi.mocked(detectContainerSandbox).mockResolvedValue({
          runtime: "docker",
          ready: false,
          imagePresent: false,
          imageMatches: false,
          opencodeOutdated: false,
        }),
    ],
    [
      "the engine hasn't answered",
      () =>
        vi
          .mocked(detectContainerSandbox)
          .mockReturnValue(new Promise(() => undefined)),
    ],
  ])(
    "offers the build while %s, whose error names the cause",
    async (_, arrange) => {
      arrange();
      const dialog = await review();
      expect(dialog.textContent).not.toMatch(
        /Build the base agent image first/,
      );
      refuseBuild();
      await userEvent.click(build(dialog));
      expect(buildCustomImage).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    },
  );

  it("closes after a refusal over a changed file, and opens with the new text", async () => {
    const dialog = await review();
    refuseBuild();
    vi.mocked(customImageStatus).mockResolvedValue(needsBuild(NEW));
    await userEvent.click(build(dialog));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toastError).toHaveBeenCalledTimes(1);

    await userEvent.click(
      screen.getByRole("button", { name: "Review & build…" }),
    );
    expect(textOf(await screen.findByRole("dialog"))).toBe(NEW);
  });

  it.each<[string, CustomImageStatus]>([
    ["can't be used", { state: "invalid", dockerfile: OLD, error: "No." }],
    ["is gone", { state: "none", dockerfile: null, error: null }],
  ])("closes after a refusal when the file %s by then", async (_, now) => {
    const dialog = await review();
    refuseBuild();
    vi.mocked(customImageStatus).mockResolvedValue(now);
    await userEvent.click(build(dialog));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  /** Presses Build, which fails, and leaves the read after it running. */
  async function failWithReadRunning(dialog: HTMLElement) {
    refuseBuild();
    let read: (now: CustomImageStatus) => void = () => undefined;
    vi.mocked(customImageStatus).mockReturnValue(
      new Promise((resolve) => {
        read = resolve;
      }),
    );
    await userEvent.click(build(dialog));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    return read;
  }
  const CHECKING = "Checking the Dockerfile again…";

  it("stays open after a failure over the same file, held until it is read again", async () => {
    const dialog = await review();
    const read = await failWithReadRunning(dialog);
    expect(dialog.textContent).not.toMatch(/Building…/);
    const held = build(dialog);
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription(CHECKING);
    await userEvent.click(held);
    expect(buildCustomImage).toHaveBeenCalledTimes(1);

    read(needsBuild(OLD));
    await waitFor(() =>
      expect(build(dialog)).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(build(dialog)).toBeEnabled();
    expect(textOf(dialog)).toBe(OLD);
  });

  it.each<[string, (dialog: HTMLElement) => Promise<unknown>]>([
    ["Escape", () => userEvent.keyboard("{Escape}")],
    [
      "Cancel",
      (d) => userEvent.click(within(d).getByRole("button", { name: "Cancel" })),
    ],
    [
      "the close button",
      (d) => userEvent.click(within(d).getByRole("button", { name: "Close" })),
    ],
  ])("closes by %s while the read after a failure hangs", async (_, close) => {
    const dialog = await review();
    const read = await failWithReadRunning(dialog);
    await close(dialog);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The row waits for the answer, so no review opens on the old text.
    const row = screen.getByRole("button", { name: "Review & build…" });
    expect(row).toHaveFocus();
    expect(row).toHaveAccessibleDescription(CHECKING);
    await userEvent.click(row);
    expect(screen.queryByRole("dialog")).toBeNull();

    read(needsBuild(NEW));
    await waitFor(() =>
      expect(row).not.toHaveAttribute("aria-disabled", "true"),
    );
    await userEvent.click(row);
    expect(textOf(await screen.findByRole("dialog"))).toBe(NEW);
    expect(buildCustomImage).toHaveBeenCalledTimes(1);
  });

  it("closes after a failure when the file can't be read again, and never shows the old text", async () => {
    const dialog = await review();
    refuseBuild();
    vi.mocked(customImageStatus).mockRejectedValue(new Error("no answer"));
    await userEvent.click(build(dialog));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(toastError).toHaveBeenCalledTimes(1);
    // No row until an answer comes, so nothing opens the old Dockerfile.
    const row = { name: "Review & build…" };
    expect(screen.queryByRole("button", row)).toBeNull();

    vi.mocked(customImageStatus).mockResolvedValue(needsBuild(NEW));
    void client.invalidateQueries({ queryKey: ["agentCustomImage"] });
    await userEvent.click(await screen.findByRole("button", row));
    expect(textOf(await screen.findByRole("dialog"))).toBe(NEW);
  });

  it("goes by a read started after the failure, not by one that ran before it", async () => {
    const dialog = await review();
    let early: (now: CustomImageStatus) => void = () => undefined;
    vi.mocked(customImageStatus).mockReturnValueOnce(
      new Promise((resolve) => {
        early = resolve;
      }),
    );
    void client.invalidateQueries({ queryKey: ["agentCustomImage"] });
    refuseBuild();
    vi.mocked(customImageStatus).mockResolvedValue(needsBuild(NEW));
    await userEvent.click(build(dialog));
    early(needsBuild(OLD));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks for the custom image again once the base image is rebuilt", async () => {
    showField({ ...needsBuild(OLD), state: "built" });
    await screen.findByText(
      "Container sessions for this repo run in its custom image.",
    );
    vi.mocked(prepareContainerSandbox).mockResolvedValue(undefined);
    vi.mocked(customImageStatus).mockResolvedValue(needsBuild(OLD));
    await userEvent.click(
      screen.getByRole("button", { name: "Rebuild to update" }),
    );
    expect(
      await screen.findByText(
        "This repo has a custom Dockerfile that isn't built yet.",
      ),
    ).toBeInTheDocument();
  });

  it("builds only the reviewed text on a double click over a changed file", async () => {
    const dialog = await review();
    refuseBuild();
    vi.mocked(customImageStatus).mockResolvedValue(needsBuild(NEW));
    holdExit();
    await userEvent.dblClick(build(dialog));
    await waitFor(() => expect(dialog).toHaveAttribute("data-closed"));

    // On its way out it shows what it showed, and takes no press.
    expect(textOf(dialog)).toBe(OLD);
    fireEvent.click(build(dialog));
    expect(vi.mocked(buildCustomImage).mock.calls).toEqual([
      ["/repo", OLD, false],
    ]);
  });

  it("keeps its title while it closes after a build", async () => {
    const dialog = await review();
    vi.mocked(customImageStatus).mockResolvedValue({
      ...needsBuild(OLD),
      state: "built",
    });
    holdExit();
    await userEvent.click(build(dialog));
    await screen.findByRole("button", {
      name: "View / Rebuild…",
      hidden: true,
    });
    expect(dialog).toHaveAttribute("data-closed");
    expect(
      within(dialog).getByRole("heading", { hidden: true }),
    ).toHaveTextContent("Build custom agent image");
  });
});
