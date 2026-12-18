import { describe, expect, it } from "vitest";
import {
  fromLabelPicker,
  LABEL_COLOR_PRESETS,
  LABEL_DESCRIPTION_MAX_GITHUB,
  LABEL_NAME_INVALID,
  LABEL_NOT_LOADED_REASON,
  LABELS_REMOTE_CHANGED_NOTE,
  labelDescriptionProblem,
  labelForgeRule,
  labelIdsToSend,
  labelNameProblem,
  labelNameTaken,
  labelsNotAddedLine,
  labelsNotRemovedLine,
  normalizeHex,
  orderLabels,
  presetForHex,
  splitSelectedLabels,
  swatchInk,
  unlistedLabelsLine,
} from "@/features/conversations/label-picker-model";

const label = (name: string) => ({ id: `id-${name}`, name, color: "0e8a16" });

describe("splitSelectedLabels", () => {
  it("with no answer, claims nothing either way", () => {
    expect(splitSelectedLabels(undefined, new Set(["bug"]))).toEqual({
      loaded: false,
      listed: [],
      unlisted: [],
    });
  });

  it("lists held picks in the read's order and the rest in the selection's", () => {
    const live = [label("a"), label("b"), label("c")];
    expect(splitSelectedLabels(live, new Set(["z", "c", "y", "a"]))).toEqual({
      loaded: true,
      listed: [live[0], live[2]],
      unlisted: ["z", "y"],
    });
  });

  it("matches names exactly, letter case included", () => {
    const split = splitSelectedLabels([label("bug")], new Set(["Bug"]));
    expect(split.listed).toEqual([]);
    expect(split.unlisted).toEqual(["Bug"]);
  });

  it("an empty answer is loaded, and every pick is unlisted", () => {
    expect(splitSelectedLabels([], new Set(["bug"]))).toEqual({
      loaded: true,
      listed: [],
      unlisted: ["bug"],
    });
  });
});

describe("label copy", () => {
  it("quotes names straight and claims only the loaded labels", () => {
    expect(unlistedLabelsLine(["bug"])).toBe(
      `"bug" isn't in this repository's loaded labels and won't be added.`,
    );
    expect(unlistedLabelsLine(["a", "b", "c"])).toBe(
      `"a", "b", and "c" aren't in this repository's loaded labels and won't be added.`,
    );
    expect(labelsNotAddedLine(["bug"])).toBe(
      `"bug" wasn't added: it isn't in this repository's loaded labels.`,
    );
    expect(labelsNotAddedLine(["a", "b"])).toBe(
      `"a" and "b" weren't added: they aren't in this repository's loaded labels.`,
    );
    expect(labelsNotRemovedLine(["docs"])).toBe(
      `"docs" wasn't removed: this repository's labels now list it under another name.`,
    );
    expect(labelsNotRemovedLine(["docs", "old"])).toBe(
      `"docs" and "old" weren't removed: this repository's labels now list them under other names.`,
    );
    for (const line of [
      LABEL_NOT_LOADED_REASON,
      LABELS_REMOTE_CHANGED_NOTE,
      unlistedLabelsLine(["x"]),
      labelsNotAddedLine(["x"]),
    ])
      expect(line).not.toMatch(/deleted|removed from|unavailable/i);
  });
});

