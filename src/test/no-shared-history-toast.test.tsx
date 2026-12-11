import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toastError, toastErrorWithNote } from "@/lib/toast";

// The payload error.rs pins for an unrelated `origin/main`, verbatim.
const UNRELATED = JSON.parse(
  String.raw`{"kind":"unrelatedHistories","message":"main and origin/main share no history\nfatal: refusing to merge unrelated histories","branch":"main","other":"origin/main","remote":"origin","shallow":false,"stderr":"fatal: refusing to merge unrelated histories"}`,
);
const ORIGIN_HINT =
  "Wrong repository? Use Repository → Change remote URL… To join two histories on purpose, merge in a terminal with --allow-unrelated-histories.";

describe("the no-shared-history toast", () => {
  afterEach(() => vi.restoreAllMocks());

  it("titles both sides, shows the next step and offers Details", () => {
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    toastError(UNRELATED);
    expect(error).toHaveBeenCalledTimes(1);
    const [title, options] = error.mock.calls[0];
    expect(title).toBe("main and origin/main share no history");
    expect(options?.description).toBe(ORIGIN_HINT);
    expect(options?.action).toMatchObject({ label: "Details" });
    // The kind label stays out of the toast.
    expect(JSON.stringify(error.mock.calls[0])).not.toContain(
      "No shared history",
    );
  });

  it("shows a caller's note in place of the next step", () => {
    const error = vi.spyOn(toast, "error").mockReturnValue(1);
    toastErrorWithNote(UNRELATED, "In app");
    const [title, options] = error.mock.calls[0];
    expect(title).toBe("main and origin/main share no history");
    expect(options?.description).toBe("In app");
  });
});
