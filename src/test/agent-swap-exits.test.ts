// A plan or a report that leaves the app takes no folder of this computer along.
import { expect, it } from "vitest";
import type { Item } from "@/features/agent/contract";
import {
  planIssue,
  planText,
  reportText,
} from "@/features/agent/conversation/artifact";
import { turn } from "./fixtures/agent/session-turns";
import { snapshot } from "./fixtures/agent/sessions";

const MARKDOWN =
  "Change [the cart](file:///C:/Users/sam/shop/cart.ts#L5) and [the docs](https://example.com/docs).";
const CLEAN = "Change the cart:5 and [the docs](https://example.com/docs).";

const sessionWith = (type: "plan" | "report") => ({
  record: snapshot("s").record,
  turns: [
    turn("t1", [
      {
        type,
        id: "x",
        title: "Round once",
        markdown: MARKDOWN,
        state: "ready",
        missingPaths: [],
      } as unknown as Item,
    ]),
  ],
});

it("cleans the plan that is copied or becomes an issue", () => {
  expect(planText(sessionWith("plan"))).toBe(`# Round once\n\n${CLEAN}`);
  expect(planIssue(sessionWith("plan"))).toEqual({
    title: "Round once",
    body: CLEAN,
  });
  expect(planIssue({ ...sessionWith("plan"), turns: [] })).toBeNull();
});

it("cleans the report that is copied or saved", () => {
  expect(reportText(sessionWith("report"))).toBe(`# Round once\n\n${CLEAN}`);
});
