import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterAll, describe, expect, it } from "vitest";
import { LONG_FORM_MAX_H } from "@/components/long-form-size";
import { MarkdownEditor } from "@/components/markdown-editor";
import {
  EditTitleBodyDialog,
  useEditTitleBody,
} from "@/features/conversations/EditTitleBodyDialog";
import { unmockedCommands } from "./setup";

afterAll(() => expect(unmockedCommands).toEqual([]));

const LONG_FORM_CAP = LONG_FORM_MAX_H;
// CommentComposer's own sizing, the shape every composer passes.
const COMPOSER_CLASS = "max-h-32 min-h-12 resize-y";

function Editor(props: { longForm?: boolean; textareaClassName?: string }) {
  const [value, setValue] = useState("");
  return (
    <MarkdownEditor
      aria-label="Body"
      value={value}
      onChange={setValue}
      {...props}
    />
  );
}

const textarea = () => screen.getByRole("textbox", { name: "Body" });
/** Switches to Preview and returns its pane (empty draft: no Markdown render). */
async function previewPane() {
  await userEvent.click(screen.getByRole("button", { name: "Preview" }));
  const pane = screen.getByText("Nothing to preview").parentElement;
  if (!pane) throw new Error("no preview pane");
  return pane;
}

describe("long-form description editors size to the window", () => {
  it("a long-form editor grows and resizes to the window-relative cap", async () => {
    render(<Editor longForm />);
    expect(textarea()).toHaveClass(
      LONG_FORM_CAP,
      "min-h-24",
      "resize-y",
      "font-mono",
    );
    expect(textarea()).not.toHaveClass("max-h-72");
    const pane = await previewPane();
    expect(pane).toHaveClass(LONG_FORM_CAP, "min-h-24");
    expect(pane).not.toHaveClass("max-h-72");
  });

  it("a caller's own class rides beside the long-form sizing", () => {
    render(<Editor longForm textareaClassName="ph-no-capture" />);
    expect(textarea()).toHaveClass("ph-no-capture", LONG_FORM_CAP, "resize-y");
  });

  it("a composer keeps its own cap and Preview's fixed one", async () => {
    render(<Editor textareaClassName={COMPOSER_CLASS} />);
    expect(textarea()).toHaveClass("max-h-32", "min-h-12", "resize-y");
    expect(textarea()).not.toHaveClass(LONG_FORM_CAP);
    expect(textarea()).not.toHaveClass("font-mono");
    const pane = await previewPane();
    expect(pane).toHaveClass("max-h-72", "min-h-24");
    expect(pane).not.toHaveClass(LONG_FORM_CAP);
  });
});

function DialogHost({
  expose,
}: {
  expose: (edit: ReturnType<typeof useEditTitleBody>) => void;
}) {
  const edit = useEditTitleBody({
    onSave: () => Promise.resolve(),
    successToast: "Issue updated",
  });
  expose(edit);
  return (
    <EditTitleBodyDialog
      form={edit.form}
      open={edit.open}
      onOpenChange={edit.setOpen}
      title="Edit issue"
      description="Updates the issue."
    />
  );
}

describe("the edit dialog matches the create dialogs", () => {
  it("opens as wide as a create dialog, with a long-form description in a scrolling body", () => {
    let edit: ReturnType<typeof useEditTitleBody> | undefined;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DialogHost
          expose={(e) => {
            edit = e;
          }}
        />
      </QueryClientProvider>,
    );
    act(() => edit?.openEdit({ title: "Seven", body: "Before" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveClass("sm:max-w-2xl", "max-h-[85vh]", "flex-col");
    const desc = screen.getByRole("textbox", { name: "Description" });
    expect(desc).toHaveClass(LONG_FORM_CAP, "resize-y", "font-mono");
    // The fields scroll inside the dialog; Save stays outside the scroller.
    const scroller = desc.closest(".overflow-y-auto");
    expect(scroller).not.toBeNull();
    expect(scroller).toContainElement(
      screen.getByRole("textbox", { name: "Title" }),
    );
    expect(scroller).not.toContainElement(
      screen.getByRole("button", { name: "Save" }),
    );
  });
});
