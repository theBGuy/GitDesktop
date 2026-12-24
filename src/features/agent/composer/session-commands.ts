// The `/commands` that GitDesktop carries out itself, in place of sending them.
import { findCommand, type SlashCommand } from "@/lib/ai/slash";

/** Which box takes commands: a session's, or the one that starts one. Null = none does: a
 *  side chat's, and one that holds a queued message. */
export type Box = "session" | "new" | null;

export type SessionAction = "side" | "goal";

const SESSION_COMMANDS: (SlashCommand & {
  action: SessionAction;
  where: "session" | "both";
})[] = [
  {
    name: "side",
    kind: "command",
    source: "builtin",
    argumentHint: "[question]",
    description: "Ask on the side while the session goes on",
    prompt: "",
    action: "side",
    where: "session",
  },
  {
    name: "goal",
    kind: "command",
    source: "builtin",
    argumentHint: "[what has to be true]",
    description: "Keep going until this is met",
    prompt: "",
    action: "goal",
    where: "both",
  },
];

/** `commands` with those of `box` over them. Only a command the user wrote takes a name
 *  from one: a repository can bring a skill of any name. */
export function withOwn(commands: SlashCommand[], box: Box): SlashCommand[] {
  if (box === null) return commands;
  const own = SESSION_COMMANDS.filter(
    ({ name, where }) =>
      (where === "both" || where === box) &&
      findCommand(commands, name)?.source !== "custom",
  );
  return [
    ...own,
    ...commands.filter(({ name }) => findCommand(own, name) === undefined),
  ];
}
