import { vi } from "vitest";
import type { FolderRelease } from "@/features/terminal/session-shells";

type Handle = {
  folder: string;
  forget: ReturnType<typeof vi.fn>;
  done: ReturnType<typeof vi.fn>;
};

/** What every handle's `forget` calls with its folder, so a test's forget
 *  assertions and order logs keep naming the folder. */
export const forgetSpy = vi.fn(async (_folder: string) => undefined);

/** Every handle `releaseHandle` gave out since the last reset, oldest first. */
export const releaseHandles: Handle[] = [];

function handle(folder: string, into: Handle[]): FolderRelease {
  const h = {
    folder,
    forget: vi.fn(async () => {
      await forgetSpy(folder);
    }),
    done: vi.fn(),
  };
  into.push(h);
  return h;
}

/** A release handle for a test that mocks session-shells' `releaseFolder`;
 *  both halves are spies. */
export function releaseHandle(folder: string): FolderRelease {
  return handle(folder, releaseHandles);
}
