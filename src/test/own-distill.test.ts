import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAiClient } from "@/lib/ai/client";
import { distillOwnComments } from "@/lib/ai/own-distill";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

vi.mock("@/lib/ai/client", () => ({ createAiClient: vi.fn() }));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => DEFAULT_SETTINGS,
}));

/** The model answers `chunks`. */
const answerWith = (...chunks: string[]) =>
  vi.mocked(createAiClient).mockResolvedValue({
    async *stream() {
      yield* chunks;
    },
  } as unknown as Awaited<ReturnType<typeof createAiClient>>);

const distill = () =>
  distillOwnComments({ blocks: ["- fixed"], repoPath: "C:/Work/shop" });

beforeEach(() => vi.mocked(createAiClient).mockReset());

describe("distillOwnComments", () => {
  it("returns a ledger without the user's folders", async () => {
    answerWith(
      "\n- [cart](C:/Work/shop/src/cart.ts#L5): fixed in `abc`\n- `C:/Wo",
      "rk/shop/src/b.ts` leaks: open\n",
    );
    expect(await distill()).toBe(
      "- cart:5: fixed in `abc`\n- `src/b.ts` leaks: open",
    );
  });

  it("returns null for a blank answer", async () => {
    answerWith(" \n", "\n");
    expect(await distill()).toBeNull();
  });
});
