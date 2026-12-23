import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAiClient } from "@/lib/ai/client";
import { distillOwnComments } from "@/lib/ai/own-distill";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { holdHome, settled } from "./learn-home";

vi.mock("@/lib/ai/client", () => ({ createAiClient: vi.fn() }));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: vi.fn(async (path: string) => path),
}));
vi.mock("@/lib/settings/api", () => ({
  loadSettings: async () => DEFAULT_SETTINGS,
}));

/** The model answers `chunks`. Returns its stream, to count the requests. */
function answerWith(...chunks: string[]) {
  const stream = vi.fn(async function* () {
    yield* chunks;
  });
  vi.mocked(createAiClient).mockResolvedValue({
    stream,
  } as unknown as Awaited<ReturnType<typeof createAiClient>>);
  return stream;
}

const distill = (signal?: AbortSignal) =>
  distillOwnComments({
    blocks: ["- fixed"],
    repoPath: "C:/Work/shop",
    signal,
  });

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

  it("asks the model once the user's folders are known", async () => {
    const home = await holdHome();
    const stream = answerWith("- C:/Users/jo/a.ts: open");
    const ledger = distill();
    await settled();
    expect(stream).not.toHaveBeenCalled();
    await home.known("C:/Users/jo");
    expect(await ledger).toBe("- ~/a.ts: open");
  });

  it("runs as before when neither lookup answers", async () => {
    const home = await holdHome();
    vi.mocked(repoIdentityStrict).mockRejectedValueOnce(new Error("no git"));
    answerWith("- C:/Users/jo/a.ts: open");
    const ledger = distill();
    await home.fail();
    expect(await ledger).toBe("- C:/Users/jo/a.ts: open");
  });

  it("asks nothing when it is stopped before that", async () => {
    const home = await holdHome();
    const stream = answerWith("- a: open");
    const abort = new AbortController();
    const ledger = distill(abort.signal);
    const refused = expect(ledger).rejects.toThrow();
    await settled();
    abort.abort();
    await home.known("C:/Users/jo");
    await refused;
    expect(stream).not.toHaveBeenCalled();
  });

  it("returns null for a blank answer", async () => {
    answerWith(" \n", "\n");
    expect(await distill()).toBeNull();
  });
});
