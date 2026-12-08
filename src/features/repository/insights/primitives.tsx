import { createContext, use, useId } from "react";
import { RelativeTime } from "@/components/relative-time";
import { clipTitleFromText } from "@/lib/clip-title";
import type { LanguageStat } from "@/lib/git/types";
import { cn, PLACEHOLDER_FADE } from "@/lib/utils";

/** GitHub-linguist-ish colors for the makeup bar; unknowns fall back to gray. */
export const LANG_COLORS: Record<string, string> = {
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Rust: "#dea584",
  Python: "#3572a5",
  Ruby: "#701516",
  Go: "#00add8",
  Java: "#b07219",
  Kotlin: "#a97bff",
  C: "#555555",
  "C++": "#f34b7d",
  "C#": "#178600",
  Swift: "#f05138",
  PHP: "#4f5d95",
  CSS: "#663399",
  SCSS: "#c6538c",
  Less: "#1d365d",
  HTML: "#e34c26",
  XML: "#0060ac",
  JSON: "#5b8db8",
  YAML: "#cb171e",
  TOML: "#9c4221",
  Markdown: "#083fa1",
  Shell: "#89e051",
  PowerShell: "#2670be",
  Batch: "#c1f12e",
  SQL: "#e38c00",
  GraphQL: "#e10098",
  Vue: "#41b883",
  Svelte: "#ff3e00",
  Lua: "#000080",
  R: "#198ce7",
  Dart: "#00b4ab",
  Elixir: "#6e4a7e",
  Erlang: "#b83998",
  Haskell: "#5e5086",
  Scala: "#c22d40",
  Perl: "#0298c3",
  "Protocol Buffers": "#df7c2e",
  Zig: "#ec915c",
  HCL: "#844fba",
  Dockerfile: "#384d54",
  Makefile: "#427819",
  CMake: "#da3434",
};
const OTHER_COLOR = "#8b949e";

export function langColor(name: string) {
  return LANG_COLORS[name] ?? OTHER_COLOR;
}

export const fmt = (n: number) => n.toLocaleString();

export function DateValue({ date }: { date: string | null }) {
  if (!date) return <span>—</span>;
  return <RelativeTime date={date} />;
}

export function Stat({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-right text-xs font-medium tabular-nums">
        {children}
      </dd>
    </div>
  );
}

export function SectionTitle({
  id,
  children,
}: {
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <h3 id={id} className="mb-1 text-xs font-semibold">
      {children}
    </h3>
  );
}

/** A titled block (a sidebar section, a card's sub-list), a group named by
 *  its heading: a group, not a region, so the panel adds no landmarks. */
export function TitledSection({
  title,
  children,
}: {
  title: React.ReactNode;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <section role="group" aria-labelledby={titleId}>
      <SectionTitle id={titleId}>{title}</SectionTitle>
      {children}
    </section>
  );
}

/** An insight card's "nothing to show" line — shared so a card that decides its own
 *  emptiness reads identically to one the board decides for. `my-auto` centres it
 *  in a reserved card body and resolves to zero in block flow. */
export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="my-auto py-6 text-center text-xs text-muted-foreground">
      {children}
    </p>
  );
}

/** The enclosing card's title and its id, which name the card's figures,
 *  chart surfaces and data tables. */
const CardTitleContext = createContext<
  { id: string; title: string } | undefined
>(undefined);

/** The enclosing card's title, or undefined outside a card. */
export function useCardTitle(): { id: string; title: string } | undefined {
  return use(CardTitleContext);
}

/** A chart surface's name inside a card, "<card title> chart": the card's group
 *  and figure already carry the bare title. Undefined outside a card. */
export function useChartLabel(): string | undefined {
  const card = use(CardTitleContext);
  return card && `${card.title} chart`;
}

/** A bordered card for an Insights board panel, a group named by its title
 *  (a group, not a region: a board of cards would be a long landmark list).
 *  The body is a flex column, so a `bodyClassName` height holds the card at
 *  one size across its loading, empty and loaded arms; `stale` dims it and
 *  puts it out of reach while its content is being replaced (another window's
 *  placeholder, or older weeks loading under the drawn curve). */
