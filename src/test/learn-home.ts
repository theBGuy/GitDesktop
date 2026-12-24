import { onTestFinished, vi } from "vitest";
import { loadHomeFolder } from "@/lib/ai/own-folders";

/** Starts the read of the home folder, answered by `answer`. */
function load(answer: () => Promise<string>): Promise<void> {
  vi.stubGlobal("isTauri", true);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke: answer });
  try {
    return loadHomeFolder();
  } finally {
    vi.unstubAllGlobals();
  }
}

/** Tells the app the user's home folder now, as its start does, for this test only. */
export async function learnHome(folder: string): Promise<void> {
  onTestFinished(() => load(async () => ""));
  await load(async () => folder);
}

/** An app start that is still reading the home folder, for this test only. */
export async function holdHome() {
  await learnHome("");
  let resolve!: (folder: string) => void;
  let reject!: (reason: Error) => void;
  const read = load(
    () =>
      new Promise<string>((...settle) => {
        [resolve, reject] = settle;
      }),
  );
  return {
    known: (folder: string) => {
      resolve(folder);
      return read;
    },
    fail: () => {
      reject(new Error("no home"));
      return read;
    },
  };
}

/** Long enough for everything that isn't held to have happened. */
export async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}
