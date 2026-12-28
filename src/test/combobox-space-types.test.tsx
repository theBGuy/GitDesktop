// Space types in both vendored search inputs. Base UI spends it, in an empty
// box, on picking the highlighted row; Enter does that here.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  Combobox,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";

const FRUIT = ["apple", "banana"];

const rows = (
  <ComboboxContent>
    <ComboboxList>
      {(name: string) => (
        <ComboboxItem key={name} value={name}>
          {name}
        </ComboboxItem>
      )}
    </ComboboxList>
  </ComboboxContent>
);

/** Opens the list from its input and highlights the first row. */
async function highlightFirst(user: ReturnType<typeof userEvent.setup>) {
  const input = screen.getByRole("combobox", { name: "Fruit" });
  await user.click(input);
  const first = await screen.findByRole("option", { name: "apple" });
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(first).toHaveAttribute("data-highlighted"));
  expect(input).toHaveValue("");
  return input;
}

describe("Space in an empty search box with a row highlighted", () => {
  it("types into the chips input and picks nothing", async () => {
    const onValueChange = vi.fn();
    const user = userEvent.setup();
    render(
      <Combobox items={FRUIT} multiple onValueChange={onValueChange}>
        <ComboboxChips>
          <ComboboxChipsInput aria-label="Fruit" />
        </ComboboxChips>
        {rows}
      </Combobox>,
    );
    const input = await highlightFirst(user);
    await user.keyboard(" ");
    expect(input).toHaveValue(" ");
    expect(onValueChange).not.toHaveBeenCalled();
    expect(input).toHaveAttribute("aria-expanded", "true");
  });

  it("reaches a caller's own handler on the single input, and still types", async () => {
    const onValueChange = vi.fn();
    const keys: string[] = [];
    const user = userEvent.setup();
    render(
      <Combobox items={FRUIT} onValueChange={onValueChange}>
        <ComboboxInput
          aria-label="Fruit"
          onKeyDown={(e) => {
            keys.push(e.key);
          }}
        />
        {rows}
      </Combobox>,
    );
    const input = await highlightFirst(user);
    await user.keyboard(" ");
    expect(keys).toEqual(["ArrowDown", " "]);
    expect(input).toHaveValue(" ");
    expect(onValueChange).not.toHaveBeenCalled();
  });
});
