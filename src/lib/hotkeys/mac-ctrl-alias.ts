import { isMac } from "./binding";

/**
 * Whether a press is the macOS Ctrl alias of a `mod` chord: Ctrl held without
 * Cmd. On macOS the registry's `mod` also accepts Ctrl, and in a text field
 * Ctrl+F is the text system's forward-character key.
 */
export function isMacCtrlAlias(e: {
  ctrlKey: boolean;
  metaKey: boolean;
}): boolean {
  return isMac && e.ctrlKey && !e.metaKey;
}
