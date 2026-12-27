import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { CheckIcon, PlusIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import {
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxList,
} from "@/components/ui/combobox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup } from "@/components/ui/radio-group";
import { clipTitle } from "@/lib/clip-title";
import { presentError } from "@/lib/error-summary";
import {
  type CreateLabelVars,
  LABELS_READ_CROSSED_REMOTE_WRITE,
  remoteEpochOf,
  remoteUnchangedSince,
  useCreateLabel,
  useForgeStatus,
  useRepoLabels,
} from "@/lib/git/queries";
import type { RemoteLens, RepoLabel } from "@/lib/git/types";
import {
  eventToBinding,
  hasChordModifier,
  isImeKeydown,
} from "@/lib/hotkeys/binding";
import { fromOtherModal } from "@/lib/hotkeys/open-modal";
import {
  ACT_PENDING_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { toastError } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { CheckBox } from "./ConversationFilterPopover";
import {
  createRowLabel,
  DEFAULT_LABEL_COLOR,
  LABEL_COLOR_PRESETS,
  LABEL_CREATE_REMOTE_CHANGED,
  LABEL_DESCRIPTION_MAX_GITHUB,
  LABEL_KEYS_FORM,
  LABEL_KEYS_LIST,
  LABEL_NOT_LOADED_REASON,
  LABEL_PICKER_ATTR,
  LABEL_SEARCH_PLACEHOLDER,
  LABELS_CREATE_HINT,
  LABELS_NO_MATCH,
  LABELS_PICKER_COPY,
  type LabelForgeRule,
  labelDescriptionProblem,
  labelForgeRule,
  labelNameProblem,
  labelNameTaken,
  normalizeHex,
  orderLabels,
  type PickerItem,
  presetForHex,
  swatchInk,
} from "./label-picker-model";
import { emptyPickerCopy } from "./remote-section-state";
import { LabelChip } from "./Thread";

export interface LabelPickerProps {
  repoPath: string;
  lens: RemoteLens;
  /** Read gate for the labels list. */
  enabled: boolean;
  /** Names checked right now; the host owns the selection model. */
  selected: ReadonlySet<string>;
  /** Always handed the listed row's label (or the create's result), so a host
   *  can address a name the live list no longer holds by the id it showed. */
  onToggle: (name: string, on: boolean, label: RepoLabel) => void;
  /** After an open or a close is committed; never for a refused close, and
   *  never from an effect cleanup (a hide or an unmount closes nothing). */
  onOpenChange?: (open: boolean) => void;
  /** Rendered through the Trigger's `render`; disabled rides this button. */
  trigger: ReactElement;
  triggerChildren: ReactNode;
  /** The line above the keys line in the popup's description. */
  note?: string;
  /** Set, the Create row still shows, held, with this reason as its second
   *  line; a pick of it does nothing. */
  createDisabledReason?: string;
  /** Set, every request to open is refused, a key typed into the closing
   *  popup included, which bypasses a held trigger. */
  openHeld?: boolean;
}

/**
 * The searchable label picker shared by the detail views and the create
 * dialogs: a height-capped combobox list that can also create a repository
 * label. The host owns the selection and applies it; a created label reaches
 * it only as `onToggle(name, true, label)`, and its record lives in the query
 * layer. A listed row the live labels no longer hold keeps its place and shows
 * why: unchecked it is held and picks nothing, checked it can be unchecked.
 */
export function LabelPicker(props: LabelPickerProps) {
  // Keyed here so no host can forget it: a repo or lens switch unmounts the
  // body, and with it a pending create's run token.
  return (
    <LabelPickerBody
      key={JSON.stringify([props.repoPath, props.lens])}
      {...props}
    />
  );
}

type View = "list" | "form";

/** The rows an open popup lists, in order, with the re-take key they were
 *  taken under. */
type RowRecord = { query: string; landed: number; labels: RepoLabel[] };

/** What the create form collects; the remote epoch is the picker's. */
type LabelFields = Omit<CreateLabelVars, "epoch">;

const itemName = (item: PickerItem) => item.name;

const PICKER_MARK = { [LABEL_PICKER_ATTR]: "" };

/** A form control that takes part in the form view's Tab cycle. */
const FORM_STOP = "[data-label-form-stop]";

function LabelPickerBody({
  repoPath,
  lens,
  enabled,
  selected,
  onToggle,
  onOpenChange,
  trigger,
  triggerChildren,
  note,
  createDisabledReason,
  openHeld = false,
}: LabelPickerProps) {
  const queryClient = useQueryClient();
  const repoLabels = useRepoLabels(repoPath, enabled, lens);
  const rule = labelForgeRule(useForgeStatus(repoPath).data);
  const createLabel = useCreateLabel(repoPath, lens);
  const offlineHold = useOfflineHold();
  const matcher = ComboboxPrimitive.useFilter({ multiple: true });
  const footerId = useId();
  const [open, setOpen] = useState(false);
  // Controlled: Base UI clears the input on every select in multiple mode.
  const [inputValue, setInputValue] = useState("");
  // Selected names at open time, held until the popup unmounts: every re-take
  // of the rows sorts against this, so a toggle never moves a row while the
  // popup shows, not even at the next keystroke. Null while closed, so rows
  // sort against the live selection: Base UI indexes the selection on the
  // closed list and keeps that index through the open.
  const [snapshot, setSnapshot] = useState<ReadonlySet<string> | null>(null);
  // The rows the popup lists (see `record` below): taken once it is open with
  // the labels loaded, kept through the exit animation, and cleared when the
  // popup unmounts or the labels read has no data.
  const [rowRecord, setRowRecord] = useState<RowRecord | null>(null);
  // Counts the form's own creates that landed: each one re-takes the rows.
  const [landedCreates, setLandedCreates] = useState(0);
  const [view, setView] = useState<View>("list");
  const [formName, setFormName] = useState("");
  // The last create's failure, shown in the form; kept raw so a form taken
  // away while it shows can still report it in a toast.
  const [formFailure, setFormFailure] = useState<{ error: unknown } | null>(
    null,
  );
  // The create's own busy slot, compare-and-clear, never the observer's
  // `isPending`; the ref answers a second submit in the same tick.
  const [busy, setBusy] = useState<object | null>(null);
  const busyRef = useRef<object | null>(null);
  // What this visit of the form sent (`formKey`), null until it sends: with
  // `busy` set it marks the form's own create, and its failure shows only
  // while the fields still read what was sent.
  const [formSent, setFormSent] = useState<string | null>(null);
  // The `formKey` of the form's fields as last committed, written by the form's
  // layout effect; read only in effects.
  const formLiveKey = useRef<string | null>(null);
  // The run a continuation may land in this form; gone once the form, the
  // popover or this body goes away.
  const runRef = useRef<object | null>(null);
  // The remote epoch the form opened under: its create belongs to that remote.
  const formEpoch = useRef(0);
  const landing = useRef<"search" | "name" | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const createHeld =
    createDisabledReason !== undefined && createDisabledReason !== "";

  // Runs on an <Activity> hide and on unmount only. A re-shown tab must never
  // present a form whose run it can no longer land, so the run and the view
  // go; the open state, the query and the host's selection stay.
  useEffect(
    () => () => {
      runRef.current = null;
      setView("list");
    },
    [],
  );

  // A view flip moves focus in its own commit: the control that held it is
  // hidden or removed there, and Base UI would park focus on the popup.
  useLayoutEffect(() => {
    const target = landing.current;
    if (target === null) return;
    landing.current = null;
    if (target === "name" && view === "form") {
      nameRef.current?.focus();
      nameRef.current?.select();
    } else if (target === "search" && view === "list") {
      searchRef.current?.focus();
    }
  }, [view]);

  // A reason that arrives while the form shows takes the form away: its
  // submit could only be refused. A create already sent settles first, and a
  // failure the form still shows leaves as a toast, whichever arrived first;
  // one its fields were edited away from is dropped. Closed, the form only
  // waits out the exit animation, and focus is the trigger's.
  const takeFormAway = open && createHeld && view === "form" && busy === null;
  useLayoutEffect(() => {
    if (!takeFormAway) return;
    // The form's layout effect ran first in this commit, so the key is current.
    if (formFailure !== null && formSent === formLiveKey.current)
      toastError(formFailure.error);
    setFormFailure(null);
    runRef.current = null;
    landing.current = "search";
    setView("list");
  }, [takeFormAway, formFailure, formSent]);

  const data = repoLabels.data;
  const hasData = data !== undefined;
  const query = inputValue.trim();
  // When rows move under one query, Base UI's highlight follows its item only
  // after an arrow key or a pointer move and else keeps its index, so a refetch
  // landing while the popup shows must not move a row. The open popup lists a
  // record of the labels, taken when they first load and re-taken only when the
  // trimmed query changes (typing, where Base UI moves its highlight, and the
  // create's landing, which sets the query itself) or the form's own create
  // lands; it lasts until the popup unmounts. Checked state stays live.
  let record = rowRecord;
  if (!hasData) {
    if (record !== null) {
      record = null;
      setRowRecord(null);
    }
  } else if (
    open &&
    (record === null ||
      record.query !== query ||
      record.landed !== landedCreates)
  ) {
    record = {
      query,
      landed: landedCreates,
      labels: orderLabels(data, snapshot ?? selected),
    };
    setRowRecord(record);
  }
  const labels: RepoLabel[] =
    record?.labels ?? (hasData ? orderLabels(data, snapshot ?? selected) : []);
  const formShowing = view === "form";
  // "No exact match" is claimed only from a successful read, against the
  // listed rows, so the list holds still between keystrokes. Accepted limit: a
  // name a refetch added since the last re-take is still offered, and the
  // forge's refusal of the duplicate shows in the form.
  const canCreate =
    hasData &&
    query !== "" &&
    !labelNameTaken(
      labels.map((l) => l.name),
      query,
      rule,
    );
  const colorOf = new Map(labels.map((l) => [l.name, l.color]));
  // Rows stay as listed; only whether each is still in the live read is live.
  const liveNames = new Set((data ?? []).map((l) => l.name));
  const departed = (name: string) => hasData && !liveNames.has(name);
  const items: PickerItem[] = labels.map((l) => ({ name: l.name }));
  if (canCreate) items.push({ name: query, create: true });
  // Rebuilt from the host's set alone, so the Create sentinel is never
  // selected; over the listed rows, as the toggles read them.
  const value: PickerItem[] = labels
    .filter((l) => selected.has(l.name))
    .map((l) => ({ name: l.name }));
  const anyLabelMatches = labels.some((l) =>
    matcher.contains({ name: l.name }, query, itemName),
  );
  // A read refused because a remote write ran during it is re-read at that
  // write's settle, so it reads as still loading, never as a failure.
  const readState = {
    data,
    isPending: repoLabels.isPending,
    isError: repoLabels.isError,
    isPaused: repoLabels.isPaused,
    isFetching:
      repoLabels.isFetching ||
      (repoLabels.error instanceof Error &&
        repoLabels.error.message === LABELS_READ_CROSSED_REMOTE_WRITE),
  };
  const statusText = (() => {
    switch (true) {
      case !hasData:
        return emptyPickerCopy(readState, LABELS_PICKER_COPY);
      case labels.length === 0 && query === "": {
        // emptyPickerCopy says "no labels" only while no later refresh has
        // failed; the hint to create one shows only while a create isn't held
        // (no write access) and the form could send it (online).
        const line = emptyPickerCopy(readState, LABELS_PICKER_COPY);
        return line === LABELS_PICKER_COPY.empty &&
          !createHeld &&
          offlineHold === undefined
          ? `${line} ${LABELS_CREATE_HINT}`
          : line;
      }
      case canCreate && !anyLabelMatches:
        return LABELS_NO_MATCH;
      default:
        return null;
    }
  })();
  // Always mounted (a zero-item list would let Escape reach a host popup), but
  // its text renders only where "no match" is a fact about loaded labels.
  const noMatchText =
    !formShowing && hasData && query !== "" ? LABELS_NO_MATCH : null;
  // The form's own create holds Escape and Cancel; one a close left running
  // holds only the submit.
  const ownPending = busy !== null && formSent !== null;
  const footerKeys = (() => {
    switch (true) {
      case !formShowing:
        return LABEL_KEYS_LIST;
      case ownPending:
        return ACT_PENDING_REASON;
      default:
        return LABEL_KEYS_FORM;
    }
  })();

  const openForm = (name: string) => {
    formEpoch.current = remoteEpochOf(queryClient, repoPath);
    setFormName(name);
    setFormFailure(null);
    setFormSent(null);
    setView("form");
    landing.current = "name";
  };

  const backToList = () => {
    runRef.current = null;
    setView("list");
    landing.current = "search";
  };

  // A run the form no longer owns (the popover closed under it) holds only the
  // submit, so a form opened after it can still go back to the list.
  const ownRunPending = () =>
    busyRef.current !== null && busyRef.current === runRef.current;

  const handleOpenChange = (
    next: boolean,
    details: ComboboxPrimitive.Root.ChangeEventDetails,
  ) => {
    if (!next) {
      // Form fields aren't combobox parts, so focus in them reads to Base UI
      // as focus leaving; Escape, an outside press and the trigger still close.
      if (details.reason === "focus-out") {
        details.cancel();
        return;
      }
      // Escape in the form returns to the list, or holds while the form's own
      // create runs. A cancelled close still stops the key, so a host dialog
      // never sees it.
      if (formShowing && details.reason === "escape-key") {
        details.cancel();
        if (!ownRunPending()) backToList();
        return;
      }
      // Base UI closes on Enter in the input when no row is highlighted (a
      // native form submit's path); here Enter only ever picks.
      if (
        details.reason === "none" &&
        details.event instanceof KeyboardEvent &&
        details.event.key === "Enter"
      ) {
        details.cancel();
        return;
      }
    } else if (openHeld) {
      // A key typed into the fading popup asks to open past the held trigger;
      // the popup goes on unmounting and its unmount clears the typed value.
      details.cancel();
      return;
    }
    setOpen(next);
    if (next) {
      // A reopen before the popup unmounted keeps the order: its rows are
      // still on screen.
      setSnapshot((prev) => prev ?? new Set(selected));
      // A reopen during the exit animation finds the old view still set. A
      // key typed into the fading search reopens it, and Base UI has already
      // set the query plus that key, which stays.
      if (details.reason === "input-change") setView("list");
      else resetView();
    } else {
      runRef.current = null;
    }
    onOpenChange?.(next);
  };

  // Runs at every open but a typed reopen (which keeps the query Base UI just
  // set), and again once a closed popup has unmounted, so the closed state
  // holds no stale query; neither runs at the close itself, so the exit
  // animation keeps the filtered list or the form it closed on.
  const resetView = () => {
    setView("list");
    setInputValue("");
  };

  const submitCreate = async (fields: LabelFields) => {
    if (busyRef.current !== null || refuseWhileOffline()) return;
    const run = {};
    busyRef.current = run;
    setBusy(run);
    runRef.current = run;
    setFormSent(formKey(fields));
    setFormFailure(null);
    // The remote the form opened on: the hook refuses a create sent after it may
    // have changed, and one settling after a remote write started, or while one
    // runs, is only reported in a toast, never listed nor picked.
    const epoch = formEpoch.current;
    try {
      const label = await createLabel.mutateAsync({ ...fields, epoch });
      if (!remoteUnchangedSince(queryClient, repoPath, epoch)) {
        if (runRef.current === run) backToList();
        toast.success(
          `Created label "${label.name}". It wasn't checked because a change to this repository's remotes ran while it was being created.`,
        );
        return;
      }
      if (runRef.current !== run) {
        // The popup may still be open (an <Activity> hide took the form away
        // mid-create): append, so no row moves and Create stops offering it.
        setRowRecord((prev) =>
          prev === null || prev.labels.some((l) => l.name === label.name)
            ? prev
            : { ...prev, labels: [...prev.labels, label] },
        );
        toast.success(`Created label "${label.name}".`);
        return;
      }
      runRef.current = null;
      onToggle(label.name, true, label);
      // The create hook wrote the label into the cached list before this
      // resolved, so the re-take lists it.
      setLandedCreates((n) => n + 1);
      setInputValue(label.name);
      setView("list");
      landing.current = "search";
    } catch (e) {
      // The form's epoch is fixed, so a retry could never pass: not a failure
      // line in the form.
      if (e instanceof Error && e.message === LABEL_CREATE_REMOTE_CHANGED) {
        if (runRef.current === run) backToList();
        toast.info(LABEL_CREATE_REMOTE_CHANGED);
        return;
      }
      if (runRef.current !== run) {
        toastError(e);
        return;
      }
      runRef.current = null;
      setFormFailure({ error: e });
    } finally {
      if (busyRef.current === run) {
        busyRef.current = null;
        setBusy(null);
      }
    }
  };

  // The popup owns Tab: native Tab out of a portaled popup walks the page
  // behind it. Stops come from the view state, never geometry, so the hidden
  // view's controls never count; a single stop holds Tab in place.
  const holdTab = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab" || isImeKeydown(e) || hasChordModifier(e)) return;
    const stops: HTMLElement[] = formShowing
      ? [...e.currentTarget.querySelectorAll<HTMLElement>(FORM_STOP)]
      : [searchRef.current].filter((el) => el !== null);
    e.preventDefault();
    if (stops.length === 0) return;
    const active = document.activeElement;
    const from = stops.findIndex((stop) => stop.contains(active));
    const step = e.shiftKey ? -1 : 1;
    const to = from === -1 ? 0 : (from + step + stops.length) % stops.length;
    focusStop(stops[to]);
  };

  return (
    <ComboboxPrimitive.Root<PickerItem, true>
      items={items}
      multiple
      // Typing highlights the first filtered row, so Enter acts on it.
      autoHighlight
      value={value}
      open={open}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={(o) => {
        if (o) return;
        resetView();
        setSnapshot(null);
        setRowRecord(null);
      }}
      inputValue={inputValue}
      // A pick keeps the query: Base UI's clear after a select (`input-clear`
      // with `isItemPress`, its only select path in multiple mode) is cancelled,
      // so the list and the picked row's highlight stay put. Typing and the
      // close-time clears pass; this allowlist swallows every other reason.
      onInputValueChange={(next, details) => {
        if (details.reason === "input-clear" && details.isItemPress === true) {
          details.cancel();
          return;
        }
        if (
          details.reason !== "input-change" &&
          details.reason !== "input-clear"
        )
          return;
        setInputValue(next);
      }}
      itemToStringLabel={itemName}
      isItemEqualToValue={(a, b) => a.name === b.name && a.create === b.create}
      // Base UI's own matcher on the trimmed query; the Create row always passes.
      filter={(item, q) =>
        item.create === true || matcher.contains(item, q.trim(), itemName)
      }
      onValueChange={(next) => {
        if (next.some((item) => item.create === true)) {
          // A held Create row stays in arrow order so its reason can be read;
          // picking it does nothing.
          if (!createHeld) openForm(query);
        } else {
          emitLabelToggles(labels, next, selected, departed, onToggle);
        }
      }}
    >
      <ComboboxPrimitive.Trigger render={trigger}>
        {triggerChildren}
      </ComboboxPrimitive.Trigger>
      <ComboboxContent
        aria-label="Labels"
        aria-describedby={footerId}
        align="start"
        className="flex w-64 flex-col"
        onKeyDown={holdTab}
        {...PICKER_MARK}
      >
        {/* The list view stays mounted while the form shows: unmounting the
            search input mid-open would flip Base UI's focus manager to modal.
            No wrapper: the popup styles its direct input-group child. */}
        <ComboboxInput
          ref={searchRef}
          className={cn("shrink-0", formShowing && "hidden")}
          showTrigger={false}
          placeholder={LABEL_SEARCH_PLACEHOLDER}
          aria-label="Search labels"
        />
        {/* A live region is never hidden itself (Base UI); its text goes. */}
        <ComboboxPrimitive.Status
          className={cn(
            "shrink-0 text-xs text-muted-foreground",
            statusText !== null && !formShowing && "px-3 py-2",
          )}
        >
          {formShowing ? null : statusText}
        </ComboboxPrimitive.Status>
        {/* With no text it keeps no padding, so no blank strip shows under the
            status line. */}
        <ComboboxEmpty className={cn(noMatchText === null && "py-0")}>
          {noMatchText}
        </ComboboxEmpty>
        <ComboboxList className={cn("min-h-0", formShowing && "hidden")}>
          {(item: PickerItem) => {
            const checked = !item.create && selected.has(item.name);
            const { reason, held } = (() => {
              switch (true) {
                case item.create === true:
                  return {
                    reason: createHeld ? createDisabledReason : undefined,
                    held: createHeld,
                  };
                case departed(item.name):
                  return { reason: LABEL_NOT_LOADED_REASON, held: !checked };
                default:
                  return { reason: undefined, held: false };
              }
            })();
            return (
              <LabelRow
                key={item.create ? "create" : `label:${item.name}`}
                item={item}
                checked={checked}
                color={colorOf.get(item.name)}
                reason={reason}
                held={held}
              />
            );
          }}
        </ComboboxList>
        {formShowing && (
          <LabelCreateForm
            initialName={formName}
            rule={rule}
            busy={busy !== null}
            ownPending={ownPending}
            sentKey={formSent}
            offlineHold={offlineHold}
            error={
              formFailure === null
                ? null
                : presentError(formFailure.error).summary
            }
            nameRef={nameRef}
            liveKeyRef={formLiveKey}
            onCancel={() => {
              if (!ownRunPending()) backToList();
            }}
            onSubmit={submitCreate}
          />
        )}
        <div
          id={footerId}
          className="shrink-0 border-t px-2 py-1.5 text-[11px] text-muted-foreground"
        >
          {note ? <p>{note}</p> : null}
          <p>{footerKeys}</p>
        </div>
      </ComboboxContent>
    </ComboboxPrimitive.Root>
  );
}

/** One `onToggle` per listed row whose membership changed, handed that row;
 *  the incoming selection only ever names listed rows, and a selected name
 *  the list doesn't hold is left alone. A departed row is never checked:
 *  Base UI still reports a pick of an aria-disabled row. */
function emitLabelToggles(
  labels: RepoLabel[],
  next: PickerItem[],
  selected: ReadonlySet<string>,
  departed: (name: string) => boolean,
  onToggle: (name: string, on: boolean, label: RepoLabel) => void,
) {
  const on = new Set(next.map((item) => item.name));
  for (const label of labels) {
    const want = on.has(label.name);
    if (want === selected.has(label.name)) continue;
    if (want && departed(label.name)) continue;
    onToggle(label.name, want, label);
  }
}

/** A create's fields as one comparable value: a form's failure belongs to the
 *  fields it was sent with. */
function formKey(vars: LabelFields): string {
  return JSON.stringify([vars.name, vars.color, vars.description]);
}

/** The swatch group counts as one stop: its tabbable radio, else its first. */
function focusStop(stop: HTMLElement | undefined) {
  if (!stop) return;
  const target =
    stop.dataset.labelFormStop === "group"
      ? (stop.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ??
        stop.querySelector<HTMLElement>('[role="radio"]'))
      : stop;
  target?.focus();
}

/** A raw primitive row (the vendored item reserves room for a right check):
 *  the visual check, the color dot and the name, or the Create row. */
function LabelRow({
  item,
  checked,
  color,
  reason,
  held,
}: {
  item: PickerItem;
  checked: boolean;
  color: string | undefined;
  /** Shown as the row's second line and read as its description. */
  reason?: string;
  /** Marks the row aria-disabled; the picker ignores a pick of it. */
  held: boolean;
}) {
  const reasonId = useId();
  const text = item.create ? createRowLabel(item.name) : item.name;
  return (
    <ComboboxPrimitive.Item
      value={item}
      aria-disabled={held ? true : undefined}
      aria-describedby={reason ? reasonId : undefined}
      className="relative flex w-full cursor-default items-center gap-2 rounded-none py-1.5 pr-2 pl-2 text-xs outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-highlighted:**:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0"
    >
      {item.create ? (
        <PlusIcon aria-hidden className="size-4" />
      ) : (
        <>
          <CheckBox checked={checked} />
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: `#${color ?? DEFAULT_LABEL_COLOR}` }}
          />
        </>
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate" onMouseEnter={clipTitle(text)}>
          {text}
        </span>
        {/* aria-hidden keeps it out of the row's name; aria-describedby still
            reads it. */}
        {reason ? (
          <span
            id={reasonId}
            aria-hidden
            className="text-[11px] text-muted-foreground"
          >
            {reason}
          </span>
        ) : null}
      </span>
    </ComboboxPrimitive.Item>
  );
}

const CAPTION = "text-[11px] font-normal text-muted-foreground";

/** The create view: mounted on each visit, its fields starting from the query
 *  and the default color. The hex text is the one color value; the checked
 *  swatch is derived from it. */
function LabelCreateForm({
  initialName,
  rule,
  busy,
  ownPending,
  sentKey,
  offlineHold,
  error,
  nameRef,
  liveKeyRef,
  onCancel,
  onSubmit,
}: {
  initialName: string;
  rule: LabelForgeRule;
  /** Any create runs: holds the submit. */
  busy: boolean;
  /** This form's own create runs: also holds Cancel. */
  ownPending: boolean;
  /** The `formKey` of what this form last sent; `error` belongs to it. */
  sentKey: string | null;
  offlineHold: string | undefined;
  error: string | null;
  nameRef: RefObject<HTMLInputElement | null>;
  /** Receives the fields' `formKey` at each commit, for the picker's effects. */
  liveKeyRef: RefObject<string | null>;
  onCancel: () => void;
  onSubmit: (vars: LabelFields) => void;
}) {
  const id = useId();
  const [name, setName] = useState(initialName);
  const [hexText, setHexText] = useState(`#${DEFAULT_LABEL_COLOR}`);
  const [lastValid, setLastValid] = useState(DEFAULT_LABEL_COLOR);
  const [description, setDescription] = useState("");
  const color = normalizeHex(hexText);
  const preset = presetForHex(color);
  const trimmed = name.trim();
  const nameProblem = labelNameProblem(name);
  // A rule that settles after a paste can find the field past its limit.
  const descriptionProblem = labelDescriptionProblem(description, rule);
  const github = rule === "github";
  const vars: LabelFields = {
    name: trimmed,
    color: color ?? "",
    description: description.trim() === "" ? null : description.trim(),
  };
  // The fields are editable while a create runs, so a failure, late or not,
  // shows only while they still read what was sent: an edit takes it away.
  const liveKey = formKey(vars);
  const shownError = error !== null && sentKey === liveKey ? error : null;
  useLayoutEffect(() => {
    liveKeyRef.current = liveKey;
  });
  const holdReason = (() => {
    switch (true) {
      case busy:
        return ACT_PENDING_REASON;
      case offlineHold !== undefined:
        return offlineHold;
      case trimmed === "":
        return "Enter a label name";
      case nameProblem !== null:
        return nameProblem;
      case color === null:
        return "Enter a six-digit hex color";
      case descriptionProblem !== null:
        return descriptionProblem;
      default:
        return undefined;
    }
  })();

  const setHex = (text: string) => {
    setHexText(text);
    const valid = normalizeHex(text);
    if (valid !== null) setLastValid(valid);
  };

  // Enter's implicit submit is a click on the held button, which Base UI
  // cancels, but the submit chord bypasses the button, so every hold is
  // re-checked here; the picker re-checks offline and a running create.
  const submit = () => {
    if (
      busy ||
      trimmed === "" ||
      nameProblem !== null ||
      color === null ||
      descriptionProblem !== null
    )
      return;
    onSubmit(vars);
  };

  return (
    <form
      noValidate
      className="flex min-h-0 flex-col gap-2.5 overflow-y-auto p-2.5 text-xs"
      onSubmit={(e) => {
        // A portaled form's submit still bubbles through React to a host
        // dialog's own form, which would create the issue or pull request.
        e.preventDefault();
        e.stopPropagation();
        submit();
      }}
      onKeyDown={(e) => {
        if (fromOtherModal(e.target, e.currentTarget)) return;
        // An Enter held on the Create row repeats into the new form: a repeat
        // never submits, neither implicitly nor through Mod+Enter.
        if (e.key === "Enter" && e.repeat) {
          e.preventDefault();
          return;
        }
        if (eventToBinding(e) === "mod+enter") {
          e.preventDefault();
          submit();
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 font-medium">New label</span>
        <span className="flex min-w-0 justify-end">
          <LabelChip
            label={{ id: "", name: trimmed || "label", color: lastValid }}
          />
        </span>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-name`} className={CAPTION}>
          Name
        </Label>
        <Input
          ref={nameRef}
          id={`${id}-name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={nameProblem !== null ? true : undefined}
          aria-describedby={
            nameProblem !== null ? `${id}-name-hint` : undefined
          }
          autoComplete="off"
          className="h-7 text-xs"
          data-label-form-stop=""
        />
        {nameProblem !== null ? (
          <p
            id={`${id}-name-hint`}
            className="text-[11px] text-muted-foreground"
          >
            {nameProblem}
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <Label id={`${id}-color`} className={CAPTION}>
          Color
        </Label>
        <RadioGroup
          aria-labelledby={`${id}-color`}
          value={preset?.hex ?? ""}
          onValueChange={(v) => setHex(`#${String(v)}`)}
          className="flex flex-row flex-wrap gap-1.5"
          data-label-form-stop="group"
        >
          {LABEL_COLOR_PRESETS.map((p) => (
            <RadioPrimitive.Root
              key={p.hex}
              value={p.hex}
              aria-label={p.name}
              style={{ backgroundColor: `#${p.hex}` }}
              className="flex size-5.5 items-center justify-center rounded-none focus-visible:ring-2 focus-visible:ring-ring data-checked:outline-2 data-checked:outline-offset-2 data-checked:outline-foreground"
            >
              <RadioPrimitive.Indicator className="flex">
                <CheckIcon
                  aria-hidden
                  weight="bold"
                  className="size-3"
                  style={{ color: swatchInk(p.hex) }}
                />
              </RadioPrimitive.Indicator>
            </RadioPrimitive.Root>
          ))}
        </RadioGroup>
        <div className="mt-0.5 flex items-center gap-1.5">
          <Label htmlFor={`${id}-hex`} className={CAPTION}>
            Hex
          </Label>
          <Input
            id={`${id}-hex`}
            value={hexText}
            onChange={(e) => setHex(e.target.value)}
            aria-invalid={color === null ? true : undefined}
            aria-describedby={color === null ? `${id}-hex-hint` : undefined}
            autoComplete="off"
            spellCheck={false}
            className="h-7 w-24 text-xs"
            data-label-form-stop=""
          />
        </div>
        {color === null ? (
          <p
            id={`${id}-hex-hint`}
            className="text-[11px] text-muted-foreground"
          >
            Use six hex digits, like #1d76db.
          </p>
        ) : null}
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={`${id}-description`} className={CAPTION}>
            Description (optional)
          </Label>
          {github ? (
            <span
              id={`${id}-description-count`}
              className="text-[11px] text-muted-foreground tabular-nums"
            >
              {`${description.length}/${LABEL_DESCRIPTION_MAX_GITHUB}`}
            </span>
          ) : null}
        </div>
        <Input
          id={`${id}-description`}
          aria-describedby={github ? `${id}-description-count` : undefined}
          aria-invalid={descriptionProblem !== null ? true : undefined}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What this label means"
          maxLength={github ? LABEL_DESCRIPTION_MAX_GITHUB : undefined}
          autoComplete="off"
          className="h-7 text-xs"
          data-label-form-stop=""
        />
      </div>
      {/* Mounted before its text, so the failure is announced. */}
      <p
        id={`${id}-error`}
        role="status"
        className="text-[11px] text-destructive"
      >
        {shownError}
      </p>
      <div className="flex justify-end gap-1.5">
        <DisabledReasonButton
          type="button"
          variant="outline"
          size="sm"
          disabled={ownPending}
          reason={ownPending ? ACT_PENDING_REASON : undefined}
          onClick={onCancel}
          data-label-form-stop=""
        >
          Cancel
        </DisabledReasonButton>
        <DisabledReasonButton
          type="submit"
          size="sm"
          disabled={holdReason !== undefined}
          reason={holdReason}
          aria-describedby={shownError !== null ? `${id}-error` : undefined}
          data-label-form-stop=""
        >
          Create label
        </DisabledReasonButton>
      </div>
    </form>
  );
}
