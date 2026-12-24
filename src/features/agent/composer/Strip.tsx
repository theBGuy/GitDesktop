import type { ReactNode } from "react";

/** A line above the box about the session, with what can be done about it. */
export function Strip({
  id,
  children,
  action,
}: {
  id?: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 bg-muted/40 px-2.5 py-1 text-[11px]">
      <p id={id} className="min-w-0 flex-1 basis-48 text-pretty">
        {children}
      </p>
      {action}
    </div>
  );
}
