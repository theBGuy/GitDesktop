// Two GitDesktop windows that write one repository's new-session draft.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachment } from "./fixtures/agent/sessions";
import {
  callsOf,
  loadList,
  type Page,
  unloadPage,
} from "./fixtures/agent/store-harness";
import { OTHER_REPO, REPO, summary } from "./fixtures/agent/summaries";

vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);

const NEW = `new:${REPO}`;

beforeEach(async () => {
  // It writes as it goes.
  await unloadPage();
  localStorage.clear();
});
afterEach(() => void vi.useRealTimers());

/** Two pages over one storage. The first one's window listeners are gone, so what the
 *  second one does on `focus` is all a test can ask of either. */
async function openWindows() {
  const a = await loadList([summary("s")]);
  const b = await loadList([summary("s")]);
  vi.useFakeTimers();
  return { a, b };
}
const saved = () => vi.advanceTimersByTime(500);
const write = (page: Page, text: string) => {
  page.get().setDraft(NEW, { text });
  saved();
};
const focusB = () => void window.dispatchEvent(new Event("focus"));
const held = (page: Page) => {
  const draft = page.get().drafts[NEW];
  return draft && [draft.text, (draft.unsent ?? []).map(({ text }) => text)];
};
/** What a window that opens now finds. */
async function reopened() {
  vi.useRealTimers();
  return held(await loadList([summary("s")]));
}

