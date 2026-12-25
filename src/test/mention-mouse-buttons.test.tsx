// Only a click picks a name from the list: the side buttons go back and forward.
import "./fixtures/agent/composer-mocks";
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import {
  box,
  drawComposer,
  flush,
  resetComposer,
} from "./fixtures/agent/composer-harness";

beforeEach(resetComposer);

it("takes a row for the main button only, and keeps the caret for all", async () => {
  const { user } = await drawComposer();
  await user.type(box(), "@week");
  const row = await screen.findByRole("option", { name: /weekly/ });
  for (const button of [1, 2, 3, 4]) {
    expect(fireEvent.mouseDown(row, { button })).toBe(false);
    expect(box()).toHaveValue("@week");
  }
  fireEvent.mouseDown(row);
  await act(flush);
  expect(box().value).toContain("weekly");
});
