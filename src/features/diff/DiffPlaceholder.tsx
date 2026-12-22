import { FileIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

export function DiffPlaceholder({
  message,
  // Defaults to a file glyph (the diff cases, where a file is the subject); the
  // detail panes pass their own icon so "Select a pull request" etc. reads in
  // that tab's own vocabulary instead of a generic document.
  icon: Icon = FileIcon,
  // Optional affordance rendered under the message (e.g. a Retry button) so an
  // error state isn't a dead end.
  action,
}: {
  message: string;
  icon?: typeof FileIcon;
  action?: ReactNode;
}) {
  // Auto margins center the content while it fits and fall to zero when it
  // doesn't, so a tall message grows downward instead of over what sits above
  // (the `safe` alignment keyword would do this, but WKWebView drops it). The
  // root scrolls what doesn't fit, so a long error keeps its Retry reachable.
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto text-muted-foreground">
      <div className="m-auto flex flex-col items-center gap-2">
        <Icon className="size-8" />
        <p className="text-xs">{message}</p>
        {action}
      </div>
    </div>
  );
}
