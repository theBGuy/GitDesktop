import { openUrl } from "@tauri-apps/plugin-opener";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { trackOpenLinkFailure } from "@/lib/analytics";
import { openExternalUrl } from "@/lib/open-external-url";
import { toastOpenLinkFailed } from "@/lib/toast";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastOpenLinkFailed: vi.fn(),
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  trackOpenLinkFailure: vi.fn(),
}));

const URL_TEXT = "https://example.com/owner/repo/pull/7";

beforeEach(() => {
  vi.mocked(openUrl).mockReset();
  vi.mocked(toastOpenLinkFailed).mockReset();
  vi.mocked(trackOpenLinkFailure).mockReset();
});

function expectFailureArm(failure: unknown, url: string | URL) {
  expect(toastOpenLinkFailed).toHaveBeenCalledTimes(1);
  expect(trackOpenLinkFailure).toHaveBeenCalledTimes(1);
  const [toastError, toastUrl] = vi.mocked(toastOpenLinkFailed).mock.calls[0];
  const [trackError, trackUrl] = vi.mocked(trackOpenLinkFailure).mock.calls[0];
  expect(toastError).toBe(failure);
  expect(toastUrl).toBe(url);
  expect(trackError).toBe(failure);
  expect(trackUrl).toBe(url);
  expect(
    vi.mocked(toastOpenLinkFailed).mock.invocationCallOrder[0],
  ).toBeLessThan(vi.mocked(trackOpenLinkFailure).mock.invocationCallOrder[0]);
}

describe("openExternalUrl", () => {
  it("resolves true on an open whose double returns undefined, with no toast or report", async () => {
    vi.mocked(openUrl).mockReturnValue(undefined as unknown as Promise<void>);
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(true);
    expect(openUrl).toHaveBeenCalledWith(URL_TEXT);
    expect(vi.mocked(openUrl).mock.calls[0]).toHaveLength(1);
    expect(toastOpenLinkFailed).not.toHaveBeenCalled();
    expect(trackOpenLinkFailure).not.toHaveBeenCalled();
  });

  it("resolves true on a resolved open", async () => {
    vi.mocked(openUrl).mockResolvedValue(undefined);
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(true);
    expect(toastOpenLinkFailed).not.toHaveBeenCalled();
    expect(trackOpenLinkFailure).not.toHaveBeenCalled();
  });

  it("resolves false on a string refusal, toasting before it reports", async () => {
    const failure = "Not allowed to open url ftp://example.com/file.zip";
    vi.mocked(openUrl).mockRejectedValue(failure);
    await expect(openExternalUrl("ftp://example.com/file.zip")).resolves.toBe(
      false,
    );
    expectFailureArm(failure, "ftp://example.com/file.zip");
  });

  it("resolves false on a rejected Error", async () => {
    const failure = new Error("the OS could not open it");
    vi.mocked(openUrl).mockRejectedValue(failure);
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(false);
    expectFailureArm(failure, URL_TEXT);
  });

  it("resolves false when the opener throws synchronously", async () => {
    const failure = new Error("thrown before any promise");
    vi.mocked(openUrl).mockImplementation(() => {
      throw failure;
    });
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(false);
    expectFailureArm(failure, URL_TEXT);
  });

  it("reads a URL object's href once, before the open", async () => {
    class CountedUrl extends URL {
      reads = 0;
      override toString() {
        this.reads++;
        return super.toString();
      }
    }
    const url = new CountedUrl("../x", "https://example.com/a/b/");
    const href = "https://example.com/a/x";
    const failure = new Error("no browser");
    vi.mocked(openUrl).mockImplementation(async () => {
      url.href = "https://example.com/moved";
      throw failure;
    });
    await expect(openExternalUrl(url)).resolves.toBe(false);
    expect(url.reads).toBe(1);
    expect(url.href).toBe("https://example.com/moved");
    expect(vi.mocked(openUrl).mock.calls[0][0]).toBe(href);
    expectFailureArm(failure, href);
  });

  it("still reports and resolves false when the toast throws", async () => {
    const failure = new Error("no browser");
    vi.mocked(openUrl).mockRejectedValue(failure);
    vi.mocked(toastOpenLinkFailed).mockImplementation(() => {
      throw new Error("toaster down");
    });
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(false);
    expect(toastOpenLinkFailed).toHaveBeenCalledTimes(1);
    expect(trackOpenLinkFailure).toHaveBeenCalledTimes(1);
    expect(trackOpenLinkFailure).toHaveBeenCalledWith(failure, URL_TEXT);
  });

  it("still resolves false with the toast shown when the report throws", async () => {
    const failure = new Error("no browser");
    vi.mocked(openUrl).mockRejectedValue(failure);
    vi.mocked(trackOpenLinkFailure).mockImplementation(() => {
      throw new Error("analytics down");
    });
    await expect(openExternalUrl(URL_TEXT)).resolves.toBe(false);
    expect(toastOpenLinkFailed).toHaveBeenCalledTimes(1);
    expect(toastOpenLinkFailed).toHaveBeenCalledWith(failure, URL_TEXT);
    expect(trackOpenLinkFailure).toHaveBeenCalledTimes(1);
  });
});
