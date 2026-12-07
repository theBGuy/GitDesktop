import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackCaughtError, trackOpenLinkFailure } from "@/lib/analytics";
import { copyText } from "@/lib/clipboard";
import { openExternalUrl } from "@/lib/open-external-url";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import {
  OPEN_LINK_FAILED,
  toastComposedError,
  toastOpenLinkFailed,
} from "@/lib/toast";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/clipboard")>()),
  copyText: vi.fn(),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  trackCaughtError: vi.fn(),
  trackOpenLinkFailure: vi.fn(),
}));

interface ToastButton {
  label: string;
  onClick: (event?: { currentTarget: HTMLElement }) => void;
}
interface ToastOptions {
  description?: string;
  duration?: number;
  action?: ToastButton;
  cancel?: ToastButton;
}

const REFUSAL = "Not allowed to open url ftp://example.com/file.zip";
const LONG_REFUSAL = `Not allowed to open url ftp://example.com/${"a".repeat(140)}`;
const VIEW_URL = "https://example.com/owner/repo/pull/7";

function failureToast(index = 0): [string, ToastOptions] {
  const calls = vi
    .mocked(toast.error)
    .mock.calls.filter(([title]) => title === OPEN_LINK_FAILED);
  return calls[index] as unknown as [string, ToastOptions];
}

beforeEach(() => {
  vi.mocked(toast.error).mockReset();
  vi.mocked(copyText).mockReset();
  vi.mocked(openUrl).mockReset();
  vi.mocked(trackCaughtError).mockReset();
  vi.mocked(trackOpenLinkFailure).mockReset();
  useErrorDialog.getState().close();
});

describe("toastOpenLinkFailed", () => {
  it("raises one error toast with the title, the reason line and an 8s duration", () => {
    toastOpenLinkFailed(REFUSAL, "ftp://example.com/file.zip");
    expect(toast.error).toHaveBeenCalledTimes(1);
    const [title, opts] = failureToast();
    expect(title).toBe("Couldn't open the link");
    expect(opts.description).toBe(REFUSAL);
    expect(opts.duration).toBe(8000);
  });

  it("keeps the URL in the description", () => {
    toastOpenLinkFailed(REFUSAL, "ftp://example.com/file.zip");
    expect(failureToast()[1].description).toContain(
      "ftp://example.com/file.zip",
    );
  });

  it("Copy link copies the string as passed", () => {
    // URL parsing would add a trailing slash to this one.
    toastOpenLinkFailed(REFUSAL, "https://example.com");
    const { action } = failureToast()[1];
    expect(action?.label).toBe("Copy link");
    action?.onClick();
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith("https://example.com", "Link copied");
  });

  it("Copy link copies a URL's href", () => {
    const url = new URL("../x", "https://example.com/a/b/");
    toastOpenLinkFailed(new Error("no browser"), url);
    failureToast()[1].action?.onClick();
    expect(copyText).toHaveBeenCalledWith(
      "https://example.com/a/x",
      "Link copied",
    );
  });

  it("puts nothing in the cancel slot for a short error", () => {
    toastOpenLinkFailed(REFUSAL, "ftp://example.com/file.zip");
    expect(failureToast()[1].cancel).toBeUndefined();
  });

  it("puts Details in the cancel slot for a long error", () => {
    toastOpenLinkFailed(LONG_REFUSAL, "ftp://example.com/x");
    const { cancel } = failureToast()[1];
    expect(cancel?.label).toBe("Details");
    const button = document.createElement("button");
    document.body.append(button);
    button.focus();
    const blur = vi.spyOn(button, "blur");
    cancel?.onClick({ currentTarget: button });
    expect(blur).toHaveBeenCalledTimes(1);
    const shown = useErrorDialog.getState().presentation;
    expect(shown?.summary).toBe(OPEN_LINK_FAILED);
    expect(shown?.fullText).toBe(LONG_REFUSAL);
    expect(shown).not.toHaveProperty("link");
    button.remove();
  });

  it("treats a two-line error as long and shows its first line", () => {
    const failure = new Error("could not launch browser\nexit status 1");
    toastOpenLinkFailed(failure, VIEW_URL);
    const opts = failureToast()[1];
    expect(opts.description).toBe("could not launch browser");
    expect(opts.cancel?.label).toBe("Details");
  });

  it("reports nothing to analytics", () => {
    toastOpenLinkFailed(REFUSAL, "ftp://example.com/file.zip");
    expect(trackOpenLinkFailure).not.toHaveBeenCalled();
    expect(trackCaughtError).not.toHaveBeenCalled();
  });
});

describe("toastComposedError's View action", () => {
  const unhandled = vi.fn();
  beforeEach(() => {
    unhandled.mockReset();
    process.on("unhandledRejection", unhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", unhandled);
  });

  function clickView(open: (url: string) => unknown) {
    toastComposedError({
      title: "Created the pull request, but labeling it failed",
      errors: [new Error("label refused")],
      view: { url: VIEW_URL, open },
    });
    const opts = vi.mocked(toast.error).mock.calls[0][1] as ToastOptions;
    expect(opts.action?.label).toBe("View");
    opts.action?.onClick();
  }

  /** A macrotask turn, so a rejection nobody handled has been reported. */
  const settled = () => new Promise((r) => setTimeout(r, 0));

  it("hands the link to the caller's opener and reaches no opener itself", () => {
    const open = vi.fn();
    clickView(open);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(VIEW_URL);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("with openExternalUrl, a failed open toasts, then reports, without rejecting", async () => {
    const failure =
      "Not allowed to open url https://example.com/owner/repo/pull/7";
    vi.mocked(openUrl).mockRejectedValue(failure);
    clickView(openExternalUrl);
    await vi.waitFor(() =>
      expect(trackOpenLinkFailure).toHaveBeenCalledTimes(1),
    );
    await settled();
    expect(unhandled).not.toHaveBeenCalled();
    expect(openUrl).toHaveBeenCalledWith(VIEW_URL);
    expect(trackOpenLinkFailure).toHaveBeenCalledWith(failure, VIEW_URL);
    const [, opts] = failureToast();
    expect(opts.description).toBe(failure);
    opts.action?.onClick();
    expect(copyText).toHaveBeenCalledWith(VIEW_URL, "Link copied");
    const toastOrder = vi
      .mocked(toast.error)
      .mock.calls.findIndex(([title]) => title === OPEN_LINK_FAILED);
    expect(
      vi.mocked(toast.error).mock.invocationCallOrder[toastOrder],
    ).toBeLessThan(vi.mocked(trackOpenLinkFailure).mock.invocationCallOrder[0]);
  });

  it("with openExternalUrl, still toasts when the report throws, without rejecting", async () => {
    vi.mocked(openUrl).mockRejectedValue(new Error("no browser"));
    vi.mocked(trackOpenLinkFailure).mockImplementation(() => {
      throw new Error("analytics down");
    });
    clickView(openExternalUrl);
    await vi.waitFor(() =>
      expect(trackOpenLinkFailure).toHaveBeenCalledTimes(1),
    );
    await settled();
    expect(unhandled).not.toHaveBeenCalled();
    expect(failureToast()).toBeDefined();
    expect(failureToast(1)).toBeUndefined();
  });

  it("with openExternalUrl, neither toasts nor reports when the open succeeds", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    clickView(openExternalUrl);
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith(VIEW_URL));
    await settled();
    expect(unhandled).not.toHaveBeenCalled();
    expect(failureToast()).toBeUndefined();
    expect(trackOpenLinkFailure).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });
});
