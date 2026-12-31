import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUIDE_SECTIONS, type GuideSection } from "@/features/help/content";
import { GUIDE_GROUPS, guideNav } from "@/features/help/guide-groups";
import { ORIGIN_PAGE, openingPage } from "@/features/help/guide-origin";
import { type GuideOrigin, type RepoTab, useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const st = () => useUiStore.getState();
const noAi = GUIDE_SECTIONS.filter((s) => !s.ai);

beforeEach(() => useUiStore.setState(useUiStore.getInitialState(), true));
afterEach(() => useUiStore.setState(useUiStore.getInitialState(), true));
afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the page files", () => {
  const files = import.meta.glob<Record<string, GuideSection>>(
    "../features/help/pages/**/*.{ts,tsx}",
    { eager: true },
  );

  // A page file the index leaves out would be missing from the guide in silence.
  it("hold one page each, named after its id, and the index holds them all", () => {
    expect(Object.keys(files).length).toBeGreaterThan(0);
    const pages = Object.entries(files).flatMap(([path, module]) => {
      const exported = Object.values(module);
      const name = path.slice(path.lastIndexOf("/") + 1, -".ts".length);
      expect(exported.map((s) => s.id)).toEqual([name]);
      return exported;
    });
    expect(GUIDE_SECTIONS.map((s) => s.id).toSorted()).toEqual(
      pages.map((s) => s.id).toSorted(),
    );
    expect(
      GUIDE_SECTIONS.filter((s) => !pages.includes(s)).map((s) => s.id),
    ).toEqual([]);
  });
});

describe("the page list's groups", () => {
  it("list every page once, in reading order", () => {
    const groups = guideNav(GUIDE_SECTIONS);
    expect(
      groups.map((g) => [g.id, g.label, g.sections.map((s) => s.id).join(" ")]),
    ).toEqual([
      [
        "start",
        "Start here",
        "getting-started repositories explore my-work keyboard",
      ],
      [
        "git",
        "Everyday Git",
        "changes history branches syncing hooks code-todos",
      ],
      [
        "hosting",
        "Pull requests and hosting",
        "pull-requests issues projects discussions actions releases findings insights bitbucket repo-settings",
      ],
      ["ai", "AI", "agent ai"],
      ["app", "App", "tasks settings"],
    ]);
    expect(
      groups.flatMap((g) => g.sections.map((s) => s.id)).toSorted(),
    ).toEqual(GUIDE_SECTIONS.map((s) => s.id).toSorted());
  });

  // guideNav would show a page the table leaves out, only in the wrong place.
  it("name every shipped page once, and no other", () => {
    expect(GUIDE_GROUPS.flatMap((g) => g.pages).toSorted()).toEqual(
      GUIDE_SECTIONS.map((s) => s.id).toSorted(),
    );
  });

  it("drop the AI group, header included, when its pages are hidden", () => {
    expect(guideNav(noAi).map((g) => g.id)).toEqual([
      "start",
      "git",
      "hosting",
      "app",
    ]);
  });

  it("put a page the table doesn't list last in its group", () => {
    const extra = { ...GUIDE_SECTIONS[0], id: "brand-new" };
    const start = guideNav([extra, ...GUIDE_SECTIONS])[0];
    expect(start.sections.map((s) => s.id)).toEqual([
      "getting-started",
      "repositories",
      "explore",
      "my-work",
      "keyboard",
      "brand-new",
    ]);
  });
});

describe("the opening page", () => {
  const origins = Object.keys(ORIGIN_PAGE) as GuideOrigin[];

  it("is the one written here, for every origin", () => {
    expect(ORIGIN_PAGE).toEqual({
      changes: "changes",
      history: "history",
      compare: "branches",
      pulls: "pull-requests",
      issues: "issues",
      projects: "projects",
      discussions: "discussions",
      actions: "actions",
      findings: "findings",
      tags: "releases",
      insights: "insights",
      "code-todos": "code-todos",
      tasks: "tasks",
      agent: "agent",
      welcome: "getting-started",
      settings: "settings",
      explore: "explore",
      mywork: "my-work",
    });
  });

  it.each(origins)("from %s names an existing page", (origin) => {
    const page = GUIDE_SECTIONS.find((s) => s.id === ORIGIN_PAGE[origin]);
    expect(page).toBeDefined();
    expect(page?.ai ?? false).toBe(origin === "agent");
    expect(openingPage(GUIDE_SECTIONS, origin, null)).toBe(page);
  });

  it("is the one last left while it is visible", () => {
    const place = {
      page: "ai",
      heading: "Providers",
      through: 0.4,
      jumped: null,
    };
    expect(openingPage(GUIDE_SECTIONS, "pulls", place).id).toBe("ai");
    expect(openingPage(noAi, "pulls", place).id).toBe("pull-requests");
  });

  it("is the first page when the origin's own is hidden too", () => {
    expect(openingPage(noAi, "agent", null)).toBe(noAi[0]);
  });
});

