import { onTestFinished, vi } from "vitest";
import { loadHomeFolder } from "@/lib/ai/own-folders";

async function load(folder: string) {
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: async () => folder });
  try {
    await loadHomeFolder();
  } finally {
    vi.unstubAllGlobals();
  }
}

/** Tells the app the user's home folder now, as its start does, for this test only. */
export async function learnHome(folder: string): Promise<void> {
  onTestFinished(() => load(""));
  await load(folder);
}
