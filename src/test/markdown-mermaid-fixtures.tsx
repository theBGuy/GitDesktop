import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";
import { MERMAID_SETTLE_MS } from "@/components/markdown/markdown-mermaid";

/** The theme and hued tokens as App.css declares them, per theme block. */
export const PALETTE_CSS = `
:root {
  --background: oklch(1 0 0);
  --card: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --muted: oklch(0.97 0 0);
  --muted-foreground: oklch(0.516 0 0);
  --border: oklch(0.922 0 0);
  --primary: oklch(0.48 0.1 175);
  --destructive: oklch(0.577 0.245 27.325);
  --success: oklch(0.55 0.13 150);
  --warning: oklch(0.52 0.118 62);
  --info: oklch(0.52 0.16 250);
  --merged: oklch(0.53 0.2 300);
}
.dark {
  --background: oklch(0.145 0 0);
  --card: oklch(0.205 0 0);
  --foreground: oklch(0.985 0 0);
  --muted: oklch(0.269 0 0);
  --muted-foreground: oklch(0.715 0 0);
  --border: oklch(1 0 0 / 10%);
  --primary: oklch(0.82 0.11 175);
  --destructive: oklch(0.704 0.191 22.216);
  --success: oklch(0.8 0.17 150);
  --warning: oklch(0.83 0.15 75);
  --info: oklch(0.72 0.15 250);
  --merged: oklch(0.75 0.16 305);
}
.dark.slate {
  --background: oklch(0.245 0.015 257);
  --card: oklch(0.285 0.015 257);
  --foreground: oklch(0.877 0.014 258);
  --muted: oklch(0.33 0.016 257);
  --muted-foreground: oklch(0.69 0.02 255);
  --primary: oklch(0.8 0.095 175);
  --success: oklch(0.78 0.13 150);
  --warning: oklch(0.8 0.12 75);
  --info: oklch(0.72 0.115 250);
  --merged: oklch(0.74 0.125 305);
  --destructive: oklch(0.7 0.155 22);
}
`;

/** Declares the theme tokens in the test document; returns the remover. */
export function installPalette(): () => void {
  const style = document.createElement("style");
  style.textContent = PALETTE_CSS;
  document.head.append(style);
  return () => style.remove();
}

/** Mermaid's output shape: an HTML serialization with a `>` selector, an
 *  unclosed-looking `path` and a non-breaking space entity. */
export const MERMAID_SVG =
  '<svg id="mx" width="100%" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" style="max-width: 123.5px;" viewBox="-8 -8 123.5 70"><style>#mx .node>rect{fill:#fff}</style><g><path d="M0,0L10,10"></path><text>A&nbsp;B</text></g></svg>';

/** Still a valid diagram, carrying what must never run. */
export const HOSTILE_SVG =
  '<svg id="mh" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60" onload="window.__hostile = 1"><script>window.__hostile = 2</script><g><foreignObject width="10" height="10"><img src="x" onerror="window.__hostile = 3"></foreignObject><rect width="5" height="5"></rect></g></svg>';

/** A one-line flowchart unique to `name`. */
export const flowchart = (name: string) => `graph TD\n  ${name} --> B`;
export const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\``;

/** Wraps `ui` in the query client Markdown reads. */
export function renderWithClient(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
  return {
    ...view,
    rerender: (next: ReactNode) =>
      view.rerender(
        <QueryClientProvider client={client}>{next}</QueryClientProvider>,
      ),
  };
}

/** Drains promises and runs zero-delay tasks. */
export const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
/** Runs out a body's quiet period, then drains what it started. */
export const settle = async () => {
  await act(() => vi.advanceTimersByTimeAsync(MERMAID_SETTLE_MS));
  await flush();
};

export const diagramsIn = (root: ParentNode) =>
  Array.from(
    root.querySelectorAll<HTMLImageElement>("[data-mermaid-block] img"),
  );

/** A promise the test settles later. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
