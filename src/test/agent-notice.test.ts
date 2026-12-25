import { describe, expect, it } from "vitest";
import { noticeEffect } from "@/lib/ai/agent";

const SENTENCE =
  "GitDesktop could not continue the earlier opencode conversation, so this turn started a new one.";

describe("noticeEffect", () => {
  it("shows a known code's sentence", () => {
    for (const code of ["nativeSessionReset", "signInsNotCopied", "noSignIns"])
      expect(noticeEffect({ code, text: SENTENCE })).toEqual({
        note: SENTENCE,
      });
  });

  it("a successful sign-in copy is always silent", () => {
    expect(
      noticeEffect({ code: "signInsCopied", text: "Copied your sign-ins." }),
    ).toEqual({ note: null });
  });

  it("an unknown code shows non-blank text verbatim, blank text never", () => {
    const code = "somethingNew";
    expect(noticeEffect({ code, text: " Padded. " })).toEqual({
      note: " Padded. ",
    });
    expect(noticeEffect({ code, text: "" }).note).toBeNull();
    expect(noticeEffect({ code, text: "\n\t" }).note).toBeNull();
  });

  it("codes match exactly, never by case or prefix", () => {
    expect(noticeEffect({ code: "signinscopied", text: "x" }).note).toBe("x");
    expect(noticeEffect({ code: "signInsCopiedX", text: "x" }).note).toBe("x");
  });
});