describe("labelIdsToSend", () => {
  const ids = (map: Record<string, string>) => (name: string) =>
    map[name] ?? "";

  it("sends the loaded list's own id for a name over any fallback", () => {
    expect(
      labelIdsToSend(
        ["bug"],
        [label("bug")],
        ids({ bug: "held-bug" }),
        "github",
      ),
    ).toEqual({ ids: ["id-bug"], withheld: [] });
  });

  it("withholds a fallback id the loaded list holds under another name", () => {
    const list = [{ ...label("security"), id: "id-docs" }, label("bug")];
    expect(
      labelIdsToSend(["docs", "bug"], list, ids({ docs: "id-docs" }), "github"),
    ).toEqual({ ids: ["id-bug"], withheld: ["docs"] });
  });

  it("sends a fallback id the loaded list does not hold", () => {
    expect(
      labelIdsToSend(
        ["docs"],
        [label("bug")],
        ids({ docs: "id-docs" }),
        "github",
      ),
    ).toEqual({ ids: ["id-docs"], withheld: [] });
  });

  it("with no loaded list withholds nothing", () => {
    expect(
      labelIdsToSend(["docs"], undefined, ids({ docs: "id-docs" }), "github"),
    ).toEqual({ ids: ["id-docs"], withheld: [] });
  });

  it("GitLab's empty ids yield no ids and withhold nothing", () => {
    const list = [{ ...label("security"), id: "" }];
    expect(
      labelIdsToSend(["docs", "security"], list, ids({}), "gitlab"),
    ).toEqual({ ids: [], withheld: [] });
  });

  it("on GitHub a case-only rename still sends the held id", () => {
    const list = [{ ...label("Docs"), id: "id-docs" }];
    expect(
      labelIdsToSend(["docs"], list, ids({ docs: "id-docs" }), "github"),
    ).toEqual({ ids: ["id-docs"], withheld: [] });
  });

  it.each(["gitlab", "unknown"] as const)(
    "under the %s rule a case-only rename withholds the held id",
    (rule) => {
      const list = [{ ...label("Docs"), id: "id-docs" }];
      expect(
        labelIdsToSend(["docs"], list, ids({ docs: "id-docs" }), rule),
      ).toEqual({ ids: [], withheld: ["docs"] });
    },
  );
});

describe("labelDescriptionProblem", () => {
  const atLimit = "x".repeat(LABEL_DESCRIPTION_MAX_GITHUB);
  it("holds only a GitHub description past the limit, untrimmed", () => {
    expect(labelDescriptionProblem(atLimit, "github")).toBeNull();
    expect(labelDescriptionProblem(`${atLimit} `, "github")).toContain(
      String(LABEL_DESCRIPTION_MAX_GITHUB),
    );
  });

  it("GitLab and an unknown rule take any length", () => {
    const long = "x".repeat(500);
    expect(labelDescriptionProblem(long, "gitlab")).toBeNull();
    expect(labelDescriptionProblem(long, "unknown")).toBeNull();
  });
});

describe("normalizeHex", () => {
  it("accepts six hex digits with or without one leading #, lowercased", () => {
    expect(normalizeHex("1d76db")).toBe("1d76db");
    expect(normalizeHex("#1d76db")).toBe("1d76db");
    expect(normalizeHex("  #1D76DB ")).toBe("1d76db");
  });

  it("refuses anything else", () => {
    for (const text of ["1d76d", "1d76dbb", "##1d76db", "zz76db", "", "#fff"])
      expect(normalizeHex(text)).toBeNull();
  });
});

describe("presetForHex", () => {
  it("finds a preset by its hex in any case, and none for a custom hex", () => {
    expect(presetForHex("FBCA04")?.name).toBe("Yellow");
    expect(presetForHex("6e7781")?.name).toBe("Gray");
    expect(presetForHex("123456")).toBeUndefined();
    expect(presetForHex(null)).toBeUndefined();
  });
});

