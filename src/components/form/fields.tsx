import { type ComponentProps, type ReactNode, useEffect, useId } from "react";
import type { MarkdownHostedImages } from "@/components/markdown/markdown";
import { MarkdownEditor } from "@/components/markdown-editor";
import { SelectClipText } from "@/components/select-clip-text";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { EditorExpand } from "@/components/use-expandable-editor";
import type { MentionSource } from "@/features/conversations/useMentionCandidates";
import type { DraftAttachmentsHandle } from "@/lib/attachments/use-draft-attachments";
import { clipTitleFromText } from "@/lib/clip-title";
import { useFieldContext } from "@/lib/form-context";

/**
 * Bound form fields (used as `<field.TextField …/>` inside
 * `<form.AppField>`). Validation follows the app's quiet style: validators
 * gate the submit button and print no error. The inline text is optional: a
 * `warning` that follows the value and never blocks, e.g. "Will be created as
 * my-branch", and on a TextField a fixed `hint`.
 */

function FieldWarning({
  value,
  warning,
}: {
  value: string;
  warning?: (value: string) => string | null;
}) {
  const message = warning?.(value);
  if (!message) return null;
  return <p className="text-xs text-warning">{message}</p>;
}

export function TextField({
  label,
  placeholder,
  type,
  autoFocus,
  disabled,
  readOnly,
  className,
  warning,
  hint,
  id,
}: {
  label?: ReactNode;
  placeholder?: string;
  type?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  /** Freezes the value but keeps the input focusable — for a hold that can
   *  start while the input has focus (an Enter submit), where `disabled` would
   *  drop focus to the body. */
  readOnly?: boolean;
  className?: string;
  warning?: (value: string) => string | null;
  /** Fixed help under the input, read by a screen reader with the field. */
  hint?: string;
  /** Override the auto-generated input id — for call sites that render their
   *  own label outside the field and need to target the input via `htmlFor`. */
  id?: string;
}) {
  const field = useFieldContext<string>();
  const autoId = useId();
  const inputId = id ?? autoId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  return (
    <div className="space-y-2">
      {label && <Label htmlFor={inputId}>{label}</Label>}
      <Input
        id={inputId}
        type={type}
        placeholder={placeholder}
        autoFocus={autoFocus}
        disabled={disabled}
        readOnly={readOnly}
        className={className}
        autoComplete="off"
        aria-describedby={hintId}
        value={field.state.value}
        onChange={(e) => field.handleChange(e.target.value)}
        onBlur={field.handleBlur}
      />
      {hint && (
        <p id={hintId} className="text-[11px] text-muted-foreground">
          {hint}
        </p>
      )}
      <FieldWarning value={field.state.value} warning={warning} />
    </div>
  );
}