describe("a new-session draft another window saved", () => {
  it("becomes an unsent row before this one is written over it", async () => {
    const { a, b } = await openWindows();
    b.get().setDraft(NEW, { start: { access: "plan" } });
    saved();
    write(a, "A long prompt");
    focusB();
    expect(held(b)).toEqual(["", []]);
    write(b, "Another prompt");
    expect(held(b)).toEqual(["Another prompt", ["A long prompt"]]);
    expect(b.get().drafts[NEW]).toMatchObject({
      start: { access: "plan" },
      unsent: [{ why: "otherWindow" }],
    });
    expect(await reopened()).toEqual(["Another prompt", ["A long prompt"]]);
  });

  it("brings its files along", async () => {
    const { a, b } = await openWindows();
    a.get().setDraft(NEW, { text: "Look", attachments: [attachment("shot")] });
    saved();
    write(b, "Mine");
    expect(b.get().drafts[NEW].unsent).toMatchObject([
      {
        attachments: [attachment("shot")],
        draftId: a.get().drafts[NEW].id,
      },
    ]);
  });

  it("stays one row, however often the windows take turns", async () => {
    const { a, b } = await openWindows();
    write(a, "One");
    write(b, "Two");
    const [row] = b.get().drafts[NEW].unsent ?? [];
    write(a, "One, longer");
    write(b, "Two, longer");
    write(a, "One, longer still");
    write(b, "Two, longer still");
    expect(held(a)).toEqual(["One, longer still", ["Two, longer"]]);
    expect(held(b)).toEqual(["Two, longer still", ["One, longer still"]]);
    expect(b.get().drafts[NEW].unsent?.[0].id).toBe(row.id);
  });

  it("isn't deleted by a start here", async () => {
    const { a, b } = await openWindows();
    b.get().setDraft(NEW, { text: "Go" });
    saved();
    write(a, "Still thinking");
    b.takeDraft(NEW);
    saved();
    expect(held(b)).toEqual(["", ["Still thinking"]]);
    expect(await reopened()).toEqual(["", ["Still thinking"]]);
  });

  it("goes here once it was sent there", async () => {
    const { a, b } = await openWindows();
    write(a, "One");
    write(b, "Two");
    a.takeDraft(NEW);
    saved();
    expect(held(a)).toEqual(["", ["Two"]]);
    focusB();
    expect(held(b)).toEqual(["Two", []]);
    b.takeDraft(NEW);
    saved();
    expect(localStorage.length).toBe(0);
  });

  describe("whose window was loaded again since", () => {
    /** The first window anew, over what is stored. */
    const again = async () => {
      vi.useRealTimers();
      const page = await loadList([summary("s")]);
      vi.useFakeTimers();
      return page;
    };
    /** Something of its draft stays, so its entry does. */
    const pickAccess = (page: Page) =>
      page.get().setDraft(NEW, { start: { access: "plan" } });

    it("goes once its text was sent from above the box there", async () => {
      const { a, b } = await openWindows();
      write(a, "One");
      write(b, "Two");
      const c = await again();
      expect(held(c)).toEqual(["Two", ["One"]]);
      pickAccess(c);
      c.takeUnsent(NEW, c.get().drafts[NEW].unsent?.[0].id ?? "");
      saved();
      write(b, "Two, longer");
      expect(held(b)).toEqual(["Two, longer", ["Two"]]);
    });

    it("goes once its text was sent from the box there", async () => {
      const { a, b } = await openWindows();
      write(b, "Two");
      write(a, "One");
      const c = await again();
      expect(held(c)?.[0]).toBe("One");
      write(b, "Two, longer");
      expect(held(b)).toEqual(["Two, longer", ["One"]]);
      pickAccess(c);
      c.takeDraft(NEW);
      saved();
      expect(held(c)?.[1]).not.toContain("One");
      write(b, "Two, longer still");
      expect(held(b)?.[1]).not.toContain("One");
    });
  });

  it("goes with an entry that was deleted, and isn't written back", async () => {
    const { a, b } = await openWindows();
    write(a, "One");
    write(b, "Two");
    b.takeDraft(NEW);
    saved();
    expect(held(b)).toEqual(["", ["One"]]);
    a.takeDraft(NEW);
    saved();
    expect(localStorage.length).toBe(0);
    window.dispatchEvent(new Event("pagehide"));
    expect(localStorage.length).toBe(0);
    focusB();
    expect(held(b)).toBeUndefined();
  });

  describe("a text above the box that both windows show", () => {
    const row = (id: string, text: string) => ({
      id,
      draftId: "d",
      why: "failed" as const,
      text,
      attachments: [],
      comments: [],
      context: [],
    });
    /** Both hold the rows, and each its own box. */
    async function share(...texts: string[]) {
      const [json] = [
        { id: "d", text: "", unsent: texts.map((t) => row(t, t)) },
      ];
      localStorage.setItem(
        `gd-agent-draft:${NEW}`,
        JSON.stringify({ at: Date.now(), draft: json }),
      );
      return openWindows();
    }

    it("stays away once it was taken off in one of them", async () => {
      const { a, b } = await share("Keep", "Drop");
      a.takeUnsent(NEW, "Drop");
      saved();
      write(b, "Mine");
      expect(held(b)).toEqual(["Mine", ["Keep"]]);
      write(a, "Yours");
      expect(held(a)).toEqual(["Yours", ["Mine", "Keep"]]);
    });

    it("isn't brought back by a write from the other one", async () => {
      const { a, b } = await share("Keep", "Drop");
      write(b, "Mine");
      a.takeUnsent(NEW, "Drop");
      saved();
      expect(held(a)).toEqual(["", ["Mine", "Keep"]]);
    });

    it("goes with the last one", async () => {
      const { a, b } = await share("Drop");
      a.takeUnsent(NEW, "Drop");
      saved();
      expect(localStorage.length).toBe(0);
      write(b, "Mine");
      expect(held(b)).toEqual(["Mine", []]);
    });
  });

  it("makes no row when both hold the same", async () => {
    const { a, b } = await openWindows();
    write(a, "Same");
    b.get().setDraft(NEW, { text: "Same", start: { access: "plan" } });
    saved();
    expect(held(b)).toEqual(["Same", []]);
  });

  it("comes along with a repository that moves", async () => {
    const { a, b } = await openWindows();
    write(b, "Here");
    write(a, "There");
    void b.relocateRepo(REPO, OTHER_REPO);
    expect(callsOf("relocateSessions")).toHaveLength(1);
    const moved = b.get().drafts[`new:${OTHER_REPO}`];
    expect([moved.text, moved.unsent?.map(({ text }) => text)]).toEqual([
      "Here",
      ["There"],
    ]);
  });
});