describe("swatchInk", () => {
  // The ink is whichever of black and white has the higher WCAG contrast
  // ratio; several GitHub presets sit just past the crossover luminance, so
  // black edges out white on them.
  const contrast = (hex: string, ink: "#000000" | "#ffffff") => {
    const n = Number.parseInt(hex, 16);
    const ch = (b: number) => {
      const c = b / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const l =
      0.2126 * ch((n >> 16) & 0xff) +
      0.7152 * ch((n >> 8) & 0xff) +
      0.0722 * ch(n & 0xff);
    return ink === "#000000" ? (l + 0.05) / 0.05 : 1.05 / (l + 0.05);
  };

  it("draws dark ink on Yellow and on white", () => {
    expect(swatchInk("fbca04")).toBe("#000000");
    expect(swatchInk("ffffff")).toBe("#000000");
  });

  it("draws white ink on Red, Teal and Purple", () => {
    expect(swatchInk("b60205")).toBe("#ffffff");
    expect(swatchInk("006b75")).toBe("#ffffff");
    expect(swatchInk("5319e7")).toBe("#ffffff");
  });

  it("picks the higher-contrast ink on every preset", () => {
    for (const { hex } of LABEL_COLOR_PRESETS) {
      const ink = swatchInk(hex);
      const other = ink === "#000000" ? "#ffffff" : "#000000";
      expect(contrast(hex, ink)).toBeGreaterThanOrEqual(contrast(hex, other));
    }
  });
});

describe("labelForgeRule", () => {
  it("reads the provider, a settled null as GitHub, no data and Bitbucket as unknown", () => {
    expect(labelForgeRule({ provider: "github" })).toBe("github");
    expect(labelForgeRule({ provider: "gitlab" })).toBe("gitlab");
    expect(labelForgeRule({ provider: null })).toBe("github");
    expect(labelForgeRule(undefined)).toBe("unknown");
    expect(labelForgeRule({ provider: "bitbucket" })).toBe("unknown");
  });
});

describe("labelNameTaken", () => {
  const names = ["Bug", "docs"];
  it("ignores case on GitHub", () => {
    expect(labelNameTaken(names, "bug", "github")).toBe(true);
    expect(labelNameTaken(names, "DOCS", "github")).toBe(true);
    expect(labelNameTaken(names, "bugs", "github")).toBe(false);
  });

  it("matches exactly on GitLab and while the provider is unknown", () => {
    expect(labelNameTaken(names, "Bug", "gitlab")).toBe(true);
    expect(labelNameTaken(names, "bug", "gitlab")).toBe(false);
    expect(labelNameTaken(names, "bug", "unknown")).toBe(false);
    expect(labelNameTaken(names, "docs", "unknown")).toBe(true);
  });
});

describe("labelNameProblem", () => {
  it("refuses a comma or a control character inside the trimmed name", () => {
    for (const name of ["a,b", ",", "a\nb", "a\r\nb", "a\tb", "a\u007fb"])
      expect(labelNameProblem(name), JSON.stringify(name)).toBe(
        LABEL_NAME_INVALID,
      );
  });

  it("refuses the Unicode line and paragraph separators inside the name", () => {
    for (const code of [0x2028, 0x2029])
      expect(
        labelNameProblem(`a${String.fromCharCode(code)}b`),
        code.toString(16),
      ).toBe(LABEL_NAME_INVALID);
  });

  it("passes other names, and edge whitespace the backend trims", () => {
    for (const name of ["bug", "needs review", "good-first-issue", " bug\n"])
      expect(labelNameProblem(name), JSON.stringify(name)).toBeNull();
  });
});

describe("orderLabels", () => {
  it("puts snapshot members first, each part in list order", () => {
    const labels = ["a", "b", "c", "d"].map((name) => ({ name }));
    expect(orderLabels(labels, new Set(["d", "b"])).map((l) => l.name)).toEqual(
      ["b", "d", "a", "c"],
    );
    expect(orderLabels(labels, new Set()).map((l) => l.name)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });
});

describe("fromLabelPicker", () => {
  it("is true inside a marked popup, false outside or without closest", () => {
    const popup = document.createElement("div");
    popup.setAttribute("data-label-picker", "");
    const inner = document.createElement("input");
    popup.append(inner);
    const outside = document.createElement("input");
    document.body.append(popup, outside);
    expect(fromLabelPicker({ target: inner })).toBe(true);
    expect(fromLabelPicker({ target: outside })).toBe(false);
    expect(fromLabelPicker({ target: {} })).toBe(false);
    expect(fromLabelPicker({ target: null })).toBe(false);
    popup.remove();
    outside.remove();
  });
});
