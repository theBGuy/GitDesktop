// When an editor that focuses itself takes focus: as it opens, wherever focus
// was, and at a later show of its tab only when nothing else has it.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, StrictMode, useLayoutEffect, useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/markdown-editor";
import { CommentEditor } from "@/features/conversations/CommentEditor";
import { TabPanel } from "@/features/repository/TabPanel";
import { focusIsLost } from "@/lib/focus-lost";
import { dropFocus } from "./drop-focus";

Element.prototype.scrollIntoView = vi.fn();

const EDITORS: Record<string, () => ReactNode> = {
  "a new comment's box": () => (
    <MarkdownEditor
      aria-label="Body"
      value="typed"
      onChange={() => undefined}
      autoFocus
    />
  ),
  "a comment's edit": () => (
    <CommentEditor
      ariaLabel="Body"
      value="typed"
      original="typed"
      onChange={() => undefined}
      onSubmit={() => undefined}
      onCancel={() => undefined}
      canSubmit
    />
  ),
};

/** A detail view's focus host, which takes lost focus as its tab shows. */
function View({ children }: { children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (focusIsLost()) host.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div ref={host} tabIndex={-1} data-testid="view">
      {children}
    </div>
  );
}

const box = () => screen.getByRole("textbox", { name: "Body" });
const elsewhere = () => screen.getByRole("button", { name: "elsewhere" });
/** Past the frame an edit waits before it takes focus. */
const frames = () =>
  act(
    () =>
      new Promise<void>((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => r())),
      ),
  );

const client = new QueryClient();
const tree = (editor: ReactNode, active = true) => (
  <StrictMode>
    <QueryClientProvider client={client}>
      <button type="button">elsewhere</button>
      <TabPanel active={active}>
        <View>{editor}</View>
      </TabPanel>
    </QueryClientProvider>
  </StrictMode>
);

/** Opened with focus on another control, as a closing menu's trigger has it. */
async function open(editor: ReactNode) {
  const { rerender } = render(tree(null));
  act(() => elsewhere().focus());
  rerender(tree(editor));
  await frames();
  return (active: boolean) => rerender(tree(editor, active));
}

describe.each(Object.entries(EDITORS))("%s", (_, editor) => {
  it("takes focus as it opens, wherever it was", async () => {
    await open(editor());
    expect(box()).toHaveFocus();
  });

  it("leaves focus where the user has it when its tab shows again", async () => {
    const show = await open(editor());
    show(false);
    act(() => elsewhere().focus());
    show(true);
    await frames();
    expect(elsewhere()).toHaveFocus();
  });

  it("takes lost focus when its tab shows again, ahead of the view's own landing", async () => {
    const show = await open(editor());
    show(false);
    dropFocus();
    show(true);
    await frames();
    expect(box()).toHaveFocus();
  });
});

it("a box left in Preview takes no focus at the show, nor at a later one in Write while focus is elsewhere", async () => {
  const show = await open(EDITORS["a new comment's box"]());
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  show(false);
  dropFocus();
  show(true);
  await frames();
  expect(screen.getByTestId("view")).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Write" }));
  show(false);
  act(() => elsewhere().focus());
  show(true);
  await frames();
  expect(elsewhere()).toHaveFocus();
});
