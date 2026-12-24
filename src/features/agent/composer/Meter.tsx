import type { Context } from "@/features/agent/contract";

/** How much of the conversation the agent can still keep in mind. */
export function ContextMeter({ context }: { context: Context | undefined }) {
  if (!context || context.window <= 0) return null;
  const percent = Math.min(
    100,
    Math.round((context.used / context.window) * 100),
  );
  const sentence = `${percent}% of the agent's memory for this conversation is used.`;
  return (
    <span
      title={sentence}
      className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground"
    >
      <span className="sr-only">{sentence}</span>
      <span aria-hidden className="block h-1 w-10 bg-muted">
        <span
          className="block h-1 bg-muted-foreground"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span aria-hidden>{percent}%</span>
    </span>
  );
}
