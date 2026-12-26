// The mention list closes when the page scrolls under its caret anchor, but not
// for the find mirror behind the textarea: the two scroll together, and the
// textarea's own scroll event re-places the list.
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MarkdownEditor } from "@/components/markdown-editor";
import type { MentionSource } from "@/features/conversations/useMentionCandidates";
import { FIND_MIRROR_ATTR } from "@/features/find/find-dom";
import { unmockedCommands } from "./setup";

const MENTIONS: MentionSource = {
  triggers: ["@"],
  ghHost: null,
  prNoun: "pull request",
  onActive: vi.fn(),
  query: () => ({
    items: [{ key: "u:mona", insert: "mona", label: "mona" }],
    loading: false,
    isError: false,
  }),
};

beforeEach(() => {
  // jsdom has no layout: the list scrolls its marked row.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function Editor({ name }: { name: string }) {
  const [value, setValue] = useState("");
  return (
    <div data-testid={`${name} scroller`}>
      <MarkdownEditor
        aria-label={name}
        value={value}
        onChange={setValue}
        mentions={MENTIONS}
        searchable
      />
    </div>
  );
}

const box = (name: string) => screen.getByRole("textbox", { name });
const mirror = (name: string) => {
  const el = box(name).previousElementSibling;
  if (!el?.hasAttribute(FIND_MIRROR_ATTR)) throw new Error("no mirror");
  return el;
};
const list = () => screen.queryByRole("listbox");

async function openList() {
  render(
    <>
      <Editor name="Notes" />
      <Editor name="Other" />
    </>,
  );
  await userEvent.type(box("Notes"), "@mo");
  // React listens for the window's scrolls from an effect of that commit.
  await act(() => Promise.resolve());
  expect(list()).not.toBeNull();
}

describe("the mention list over a searchable editor", () => {
  it("stays open while the textarea and its mirror scroll", async () => {
    await openList();
    fireEvent.scroll(box("Notes"));
    expect(list()).not.toBeNull();
    fireEvent.scroll(mirror("Notes"));
    expect(list()).not.toBeNull();
  });

  it.each([
    ["the scroller around it", () => screen.getByTestId("Notes scroller")],
    ["another editor's mirror", () => mirror("Other")],
    ["the page", () => document],
  ])("closes when %s scrolls", async (_, target) => {
    await openList();
    fireEvent.scroll(target());
    expect(list()).toBeNull();
  });
});