export function TextareaField({
  label,
  placeholder,
  rows,
  disabled,
  readOnly,
  className,
}: {
  label?: ReactNode;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  /** Freezes the value but keeps the textarea focusable — for a hold that can
   *  start while it has focus, where `disabled` would drop focus to the body. */
  readOnly?: boolean;
  className?: string;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  return (
    <div className="space-y-2">
      {label && <Label htmlFor={id}>{label}</Label>}
      <Textarea
        id={id}
        placeholder={placeholder}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        className={className}
        value={field.state.value}
        onChange={(e) => field.handleChange(e.target.value)}
        onBlur={field.handleBlur}
      />
    </div>
  );
}

type MarkdownFieldLayout = "fill" | "fit" | "flow";

/** Expanded, the field fills the dialog body's column; a collapsed long-form
 *  field of an expandable dialog fits the body's room; any other flows. */
function markdownFieldLayout(
  longForm: boolean | undefined,
  expand: EditorExpand | undefined,
): MarkdownFieldLayout {
  if (expand?.expanded === true) return "fill";
  return longForm === true && expand !== undefined ? "fit" : "flow";
}

// Fitting, the field renders no box, so its label and editor rows are items of
// the body's flex column; the body's `space-y-4` margin on the field is lost
// with its box, so the field puts it on its next sibling's top.
const MARKDOWN_FIELD_CLASS: Record<MarkdownFieldLayout, string> = {
  fill: "flex flex-1 flex-col gap-2",
  fit: "contents space-y-2 [&+*]:mt-4",
  flow: "space-y-2",
};

export function MarkdownField({
  label,
  placeholder,
  rows,
  disabled,
  readOnly,
  longForm,
  expand,
  textareaClassName,
  actions,
  mentions,
  attachments,
  hostedImages,
  streaming,
}: {
  label?: ReactNode;
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  /** Keeps focus but edits nothing; see `MarkdownEditor`. */
  readOnly?: boolean;
  /** Long-form description sizing; see `MarkdownEditor`. */
  longForm?: boolean;
  /** The hosting dialog's expand toggle (`useExpandableEditor`). Expanded, the
   *  field and its editor fill the flex column the dialog's body becomes. */
  expand?: EditorExpand;
  textareaClassName?: string;
  actions?: ReactNode;
  /** Opt in to `@`/`#`/`!` autocomplete — only forms whose forge autolinks the
   *  completed reference pass one. */
  mentions?: MentionSource;
  /** Opt in to image attachments; see `MarkdownEditor`. */
  attachments?: DraftAttachmentsHandle;
  /** Preview's hosted-image source; see `MarkdownEditor`. */
  hostedImages?: MarkdownHostedImages;
  /** A generator is still writing the value; see `MarkdownEditor`. */
  streaming?: boolean;
}) {
  const field = useFieldContext<string>();
  const id = useId();
  const layout = markdownFieldLayout(longForm, expand);
  return (
    // No `min-h-0` while filling: `min-height: auto` floors the field at its
    // label plus the editor's own minimum, so a short window scrolls the body
    // and the editor never paints over the fields below.
    <div className={MARKDOWN_FIELD_CLASS[layout]}>
      {label && (
        <Label
          htmlFor={id}
          className={layout === "fit" ? "shrink-0" : undefined}
        >
          {label}
        </Label>
      )}
      <MarkdownEditor
        id={id}
        placeholder={placeholder}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        fill={layout === "fill"}
        fit={layout === "fit"}
        longForm={longForm}
        expand={expand}
        textareaClassName={textareaClassName}
        actions={actions}
        mentions={mentions}
        attachments={attachments}
        hostedImages={hostedImages}
        streaming={streaming}
        value={field.state.value}
        onChange={field.handleChange}
      />
    </div>
  );
}

export function CheckboxField({
  label,
  disabled,
  className,
}: {
  label: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const field = useFieldContext<boolean>();
  return (
    <label
      className={
        className ??
        "flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
      }
    >
      <Checkbox
        checked={field.state.value}
        disabled={disabled}
        onCheckedChange={(checked) => field.handleChange(checked === true)}
        onBlur={field.handleBlur}
      />
      {label}
    </label>
  );
}

/** The presentational half of {@link SelectField}: label + items-mapped select,
 *  driven by a plain value/onChange pair. Split out so surfaces with no bound
 *  form field (e.g. a picker injected into a dialog's slot) get the same control
 *  instead of re-implementing it. */
export function SelectControl({
  label,
  items,
  value,
  onValueChange,
  disabled,
  disabledItems,
  order,
  annotations,
  sizeToContent = false,
  placeholder,
}: {
  label?: ReactNode;
  /** value → display label; rendered in the object's key order unless `order`
   *  overrides it. */
  items: Record<string, string>;
  /** The selected key; "" (or a key absent from `items`) shows no selection. */
  value: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  /** Option keys rendered as disabled rows — unselectable and skipped by
   *  typeahead, though arrow-key highlight still visits them (aria-disabled). */
  disabledItems?: ReadonlySet<string>;
  /** Explicit option order. `items` is an object, so integer-like keys sort
   *  ahead of the rest whatever order it was built in — any caller whose values
   *  can be all-digits (logins, slugs) passes the order it means. Must hold
   *  exactly the keys of `items`, no extras or duplicates. */
  order?: readonly string[];
  /** Optional per-option trailing content (e.g. status chips), keyed by value.
   *  Rendered after a truncating label; keys with no entry render label-only.
   *  Never surfaces in the closed trigger — that reads the `items` map. */
  annotations?: Record<string, ReactNode>;
  /** Let the options popup grow to its widest option (floored at the trigger
   *  width, capped at 28rem) instead of clamping to the trigger — for long
   *  values like branch names. Overlong options truncate with an ellipsis. */
  sizeToContent?: boolean;
  /** Text the closed trigger shows while no value is selected. */
  placeholder?: string;
}) {
  const id = useId();
  // Opt-in rich rows: wrap the label so it can truncate and leave room for a
  // trailing annotation. Plain callers keep the exact prior markup.
  const rich = sizeToContent || annotations !== undefined;
  const entries: [string, string][] = order
    ? order.map((optionValue) => [
        optionValue,
        items[optionValue] ?? optionValue,
      ])
    : Object.entries(items);
  // A mismatched `order` is never repaired here: a key it omits is dropped, a key
  // only it holds renders its raw value as the label, and nothing is reordered —
  // silently fixing a caller's bug would hide a wrong list from the user. Today's
  // callers derive `order` and `items` from one source, so this guards future ones.
  // In an effect, not the render body (StrictMode double-invokes render); the
  // literal `import.meta.env.DEV` leads the `&&` so Vite drops the whole block.
  useEffect(() => {
    if (import.meta.env.DEV && order) {
      const missing = Object.keys(items).filter((k) => !order.includes(k));
      const extra = order.filter((k) => !(k in items));
      const duplicate = order.filter((k, i) => order.indexOf(k) !== i);
      if (missing.length || extra.length || duplicate.length) {
        console.warn("SelectControl: `order` does not match `items`", {
          label,
          missing,
          extra,
          duplicate,
        });
      }
    }
  }, [items, order, label]);
  return (
    <div className="space-y-2">
      {label && <Label htmlFor={id}>{label}</Label>}
      <Select
        items={items}
        value={value || null}
        onValueChange={(v) => {
          if (v) onValueChange(v);
        }}
        disabled={disabled}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue
            placeholder={placeholder}
            onMouseEnter={clipTitleFromText}
          />
        </SelectTrigger>
        <SelectContent
          {...(sizeToContent
            ? {
                // Break free of the trigger-anchored width so the list can size
                // to its longest option (min = trigger width, max = 28rem).
                alignItemWithTrigger: false,
                className: "w-auto min-w-(--anchor-width) max-w-[28rem]",
              }
            : {})}
        >
          {entries.map(([optionValue, display]) =>
            rich ? (
              <SelectItem
                key={optionValue}
                value={optionValue}
                disabled={disabledItems?.has(optionValue)}
                // The vendored ItemText wrapper is `flex-1 shrink-0` and its
                // intrinsic floor grows with its nowrap content, so a `truncate`
                // child never clips; letting the item's first child shrink is
                // what ellipsizes the label while the popup still sizes to its
                // widest option. Tag-agnostic on purpose: the element type is
                // Base UI's to change, only the first-child position is ours.
                className="*:first:min-w-0 *:first:shrink"
              >
                <span
                  className="min-w-0 flex-1 truncate"
                  onMouseEnter={clipTitleFromText}
                >
                  {display}
                </span>
                {/* Own entries only: a branch can be named "__proto__". */}
                {annotations && Object.hasOwn(annotations, optionValue)
                  ? annotations[optionValue]
                  : null}
              </SelectItem>
            ) : (
              <SelectItem
                key={optionValue}
                value={optionValue}
                disabled={disabledItems?.has(optionValue)}
              >
                <SelectClipText>{display}</SelectClipText>
              </SelectItem>
            ),
          )}
        </SelectContent>
      </Select>
    </div>
  );
}

/** {@link SelectControl} driven by the enclosing bound form field — see there
 *  for what each prop does. */
export function SelectField({
  label,
  items,
  disabled,
  disabledItems,
  order,
  annotations,
  sizeToContent = false,
  placeholder,
}: Omit<ComponentProps<typeof SelectControl>, "value" | "onValueChange">) {
  const field = useFieldContext<string>();
  return (
    <SelectControl
      label={label}
      items={items}
      value={field.state.value}
      onValueChange={(v) => field.handleChange(v)}
      disabled={disabled}
      disabledItems={disabledItems}
      order={order}
      annotations={annotations}
      sizeToContent={sizeToContent}
      placeholder={placeholder}
    />
  );
}
