import type { DraftKey } from "@/features/agent/store";
import { useBoxState } from "./pending";

/** What a message still waits for before it can go. */
export function useBoxHold(key: DraftKey): string | null {
  const { files, references } = useBoxState(key);
  if (files.length > 0) return "Wait until the files are attached.";
  const [first] = references;
  return first
    ? `Wait until ${first.label} is ${first.fetches ? "fetched" : "read"}.`
    : null;
}
