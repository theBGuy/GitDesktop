import { MinusIcon, PlusIcon } from "@phosphor-icons/react";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ignoreHeldEnter } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { HeldSwitch } from "@/components/held-switch";
import { ButtonGroup, ButtonGroupText } from "@/components/ui/button-group";
import { Kbd } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { SIDEBAR_TAB_ICON } from "@/features/repository/sidebar-tab-icons";
import { clipTitleFromText } from "@/lib/clip-title";
import { formatBinding } from "@/lib/hotkeys/binding";
import { useEffectiveBindings } from "@/lib/hotkeys/hotkeys";
import {
  useAiEnabled,
  useApplyTheme,
  useSettings,
} from "@/lib/settings/queries";
import {
  useApplySidebarTabNames,
  useApplySidebarTabPosition,
  useApplySidebarTabs,
  useSidebarTabNames,
  useSidebarTabPosition,
  useSidebarTabs,
} from "@/lib/settings/sidebar-tabs";
import {
  DEFAULT_SIDEBAR_TABS,
  hiddenSidebarTabs,
  pickSidebarTab,
  SIDEBAR_TAB_DEFS,
  SIDEBAR_TAB_POSITIONS,
  type SidebarSlot,
  type SidebarTabPosition,
  type SidebarTabs,
  SLOT_CAPTIONS,
  sameSidebarTabs,
  shownSidebarTabs,
  sidebarTabDef,
} from "@/lib/sidebar-tabs";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";
import { THEME_LABELS, THEME_ORDER, type ThemeSetting } from "@/lib/theme";
import {
  formatZoom,
  ZOOM_DEFAULT,
  ZOOM_HARD_MAX,
  ZOOM_MIN,
} from "@/lib/zoom/steps";
import { useZoom } from "@/lib/zoom/use-zoom";
import { resetZoom, stepZoom } from "@/lib/zoom/zoom";

// The buttons sit in plain wrapper spans, so ButtonGroup's data-slot border
// collapse never engages: each child after the first overlaps its neighbour's
// border instead, and the focused one rises so its ring stays on top.
const GROUP_FOLLOWER = "relative -ml-px focus-within:z-10";

/**
 * Settings → Appearance. The theme picker is an apply-on-change preference owned
 * by this control (not the bulk Save bar), mirroring `diffViewMode`: it persists
 * and applies the class immediately, so picking a theme previews it live.
 */