describe("where the guide was opened from", () => {
  const SCREENS: Record<Exclude<GuideOrigin, RepoTab>, () => void> = {
    welcome: () => undefined,
    settings: () => st().openSettings(),
    explore: () => st().openExplore(),
    mywork: () => st().openMyWork(),
  };
  const tabs = Object.keys(ORIGIN_PAGE).filter(
    (o): o is RepoTab => !(o in SCREENS),
  );
  const inRepo = (repoTab: RepoTab) =>
    useUiStore.setState({
      view: "repo",
      repoPath: "C:/repos/alpha",
      repoName: "alpha",
      repoTab,
    });
  const place = {
    page: "branches",
    heading: "Stash",
    through: 0.25,
    jumped: null,
  };

  it.each(tabs)("the %s tab", (tab) => {
    inRepo(tab);
    st().openHelp();
    expect(st().view).toBe("help");
    expect(st().guideOrigin).toBe(tab);
    expect(st().previousView).toBe("repo");
  });

  it.each(Object.entries(SCREENS))("the %s screen", (origin, show) => {
    show();
    st().openHelp();
    expect(st().guideOrigin).toBe(origin);
    expect(st().previousView).toBe("welcome");
  });

  it("a screen that was itself opened over a repository", () => {
    inRepo("issues");
    st().openSettings();
    st().openHelp();
    expect(st().guideOrigin).toBe("settings");
    expect(st().previousView).toBe("repo");
  });

  it("the same origin keeps the place, another drops it", () => {
    inRepo("history");
    st().openHelp();
    st().setGuidePlace(place);
    st().closeHelp();
    st().openHelp();
    expect(st().guidePlace).toEqual(place);
    st().closeHelp();
    st().setRepoTab("pulls");
    st().openHelp();
    expect(st().guidePlace).toBeNull();
  });

  it("asking for the guide while it shows moves nothing but the epoch", () => {
    inRepo("history");
    st().openHelp();
    st().setGuidePlace(place);
    const { interactionEpoch, ...before } = st();
    st().openHelp();
    const { interactionEpoch: after, ...rest } = st();
    expect(rest).toEqual(before);
    expect(after).toBe(interactionEpoch + 1);
  });

  it("a press while a close is pending opens the guide again", () => {
    inRepo("history");
    st().openHelp();
    st().setGuidePlace(place);
    const pending: (() => void)[] = [];
    Object.assign(document, {
      startViewTransition: (update: () => void) => {
        pending.push(update);
        const settled = Promise.resolve();
        return { ready: settled, finished: settled };
      },
    });
    try {
      st().closeHelp();
      st().openHelp();
      expect(pending).toHaveLength(2);
      for (const update of pending) update();
    } finally {
      Reflect.deleteProperty(document, "startViewTransition");
    }
    expect(st().view).toBe("help");
    expect(st().guidePlace).toEqual(place);
  });

  it("opening another repository keeps the origin and the place", () => {
    inRepo("history");
    st().openHelp();
    st().setGuidePlace(place);
    st().closeHelp();
    st().openRepo({ root: "C:/repos/beta", name: "beta" });
    expect(st().repoPath).toBe("C:/repos/beta");
    expect(st().guideOrigin).toBe("history");
    expect(st().guidePlace).toEqual(place);
  });

  it("a press Settings held is recorded as from Settings once it resumes", () => {
    inRepo("history");
    st().openSettings();
    const held: (() => void)[] = [];
    st().setSettingsLeaveGuard((resume) => held.push(resume));
    st().openHelp();
    expect(st().view).toBe("settings");
    expect(st().guideOrigin).toBe("welcome");
    st().setSettingsLeaveGuard(null);
    expect(held).toHaveLength(1);
    held[0]();
    expect(st().view).toBe("help");
    expect(st().guideOrigin).toBe("settings");
  });

  it("recording a place is no interaction, and an equal one sets nothing", () => {
    const { interactionEpoch } = st();
    st().setGuidePlace(place);
    expect(st().guidePlace).toEqual(place);
    expect(st().interactionEpoch).toBe(interactionEpoch);
    const before = st();
    st().setGuidePlace({ ...place });
    expect(st()).toBe(before);
    const onBlock = (words: string[]) => ({
      ...place,
      jumped: { heading: "Stash", position: 3, text: "a b", words },
    });
    st().setGuidePlace(onBlock(["a", "b"]));
    const held = st();
    expect(held.guidePlace).toEqual(onBlock(["a", "b"]));
    st().setGuidePlace(onBlock(["a", "b"]));
    expect(st()).toBe(held);
    st().setGuidePlace(onBlock(["a"]));
    expect(st().guidePlace).toEqual(onBlock(["a"]));
    st().setGuidePlace(place);
    for (const change of [
      { through: 0 },
      { heading: null },
      { page: "history" },
      { jumped: "Last" },
    ]) {
      const next = { ...place, ...change };
      st().setGuidePlace(next);
      expect(st().guidePlace).toEqual(next);
      st().setGuidePlace(place);
      expect(st().guidePlace).toEqual(place);
    }
  });
});