export function InsightCard({
  title,
  action,
  className,
  bodyClassName,
  bodyRef,
  stale = false,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  bodyRef?: React.Ref<HTMLDivElement>;
  stale?: boolean;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <section
      role="group"
      aria-labelledby={titleId}
      aria-busy={stale || undefined}
      className={cn("space-y-2 border bg-card p-3", className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 id={titleId} className="text-xs font-semibold">
          {title}
        </h3>
        {action}
      </div>
      <div
        ref={bodyRef}
        // Content being replaced drives rendering only: its grid, tables and
        // announcements stay out of reach until what replaces it lands.
        inert={stale}
        className={cn(
          "flex flex-col",
          PLACEHOLDER_FADE,
          stale && "opacity-80",
          bodyClassName,
        )}
      >
        <CardTitleContext value={{ id: titleId, title }}>
          {children}
        </CardTitleContext>
      </div>
    </section>
  );
}

/**
 * Wraps a chart as an accessible `<figure>`: named by its card's title (by
 * its caption outside a card), a one-line caption summary, and a native
 * `<details>` data-table fallback (the screen-reader path; the Recharts
 * charts also enable `accessibilityLayer` for keyboard point traversal).
 */
export function ChartFigure({
  caption,
  table,
  children,
}: {
  caption: string;
  table?: React.ReactNode;
  children: React.ReactNode;
}) {
  const id = useId();
  const titleId = use(CardTitleContext)?.id;
  return (
    <figure
      // In a card the title names it and the caption describes it; outside
      // one the caption names it, so it describes nothing more.
      aria-labelledby={titleId ?? id}
      aria-describedby={titleId === undefined ? undefined : id}
      className="space-y-2"
    >
      {children}
      <figcaption id={id} className="text-[11px] text-muted-foreground">
        {caption}
      </figcaption>
      {table && (
        <details className="text-[11px]">
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            Show data table
          </summary>
          <div className="mt-2 max-h-48 overflow-auto">{table}</div>
        </details>
      )}
    </figure>
  );
}

/** Top languages plus everything else folded into one "Other" slice. */
function makeupSlices(languages: LanguageStat[], max = 8): LanguageStat[] {
  const named = languages.filter((l) => l.name !== "Other");
  const other = languages.filter((l) => l.name === "Other");
  const head = named.slice(0, max);
  const tail = [...named.slice(max), ...other];
  if (tail.length === 0) return head;
  const folded = tail.reduce(
    (acc, l) => ({
      ...acc,
      files: acc.files + l.files,
      lines: acc.lines + l.lines,
      bytes: acc.bytes + l.bytes,
    }),
    { name: "Other", files: 0, lines: 0, bytes: 0 },
  );
  return [...head, folded];
}

const MAKEUP_NUM = "whitespace-nowrap pl-3 text-right";

export function LanguageMakeup({ languages }: { languages: LanguageStat[] }) {
  const slices = makeupSlices(languages);
  const totalLines = slices.reduce((n, l) => n + l.lines, 0);
  if (totalLines === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        No text files to break down.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <div className="flex h-2 w-full overflow-hidden rounded-full">
        {slices.map((l) => (
          <div
            key={l.name}
            title={l.name}
            style={{
              width: `${(l.lines / totalLines) * 100}%`,
              backgroundColor: langColor(l.name),
            }}
          />
        ))}
      </div>
      {/* Lines and Files are labelled once in the header to save width. Number
          cells never wrap and size to their widest header or value; `w-full
          max-w-0` hands the rest to the language column, whose header and names
          truncate, so no row wraps. */}
      <table className="w-full border-collapse text-xs">
        <thead>
          <tr className="text-muted-foreground">
            <th
              scope="col"
              // pl-4 = the dot (size-2) plus gap-2, so it sits over the names.
              className="w-full max-w-0 truncate pb-0.5 pl-4 text-left font-medium"
            >
              Language
            </th>
            <th scope="col" className={cn(MAKEUP_NUM, "pb-0.5 font-medium")}>
              Share
            </th>
            <th scope="col" className={cn(MAKEUP_NUM, "pb-0.5 font-medium")}>
              Lines
            </th>
            <th scope="col" className={cn(MAKEUP_NUM, "pb-0.5 font-medium")}>
              Files
            </th>
          </tr>
        </thead>
        <tbody className="tabular-nums">
          {slices.map((l) => (
            <tr key={l.name}>
              <th
                scope="row"
                className="w-full max-w-0 py-px text-left font-medium"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: langColor(l.name) }}
                  />
                  <span className="truncate" onMouseEnter={clipTitleFromText}>
                    {l.name}
                  </span>
                </span>
              </th>
              <td className={cn(MAKEUP_NUM, "py-px text-muted-foreground")}>
                {((l.lines / totalLines) * 100).toFixed(1)}%
              </td>
              <td className={cn(MAKEUP_NUM, "py-px text-muted-foreground")}>
                {fmt(l.lines)}
              </td>
              <td className={cn(MAKEUP_NUM, "py-px text-muted-foreground")}>
                {fmt(l.files)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
