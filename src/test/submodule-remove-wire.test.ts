import { beforeEach, describe, expect, it, vi } from "vitest";
import { gitSubmoduleRemove } from "@/lib/git/api/submodules";
import { invoke } from "@/lib/tauri/invoke";

vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));

const REMOVE_COMMAND = "git_submodule_remove";

beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

describe("the submodule remove's wire payload", () => {
  it("sends every argument under the key the backend command reads", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    await gitSubmoduleRemove("C:/repos/demo", "libs/x", true, false, true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(REMOVE_COMMAND, {
      repoPath: "C:/repos/demo",
      path: "libs/x",
      force: true,
      deleteModuleData: false,
      deleteEmbeddedRepo: true,
    });
  });
});
