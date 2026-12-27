// Two keys in the app's right-click menus: Tab closes the menu, and the left
// arrow closes only a submenu, never the menu it opened from.
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";

const onCopy = vi.fn();
const onEditor = vi.fn();

/** Base UI moves focus into a menu a frame after it opened. */
const focusSettled = (menu: HTMLElement) =>
  waitFor(() =>
    expect(menu).toContainElement(document.activeElement as HTMLElement),
  );

/** Time for a close that should not happen to show. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 50)));

async function openMenu() {
  render(
    <ContextMenu>
      <ContextMenuTrigger render={<button type="button" />}>
        Row
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onClick={onCopy}>Copy path</ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>Open in</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuItem onClick={onEditor}>Editor</ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
      </ContextMenuContent>
    </ContextMenu>,
  );
  const user = userEvent.setup();
  fireEvent.contextMenu(screen.getByRole("button", { name: "Row" }));
  const menu = await screen.findByRole("menu");
  await focusSettled(menu);
  return { user, menu };
}

beforeEach(() => {
  onCopy.mockClear();
  onEditor.mockClear();
});

describe("a key pressed in a right-click menu", () => {
  it("closes the menu on Tab and runs nothing", async () => {
    const { user, menu } = await openMenu();
    await user.keyboard("{Tab}");
    await waitFor(() =>
      expect(menu, "Tab closes the menu").not.toBeInTheDocument(),
    );
    expect(onCopy).not.toHaveBeenCalled();
    expect(onEditor).not.toHaveBeenCalled();
  });

  it("closes only the submenu on the left arrow", async () => {
    const { user, menu } = await openMenu();
    await user.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Copy path" })).toHaveFocus(),
    );
    await user.keyboard("{ArrowDown}");
    const subTrigger = screen.getByRole("menuitem", { name: "Open in" });
    await waitFor(() => expect(subTrigger).toHaveFocus());

    await user.keyboard("{ArrowRight}");
    const editor = await screen.findByRole("menuitem", { name: "Editor" });
    const submenu = editor.closest<HTMLElement>('[role="menu"]');
    if (!submenu) throw new Error("the submenu's item is in no menu");
    expect(submenu).not.toBe(menu);
    await focusSettled(submenu);

    await user.keyboard("{ArrowLeft}");
    await waitFor(() =>
      expect(submenu, "the first left arrow").not.toBeInTheDocument(),
    );
    await waitFor(() => expect(subTrigger).toHaveFocus());
    expect(menu, "the first left arrow").toBeInTheDocument();

    await user.keyboard("{ArrowLeft}");
    await settle();
    expect(menu, "the second left arrow").toBeInTheDocument();
    expect(menu).not.toHaveAttribute("data-closed");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    expect(onCopy).not.toHaveBeenCalled();
    expect(onEditor).not.toHaveBeenCalled();
  });
});
