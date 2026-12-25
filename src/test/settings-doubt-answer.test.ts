// Whether settings are the user's is asked of the object in hand.
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiExcludePatterns } from "@/lib/ai/ignore";
import { readRepoAiIgnore } from "@/lib/git/api";
import { useSettingsFile } from "@/lib/settings/file-state";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { stampUnchecked, standIn } from "@/lib/settings/stand-in";
import {
  refuseInDoubt,
  SettingsDoubtError,
  settingsDoubt,
} from "@/lib/settings/trust";
import { DOUBTS, sentence, settingsIn } from "./fixtures/settings-doubt";

vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<object>()),
  readRepoAiIgnore: vi.fn(),
}));

afterEach(() => {
  useSettingsFile.setState({ isUnchecked: false });
  vi.mocked(readRepoAiIgnore).mockReset();
});

const real = () => structuredClone(DEFAULT_SETTINGS);

describe("settingsDoubt", () => {
  it("calls a stand-in unreadable, a stamped one too", () => {
    expect(settingsDoubt(standIn())).toBe("unreadable");
    expect(settingsDoubt(stampUnchecked(standIn(), true))).toBe("unreadable");
  });

  it("calls stamped settings unchecked", () =>
    expect(settingsDoubt(stampUnchecked(real(), true))).toBe("unchecked"));

  it("doubts neither real settings that equal the defaults nor none", () => {
    expect(settingsDoubt(real())).toBeNull();
    expect(settingsDoubt(undefined)).toBeNull();
    expect(settingsDoubt(null)).toBeNull();
  });

  it.each(DOUBTS)("answers for a spread copy as for its source: %s", (doubt) =>
    expect(settingsDoubt({ ...settingsIn(doubt), zoom: 2 })).toBe(doubt),
  );

  it("goes by the object, whatever the page knows of the file", () => {
    useSettingsFile.setState({ isUnchecked: true });
    expect(settingsDoubt(real())).toBeNull();
    useSettingsFile.setState({ isUnchecked: false });
    expect(settingsDoubt(settingsIn("unchecked"))).toBe("unchecked");
  });
});

describe("refuseInDoubt", () => {
  it.each(DOUBTS)("throws the sentence: %s", (doubt) => {
    const refused = () => refuseInDoubt(settingsIn(doubt));
    expect(refused).toThrow(SettingsDoubtError);
    expect(refused).toThrow(sentence(doubt));
  });

  it("lets the user's settings pass", () =>
    expect(refuseInDoubt(real())).toBeUndefined());
});

describe("aiExcludePatterns", () => {
  it.each(DOUBTS)("reads no repository file in doubt: %s", async (doubt) => {
    vi.mocked(readRepoAiIgnore).mockResolvedValue(["a"]);
    for (const opts of [undefined, { tolerateRepoReadError: true }])
      await expect(
        aiExcludePatterns("/r", settingsIn(doubt), opts),
      ).rejects.toThrow(sentence(doubt));
    expect(readRepoAiIgnore).not.toHaveBeenCalled();
  });

  it("answers for the user's settings as before", async () => {
    const mine = { ...real(), aiIgnorePatterns: "*.env\n# note\n" };
    vi.mocked(readRepoAiIgnore).mockResolvedValue(["dist/"]);
    expect(await aiExcludePatterns("/r", mine)).toEqual(["dist/", "*.env"]);
    vi.mocked(readRepoAiIgnore).mockRejectedValue(new Error("no read"));
    await expect(aiExcludePatterns("/r", mine)).rejects.toThrow("no read");
    expect(
      await aiExcludePatterns("/r", mine, { tolerateRepoReadError: true }),
    ).toEqual(["*.env"]);
  });
});
