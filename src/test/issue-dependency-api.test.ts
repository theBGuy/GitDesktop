import { expect, it } from "vitest";
import { ghIssueSetDependency } from "@/lib/git/api";
import { installTransport } from "@/lib/transport";

// The backend takes `targetUrl` as an optional argument, so under any other key it
// reads as "no url" and the write reaches this repository's issue of that number.
it.each(["https://github.com/octo/lib/issues/12", null])(
  "a dependency write hands the backend its target's url: %s",
  async (targetUrl) => {
    const calls: [string, unknown][] = [];
    installTransport({
      invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
        calls.push([cmd, args]);
        return undefined as T;
      },
    });
    await ghIssueSetDependency(
      "C:/repos/app",
      3,
      "blocked_by",
      12,
      targetUrl,
      false,
      "upstream",
    );
    expect(calls).toEqual([
      [
        "gh_issue_set_dependency",
        {
          repoPath: "C:/repos/app",
          number: 3,
          relation: "blocked_by",
          target: 12,
          targetUrl,
          add: false,
          lens: "upstream",
        },
      ],
    ]);
  },
);
