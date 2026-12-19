import { describe, expect, it } from "vitest";
import {
  fromLabelPicker,
  LABEL_COLOR_PRESETS,
  LABEL_DESCRIPTION_MAX_GITHUB,
  LABEL_LIST_BOUND,
  LABEL_NAME_INVALID,
  LABEL_NOT_LOADED_REASON,
  LABELS_REMOTE_CHANGED_NOTE,
  type LabelForgeRule,
  labelDescriptionProblem,
  labelEditDelta,
  labelForgeRule,
  labelIdsToSend,
  labelNameProblem,
  labelNameTaken,
  labelsNotAddedLine,
  labelsNotRemovedLine,
  normalizeHex,
  orderLabels,
  planLabelEdit,
  presetForHex,
  removesOfGoneLabels,
  sameLabelName,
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

describe("removesOfGoneLabels", () => {
  const ids = (map: Record<string, string>) => (name: string) =>
    map[name] ?? "";

  it("leaves out a remove the list holds by neither name nor held id", () => {
    expect(
      removesOfGoneLabels(
        ["docs", "bug"],
        [label("bug")],
        ids({ docs: "id-docs", bug: "id-bug" }),
        "github",
      ),
    ).toEqual(["docs"]);
  });

  it("keeps a remove whose held id the list holds under another name", () => {
    const list = [{ ...label("security"), id: "id-docs" }];
    expect(
      removesOfGoneLabels(["docs"], list, ids({ docs: "id-docs" }), "github"),
    ).toEqual([]);
  });

  it("a held id the list lacks is gone even beside a label of its name", () => {
    const list = [{ ...label("docs"), id: "id-new" }];
    expect(
      removesOfGoneLabels(["docs"], list, ids({ docs: "id-docs" }), "github"),
    ).toEqual(["docs"]);
  });

  it("an empty held id counts as not held", () => {
    const list = [{ ...label("security"), id: "" }];
    expect(removesOfGoneLabels(["docs"], list, ids({}), "github")).toEqual([
      "docs",
    ]);
  });

  it("on GitHub keeps a case-only rename by name alone", () => {
    expect(
      removesOfGoneLabels(["docs"], [label("Docs")], ids({}), "github"),
    ).toEqual([]);
  });

  it.each(["gitlab", "unknown"] as const)(
    "under the %s rule a case-only rename matches by its held id only",
    (rule) => {
      expect(
        removesOfGoneLabels(["docs"], [label("Docs")], ids({}), rule),
      ).toEqual(["docs"]);
      const sameId = [{ ...label("Docs"), id: "id-docs" }];
      expect(
        removesOfGoneLabels(["docs"], sameId, ids({ docs: "id-docs" }), rule),
      ).toEqual([]);
    },
  );

  it("leaves nothing out at the walk's bound or with no list", () => {
    const full = Array.from({ length: LABEL_LIST_BOUND }, (_, i) =>
      label(`filler-${i}`),
    );
    expect(removesOfGoneLabels(["docs"], full, ids({}), "github")).toEqual([]);
    expect(removesOfGoneLabels(["docs"], undefined, ids({}), "github")).toEqual(
      [],
    );
  });
});

describe("labelEditDelta", () => {
  const delta = (
    seed: [string, string][],
    draft: string[],
    live: { name: string; id: string }[],
    rule: LabelForgeRule,
  ) =>
    labelEditDelta({ seed: new Map(seed), draft: new Set(draft), live, rule });
  const NONE = { addNames: [], removeNames: [] };

  it.each(["github", "gitlab", "unknown"] as const)(
    "%s: an untouched seed and a toggle the live labels show done send nothing",
    (rule) => {
      expect(delta([["bug", "id-bug"]], ["bug"], [label("bug")], rule)).toEqual(
        NONE,
      );
      expect(
        delta(
          [["bug", "id-bug"]],
          ["bug", "docs"],
          [label("bug"), label("docs")],
          rule,
        ),
      ).toEqual(NONE);
      expect(delta([["bug", "id-bug"]], [], [], rule)).toEqual(NONE);
    },
  );

  it.each(["github", "gitlab", "unknown"] as const)(
    "%s: a remove stands while the live labels hold its open-time id, under its seed spelling",
    (rule) => {
      const live = [{ ...label("security"), id: "id-docs" }];
      expect(delta([["docs", "id-docs"]], [], live, rule)).toEqual({
        ...NONE,
        removeNames: ["docs"],
      });
    },
  );

  it("an empty open-time id never matches an id-less live label", () => {
    const live = [{ ...label("security"), id: "" }];
    expect(delta([["docs", ""]], [], live, "github")).toEqual(NONE);
  });

  it("GitHub matches names by the rule; GitLab and an unknown rule exactly", () => {
    const live = [{ ...label("Docs"), id: "" }];
    expect(delta([["docs", ""]], [], live, "github")).toEqual({
      ...NONE,
      removeNames: ["docs"],
    });
    expect(delta([["bug", ""]], ["bug", "docs"], live, "github")).toEqual(NONE);
    for (const rule of ["gitlab", "unknown"] as const) {
      expect(delta([["docs", ""]], [], live, rule)).toEqual(NONE);
      expect(delta([["bug", ""]], ["bug", "docs"], live, rule)).toEqual({
        addNames: ["docs"],
        removeNames: [],
      });
    }
  });

  it("an add of the label a remove takes out stays, for the plan to cancel", () => {
    expect(
      delta([["docs", "id-docs"]], ["Docs"], [label("docs")], "github"),
    ).toEqual({ addNames: ["Docs"], removeNames: ["docs"] });
  });
});

describe("planLabelEdit", () => {
  const ids = (map: Record<string, string>) => (name: string) =>
    map[name] ?? "";
  const plan = (
    p: Partial<Parameters<typeof planLabelEdit>[0]> & {
      list: Parameters<typeof planLabelEdit>[0]["list"];
    },
  ) =>
    planLabelEdit({
      addNames: [],
      removeNames: [],
      handedIdOf: ids({}),
      removeIdOf: ids({}),
      rule: "github",
      ...p,
    });
  const NOTHING = {
    addIds: [],
    removeIds: [],
    addNames: [],
    removeNames: [],
    notAdded: [],
    notRemoved: [],
  };

  it("a remove resolves by its identity before its name", () => {
    // The label was docs = id-docs at open; the list renamed it and holds a
    // new docs under another id.
    const list = [
      { ...label("security"), id: "id-docs" },
      { ...label("docs"), id: "id-new" },
    ];
    expect(
      plan({
        list,
        removeNames: ["docs"],
        handedIdOf: ids({ docs: "id-new" }),
        removeIdOf: ids({ docs: "id-docs" }),
      }),
    ).toEqual({ ...NOTHING, notRemoved: ["docs"] });
  });

  describe("a remove whose identity the list lacks, beside a new label of its name", () => {
    const remove = {
      removeNames: ["docs"],
      removeIdOf: ids({ docs: "id-docs" }),
    };
    const listed = [label("bug"), { ...label("docs"), id: "id-new" }];
    const sendsIdentity = {
      ...NOTHING,
      removeIds: ["id-docs"],
      removeNames: ["docs"],
    };

    it("on GitHub below the bound is gone, left out with no note", () => {
      expect(plan({ ...remove, list: listed })).toEqual(NOTHING);
    });

    it("at the bound, or with no list, goes out under its identity", () => {
      const full = [
        ...listed,
        ...Array.from({ length: LABEL_LIST_BOUND }, (_, i) => label(`f-${i}`)),
      ];
      expect(plan({ ...remove, list: full })).toEqual(sendsIdentity);
      expect(plan({ ...remove, list: undefined })).toEqual(sendsIdentity);
    });

    it("under an unknown rule goes out under its identity, never the name's id", () => {
      expect(plan({ ...remove, list: listed, rule: "unknown" })).toEqual(
        sendsIdentity,
      );
    });
  });

  it("a remove with no identity resolves by name", () => {
    expect(
      plan({
        list: [{ ...label("docs"), id: "id-new" }],
        removeNames: ["docs"],
      }),
    ).toEqual({ ...NOTHING, removeIds: ["id-new"], removeNames: ["docs"] });
  });

  it("a remove whose identity the list holds under the same name by the rule sends that id", () => {
    const list = [{ ...label("Docs"), id: "id-docs" }];
    const removeDocs = {
      list,
      removeNames: ["docs"],
      removeIdOf: ids({ docs: "id-docs" }),
    };
    expect(plan(removeDocs)).toEqual({
      ...NOTHING,
      removeIds: ["id-docs"],
      removeNames: ["docs"],
    });
    expect(plan({ ...removeDocs, rule: "unknown" })).toEqual({
      ...NOTHING,
      notRemoved: ["docs"],
    });
  });

  it("a remove the list lacks by identity and by name is dropped on GitHub only", () => {
    const removeDocs = {
      list: [label("bug")],
      removeNames: ["docs"],
      removeIdOf: ids({ docs: "id-docs" }),
    };
    expect(plan(removeDocs)).toEqual(NOTHING);
    expect(plan({ ...removeDocs, rule: "unknown" })).toEqual({
      ...NOTHING,
      removeIds: ["id-docs"],
      removeNames: ["docs"],
    });
  });

  it("an add resolves by name first, under the list's own id", () => {
    const list = [
      { ...label("security"), id: "id-docs" },
      { ...label("docs"), id: "id-new" },
    ];
    expect(
      plan({ list, addNames: ["docs"], handedIdOf: ids({ docs: "id-docs" }) }),
    ).toEqual({ ...NOTHING, addIds: ["id-new"], addNames: ["docs"] });
  });

  it("an add and a remove of one label cancel, sending nothing and reporting nothing", () => {
    const list = [{ ...label("Docs"), id: "id-docs" }];
    expect(
      plan({
        list,
        addNames: ["Docs", "bug"],
        removeNames: ["docs"],
        handedIdOf: ids({ bug: "id-bug" }),
        removeIdOf: ids({ docs: "id-docs" }),
      }),
    ).toEqual({ ...NOTHING, addIds: ["id-bug"], addNames: ["bug"] });
    expect(
      plan({
        list,
        addNames: ["Docs"],
        removeNames: ["docs"],
        removeIdOf: ids({ docs: "id-docs" }),
      }),
    ).toEqual(NOTHING);
  });

  it("GitLab goes out by name, with no ids, a renamed remove included", () => {
    const list = [
      { ...label("bug"), id: "" },
      { ...label("security"), id: "" },
    ];
    expect(
      plan({
        list,
        rule: "gitlab",
        addNames: ["bug", "gone"],
        removeNames: ["docs"],
      }),
    ).toEqual({
      ...NOTHING,
      addNames: ["bug"],
      removeNames: ["docs"],
      notAdded: ["gone"],
    });
  });

  it("over a generated space never sends one id both ways, an id the list names otherwise, or a remove id other than its identity", () => {
    const names = ["docs", "Docs", "bug"];
    const idPool = ["", "i1", "i2"];
    // Every way to give each name in the list an id (or leave it out), ids
    // unique within one list.
    const lists: { name: string; id: string }[][] = [[]];
    for (const name of names)
      for (const prev of lists.splice(0)) {
        lists.push(prev);
        for (const id of idPool)
          if (id === "" || !prev.some((l) => l.id === id))
            lists.push([...prev, { name, id }]);
      }
    const idMaps: Record<string, string>[] = [{}];
    for (const name of names)
      for (const prev of idMaps.splice(0))
        for (const id of idPool) idMaps.push({ ...prev, [name]: id });
    // Single requests pin each sent id to its name; pairs pin the cancel.
    const requests: [string[], string[]][] = [
      ...names.map((n): [string[], string[]] => [[n], []]),
      ...names.map((n): [string[], string[]] => [[], [n]]),
      [["Docs"], ["docs"]],
      [["docs", "bug"], ["Docs"]],
      [["bug"], ["docs", "Docs"]],
    ];
    const filler = Array.from({ length: LABEL_LIST_BOUND }, (_, i) =>
      label(`filler-${i}`),
    );
    const check = (
      rule: LabelForgeRule,
      list: { name: string; id: string }[],
      handed: Record<string, string>,
      identity: Record<string, string>,
      [adds, removes]: [string[], string[]],
    ) => {
      const p = planLabelEdit({
        addNames: adds,
        removeNames: removes,
        list,
        handedIdOf: ids(handed),
        removeIdOf: ids(identity),
        rule,
      });
      const fail = (what: string) =>
        failures.push(
          `${what}: ${JSON.stringify({ rule, list: list.slice(0, 3), handed, identity, adds, removes })}`,
        );
      if (p.addIds.some((id) => p.removeIds.includes(id))) fail("both ways");
      // A remove with an identity sends that id or nothing.
      const sentIdentities = p.removeNames.map((n) => identity[n] ?? "");
      if (!sentIdentities.includes(""))
        for (const id of p.removeIds)
          if (!sentIdentities.includes(id)) fail(`${id} not an identity`);
      // A complete GitHub list lacking a remove's identity has it gone.
      if (rule === "github" && list.length < LABEL_LIST_BOUND)
        for (const n of p.removeNames) {
          const id = identity[n] ?? "";
          if (id !== "" && !list.some((l) => l.id === id))
            fail(`${n} sent though ${id} is gone`);
        }
      if (adds.length + removes.length !== 1) return;
      const [name] = [...adds, ...removes];
      for (const id of [...p.addIds, ...p.removeIds]) {
        const listedAs = list.find((l) => l.id === id)?.name;
        if (listedAs !== undefined && !sameLabelName(listedAs, name, rule))
          fail(`${id} listed as ${listedAs}`);
      }
    };
    const failures: string[] = [];
    const handedMaps: Record<string, string>[] = [
      {},
      { docs: "i1", Docs: "i2" },
      { docs: "i2", Docs: "i1", bug: "i1" },
    ];
    let cases = 0;
    for (const list of lists) {
      // Only GitHub's gone rule reads the bound.
      const full = [...list, ...filler];
      idMaps.forEach((identity, i) => {
        for (const request of requests) {
          for (const rule of ["github", "gitlab", "unknown"] as const)
            for (const handed of handedMaps) {
              check(rule, list, handed, identity, request);
              cases++;
            }
          // Every third identity map at the bound, as each case walks the list.
          if (i % 3 === 0) {
            check("github", full, {}, identity, request);
            cases++;
          }
        }
      });
    }
    expect(failures.slice(0, 5)).toEqual([]);
    expect(cases).toBeGreaterThan(50_000);
  }, 30_000); // CPU-bound, about a second alone; a loaded run takes longer.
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
