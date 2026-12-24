import { useQueries } from "@tanstack/react-query";
import { InfoNote } from "@/components/info-note";
import { Button } from "@/components/ui/button";
import { NO_COMMIT, useNoCommit } from "@/features/agent/composer/no-commit";
import { isolationOf } from "@/features/agent/composer/start-choices";
import { mergePicks } from "@/features/agent/composer/use-start";
import { newDraftKey, useAgentStore, useDraft } from "@/features/agent/store";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { type AgentKind, detectAgentCli, kindProvider } from "@/lib/ai/agent";
import { useSettings } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";

const KINDS: AgentKind[] = [
  "claude",
  "codex",
  "copilot",
  "opencode",
  "antigravity",
];
const NAMES = KINDS.map((kind) => AGENT_LABEL[kind]);
const NO_AGENT = `No agent was found on this computer. Install ${NAMES.slice(0, -1).join(", ")} or ${NAMES.at(-1)} to start a session.`;

/** True only once every agent was looked for and none is there. */
function useNoAgent(enabled: boolean): boolean {
  const { data: settings } = useSettings();
  return useQueries({
    queries: KINDS.map((kind) => {
      const provider = kindProvider(kind);
      const path =
        settings?.ai.provider === provider ? settings.ai.cliPath : undefined;
      return {
        // Shared with Settings, which looks for the one it shows.
        queryKey: ["agent-detect", provider, path ?? ""],
        queryFn: () => detectAgentCli(kind, path),
        enabled: enabled && settings !== undefined,
        staleTime: 60_000,
        // A local look, so it runs offline too.
        networkMode: "always" as const,
      };
    }),
    combine: (answers) => answers.every(({ data }) => data?.found === false),
  });
}

/** What stands in the way of a first session here, above the composer, which stays
 *  usable. Each is said only after a read that answered so. */
export function StartNotes({ repoPath }: { repoPath: string }) {
  const key = newDraftKey(repoPath);
  const { start } = useDraft(key);
  const openSettings = useUiStore((s) => s.openSettings);
  const { data: settings } = useSettings();
  // A container brings its own agents.
  const isolation =
    settings?.agentIsolation === "container" ? "container" : "host";
  const onHost = isolationOf(start ?? {}, isolation) !== "container";
  const noAgent = useNoAgent(onHost) && onHost;
  const noCommit = useNoCommit(repoPath, start ?? {});
  return (
    <>
      {noAgent && (
        <InfoNote
          action={
            <Button
              size="xs"
              variant="outline"
              className="text-foreground"
              onClick={() => openSettings("ai")}
            >
              Open Settings
            </Button>
          }
        >
          {NO_AGENT}
        </InfoNote>
      )}
      {noCommit && (
        <InfoNote
          action={
            <Button
              size="xs"
              variant="outline"
              className="text-foreground"
              onClick={() =>
                useAgentStore.getState().setDraft(key, (draft) => ({
                  // Several agents can't share one folder.
                  start: mergePicks(draft.start, {
                    workspace: { mode: "checkout" },
                    compareWith: undefined,
                  }),
                }))
              }
            >
              Use the current checkout
            </Button>
          }
        >
          {NO_COMMIT}
        </InfoNote>
      )}
    </>
  );
}