export function AppearanceSection() {
  const settings = useSettings();
  const applyTheme = useApplyTheme();
  const labelId = useId();
  const theme = settings.data?.theme ?? "system";

  function selectTheme(next: ThemeSetting) {
    applyTheme(next);
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-medium">Appearance</h2>
        <p className="text-xs text-muted-foreground">
          How GitDesktop looks. Changes apply immediately.
        </p>
      </div>
      <div className="space-y-1.5">
        <span id={labelId} className="text-xs font-medium">
          Theme
        </span>
        <div className="max-w-xs">
          <Select
            items={THEME_LABELS}
            value={theme}
            onValueChange={(value) => selectTheme(value as ThemeSetting)}
          >
            <SelectTrigger aria-labelledby={labelId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {THEME_ORDER.map((id) => (
                <SelectItem key={id} value={id}>
                  {THEME_LABELS[id]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">System</span> follows
          your operating system's light/dark setting.{" "}
          <span className="font-medium text-foreground">Slate</span> is a softer
          dark theme — a lifted, cool blue-gray canvas that eases eye strain on
          long sessions. You can also cycle themes from the command palette.
        </p>
      </div>
      <InterfaceZoomRow />
      <SidebarTabsGroup />
    </section>
  );
}

// One lookup feeds both each Select's `items` map and its closed field, so the
// two never name a tab differently. A saved Agent keeps its slot while AI
// features are off; the closed field says why the row shows something else.
const PICKER_NAMES: Record<"on" | "off", Record<RepoTab, string>> = {
  on: Object.fromEntries(
    SIDEBAR_TAB_DEFS.map((d) => [d.tab, d.label]),
  ) as Record<RepoTab, string>,
  off: Object.fromEntries(
    SIDEBAR_TAB_DEFS.map((d) => [
      d.tab,
      d.ai ? `${d.label} (AI off)` : d.label,
    ]),
  ) as Record<RepoTab, string>,
};

const SLOTS: readonly SidebarSlot[] = [0, 1, 2];

const slotWord = (slot: SidebarSlot) => SLOT_CAPTIONS[slot].toLowerCase();

const POSITION_LABELS: Record<SidebarTabPosition, string> = {
  top: "Top",
  side: "Side",
};

// The pressed segment reads by weight and fill, not colour alone.
const SEGMENT_CLASS =
  "h-6 font-normal text-muted-foreground hover:bg-muted/50 hover:text-muted-foreground aria-pressed:bg-secondary aria-pressed:font-medium aria-pressed:text-secondary-foreground aria-pressed:hover:bg-secondary aria-pressed:hover:text-secondary-foreground";

const NAMES_HELD_REASON = "Applies when the tabs are on the side";

// Only the side bar draws names, so under Top the switch holds its saved value.
const NAMES_HELD: Record<SidebarTabPosition, string | undefined> = {
  top: NAMES_HELD_REASON,
  side: undefined,
};

const NAMES_HINT: Record<SidebarTabPosition, string> = {
  top: NAMES_HELD_REASON,
  side: "In a narrow window the bar shows icons only.",
};

// Under Side the line describes the switch. Under Top it repeats the hold
// reason, which HeldSwitch already gives the switch as its description.
const NAMES_HINT_DESCRIBES: Record<SidebarTabPosition, boolean> = {
  top: false,
  side: true,
};

const POSITION_HELP: Record<SidebarTabPosition, string> = {
  top: "The other tabs stay in the row's More ▾ menu. Each tab keeps its shortcut wherever it sits. Picking a tab that is already in another slot swaps the two.",
  side: "Your chosen tabs lead the bar. The other tabs follow in groups, so every tab is one click away. Each tab keeps its shortcut wherever it sits. Picking a tab that is already in another slot swaps the two.",
};

// The side bar draws no stand-in for a saved Agent; only the open Top row does.
const AI_OFF_STATUS: Record<
  SidebarTabPosition,
  (slot: SidebarSlot, standIn: RepoTab) => string
> = {
  top: (slot, standIn) =>
    `AI features are off, so the tab row's ${slotWord(slot)} slot shows ${sidebarTabDef(standIn).label} until they are back on.`,
  side: () =>
    "AI features are off, so Agent is out of the bar until they are back on. Its slot is kept.",
};

/**
 * Where the repository sidebar's tabs sit and which three lead them,
 * apply-on-change like the theme. Values and hints read the SAVED slots; the
 * AI-off stand-in is display-only, so the status line derives it from the
 * saved triple at render.
 */
function SidebarTabsGroup() {
  const saved = useSidebarTabs();
  const applyTabs = useApplySidebarTabs();
  const position = useSidebarTabPosition();
  const applyPosition = useApplySidebarTabPosition();
  const tabNames = useSidebarTabNames();
  const applyTabNames = useApplySidebarTabNames();
  const positionCaptionId = useId();
  const namesSwitchId = useId();
  const namesHintId = useId();
  const aiEnabled = useAiEnabled();
  const hidden = hiddenSidebarTabs(aiEnabled);
  const shown = shownSidebarTabs(saved, hidden);
  const names = PICKER_NAMES[aiEnabled ? "on" : "off"];
  const options = SIDEBAR_TAB_DEFS.filter((d) => !hidden.includes(d.tab));
  const captionId = useId();
  // An action's line names the triple it describes and is retired on the first
  // render whose saved triple differs (a rollback, another write), so a saved
  // triple that later returns to it can't resurrect it. The pick that posts it
  // patches the cache before it sets the line, so its own render matches.
  const [note, setNote] = useState<{ text: string; tabs: SidebarTabs } | null>(
    null,
  );
  const groupRef = useRef<HTMLDivElement>(null);
  const firstTriggerRef = useRef<HTMLButtonElement>(null);
  const landingFrame = useRef<number | null>(null);
  const settingsAnchor = useUiStore((s) => s.settingsAnchor);
  const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);

  // A deep link lands here once: scroll the group to the top of the panel and,
  // a frame later (a closing menu's focus return would steal an earlier focus),
  // focus the First picker. Clearing the anchor re-runs this effect, so only
  // the unmount cleanup below may cancel that frame.
  useLayoutEffect(() => {
    if (settingsAnchor !== "sidebar-tabs") return;
    groupRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    clearSettingsAnchor();
    if (landingFrame.current !== null)
      cancelAnimationFrame(landingFrame.current);
    landingFrame.current = requestAnimationFrame(() => {
      landingFrame.current = null;
      const trigger = firstTriggerRef.current;
      if (!trigger) return;
      // Whether a script focus matches :focus-visible depends on how the user
      // got here (a click on Customize tabs leaves it unmatched), so the landing
      // draws its own ring until the picker loses focus.
      trigger.setAttribute("data-anchor-landed", "");
      trigger.focus({ preventScroll: true });
    });
  }, [settingsAnchor, clearSettingsAnchor]);
  useEffect(
    () => () => {
      if (landingFrame.current !== null)
        cancelAnimationFrame(landingFrame.current);
    },
    [],
  );

  function pick(slot: SidebarSlot, tab: RepoTab) {
    // Base UI reports a re-pick of the current value too; pickSidebarTab
    // answers null there, so it writes nothing.
    const result = pickSidebarTab(saved, slot, tab);
    if (!result) return;
    applyTabs(result.next);
    const { moved } = result;
    setNote(
      moved && {
        text: `${sidebarTabDef(moved.tab).label} moved to the ${slotWord(moved.slot)} slot.`,
        tabs: result.next,
      },
    );
  }

  function reset() {
    applyTabs(DEFAULT_SIDEBAR_TABS);
    setNote({
      text: `Back to ${DEFAULT_SIDEBAR_TABS.map((t) => sidebarTabDef(t).label).join(", ")}.`,
      tabs: DEFAULT_SIDEBAR_TABS,
    });
  }

  if (note !== null && !sameSidebarTabs(note.tabs, saved)) setNote(null);
  const agentSlot = aiEnabled ? -1 : saved.indexOf("agent");
  // The AI-off line outranks the last action's.
  const status = (() => {
    switch (true) {
      case agentSlot !== -1:
        return AI_OFF_STATUS[position](
          agentSlot as SidebarSlot,
          shown[agentSlot],
        );
      case note !== null && sameSidebarTabs(note.tabs, saved):
        return note.text;
      default:
        return "";
    }
  })();

  return (
    <div
      ref={groupRef}
      role="group"
      aria-labelledby={captionId}
      className="scroll-mt-6 space-y-1.5"
    >
      <span id={captionId} className="text-xs font-medium">
        Sidebar tabs
      </span>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <div className="flex flex-col gap-1">
          <span
            id={positionCaptionId}
            className="text-xs text-muted-foreground"
          >
            Position
          </span>
          <ToggleGroup
            aria-labelledby={positionCaptionId}
            variant="outline"
            size="sm"
            spacing={0}
            value={[position]}
            onValueChange={(next) => {
              // Pressing the pressed segment reports [], which keeps it.
              const picked = SIDEBAR_TAB_POSITIONS.find((p) => p === next[0]);
              if (picked === undefined || picked === position) return;
              applyPosition(picked);
            }}
          >
            {SIDEBAR_TAB_POSITIONS.map((p) => (
              <ToggleGroupItem key={p} value={p} className={SEGMENT_CLASS}>
                {POSITION_LABELS[p]}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        {/* A flex line is filled on its items' preferred widths, so the basis
            gives the column 12rem, not the hint's full text width: the hint
            wraps inside it and the column keeps Position's line down to that
            width. */}
        <div className="flex min-w-0 grow basis-48 flex-col gap-1">
          <span className="flex w-fit items-center gap-2 pt-5">
            <HeldSwitch
              id={namesSwitchId}
              checked={tabNames}
              heldReason={NAMES_HELD[position]}
              aria-describedby={
                NAMES_HINT_DESCRIBES[position] ? namesHintId : undefined
              }
              onCheckedChange={applyTabNames}
            />
            <Label htmlFor={namesSwitchId} className="text-xs">
              Show tab names
            </Label>
          </span>
          <p id={namesHintId} className="text-xs text-muted-foreground">
            {NAMES_HINT[position]}
          </p>
        </div>
      </div>
      {/* Shrink, then wrap: Reset drops to its own line first, then the pickers
          shrink to their floor, where a long name truncates, then they wrap. */}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex min-w-0 flex-[0_1_544px] flex-wrap gap-2">
          {SLOTS.map((slot) => {
            const value = saved[slot];
            const Icon = SIDEBAR_TAB_ICON[value];
            return (
              <div
                key={slot}
                className="flex max-w-44 min-w-[min(120px,100%)] flex-[1_1_120px] flex-col gap-1"
              >
                <span className="text-xs text-muted-foreground">
                  {SLOT_CAPTIONS[slot]}
                </span>
                <Select
                  items={names}
                  value={value}
                  onValueChange={(next) => pick(slot, next as RepoTab)}
                >
                  <SelectTrigger
                    ref={slot === 0 ? firstTriggerRef : undefined}
                    aria-label={`${SLOT_CAPTIONS[slot]} sidebar tab`}
                    onBlur={(e) =>
                      e.currentTarget.removeAttribute("data-anchor-landed")
                    }
                    // Customize lands focus here, so an Enter still held from
                    // that press must not open the picker and pick for it. The
                    // trigger is a native button: preventing the keydown cancels
                    // its click, the only way Enter opens it.
                    onKeyDown={ignoreHeldEnter}
                    className="w-full min-w-0 data-anchor-landed:ring-2 data-anchor-landed:ring-ring data-anchor-landed:ring-offset-2 data-anchor-landed:ring-offset-background"
                  >
                    <SelectValue className="min-w-0">
                      <Icon aria-hidden />
                      <span
                        className="min-w-0 truncate"
                        onMouseEnter={clipTitleFromText}
                      >
                        {names[value]}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent
                    alignItemWithTrigger={false}
                    className="w-auto max-w-[28rem] min-w-(--anchor-width)"
                  >
                    {options.map(({ tab, label }) => {
                      const ItemIcon = SIDEBAR_TAB_ICON[tab];
                      const holder = saved.indexOf(tab);
                      return (
                        <SelectItem key={tab} value={tab} label={label}>
                          <ItemIcon aria-hidden />
                          {label}
                          {holder !== -1 && holder !== slot && (
                            <>
                              {/* Names the option "History second"; the row's
                                  flex layout paints no whitespace-only item. */}{" "}
                              <span className="ml-auto pl-3 text-muted-foreground">
                                {slotWord(holder as SidebarSlot)}
                              </span>
                            </>
                          )}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            );
          })}
        </div>
        <DisabledReasonButton
          variant="outline"
          aria-label="Reset sidebar tabs"
          disabled={sameSidebarTabs(saved, DEFAULT_SIDEBAR_TABS)}
          reason="Already the default"
          onClick={reset}
        >
          Reset
        </DisabledReasonButton>
      </div>
      <p className="text-xs text-muted-foreground">{POSITION_HELP[position]}</p>
      <p role="status" className="min-h-4 text-xs text-muted-foreground">
        {status}
      </p>
    </div>
  );
}

/**
 * Apply-on-change like the theme: it drives the zoom controller with the
 * "settings" source, which shows no zoom toast, and renders the APPLIED level
 * (a saved level the display can't fit reads as its clamped value). Reset
 * stays live while either level is off 100%, as Ctrl+0 does.
 */
function InterfaceZoomRow() {
  const { level, max, saved } = useZoom();
  const labelId = useId();
  const atMin = level <= ZOOM_MIN;
  const atMax = level >= max;
  const atDefault = level === ZOOM_DEFAULT && saved === ZOOM_DEFAULT;
  const maxReason =
    max < ZOOM_HARD_MAX
      ? "Maximum zoom for this display"
      : `Maximum zoom (${formatZoom(ZOOM_HARD_MAX)})`;

  return (
    <div className="space-y-1.5">
      <span id={labelId} className="text-xs font-medium">
        Interface zoom
      </span>
      <div className="flex items-center gap-2">
        <ButtonGroup aria-labelledby={labelId}>
          <DisabledReasonButton
            variant="outline"
            size="icon"
            aria-label="Zoom out"
            wrapperClassName="relative focus-within:z-10"
            disabled={atMin}
            reason={`Minimum zoom (${formatZoom(ZOOM_MIN)})`}
            onClick={() => stepZoom(-1, "settings")}
          >
            <MinusIcon />
          </DisabledReasonButton>
          <ButtonGroupText
            role="status"
            className={`${GROUP_FOLLOWER} min-w-16 justify-center tabular-nums`}
          >
            <span className="sr-only">Zoom </span>
            {formatZoom(level)}
          </ButtonGroupText>
          <DisabledReasonButton
            variant="outline"
            size="icon"
            aria-label="Zoom in"
            wrapperClassName={GROUP_FOLLOWER}
            disabled={atMax}
            reason={maxReason}
            onClick={() => stepZoom(1, "settings")}
          >
            <PlusIcon />
          </DisabledReasonButton>
        </ButtonGroup>
        <DisabledReasonButton
          variant="outline"
          aria-label="Reset zoom"
          disabled={atDefault}
          reason={`Already at ${formatZoom(ZOOM_DEFAULT)}`}
          onClick={() => resetZoom("settings")}
        >
          Reset
        </DisabledReasonButton>
      </div>
      <ZoomHint />
    </div>
  );
}

/** One Kbd per whole chord, so a line can break only between chords; an
 *  unbound action's chord drops out of the sentence. */
function ZoomHint() {
  const bindings = useEffectiveBindings();
  const steps = (["app-zoom-in", "app-zoom-out"] as const).flatMap((id) => {
    const binding = bindings.get(id);
    return binding ? [{ id, binding }] : [];
  });
  const reset = bindings.get("app-zoom-reset");
  const scroll = (
    <span className="whitespace-nowrap">{formatBinding("mod")}+scroll</span>
  );

  return (
    <p className="text-xs text-muted-foreground">
      Scales the whole app, diffs included.{" "}
      {steps.length > 0 ? (
        <>
          {steps.map(({ id, binding }, i) => (
            <Fragment key={id}>
              {i > 0 ? " / " : null}
              <Kbd>{formatBinding(binding)}</Kbd>
            </Fragment>
          ))}{" "}
          or {scroll}
        </>
      ) : (
        <>{scroll} zooms</>
      )}
      {reset ? (
        <>
          ; <Kbd>{formatBinding(reset)}</Kbd> resets.
        </>
      ) : (
        "."
      )}
    </p>
  );
}
