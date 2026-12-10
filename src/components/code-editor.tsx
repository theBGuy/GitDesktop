import { StreamLanguage } from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import CodeMirror, { EditorView, Prec } from "@uiw/react-codemirror";
import {
  eventToBinding,
  firesInEditable,
  YIELDS_CHORD_ATTR,
} from "@/lib/hotkeys/binding";
import { useIsDark } from "@/lib/use-is-dark";
import { cn } from "@/lib/utils";

const shellLanguage = StreamLanguage.define(shell);

/** Ahead of every keymap, a handler that claims `chord` so none runs it.
 *  CodeMirror then prevents the event's default, which the content's
 *  {@link YIELDS_CHORD_ATTR} tells the dialog's matcher to disregard. */
function yieldExtensions(chord: string) {
  return [
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (e) => eventToBinding(e) === chord,
      }),
    ),
    EditorView.contentAttributes.of({ [YIELDS_CHORD_ATTR]: chord }),
  ];
}

/**
 * A small CodeMirror 6 editor. Defaults to shell highlighting (git hooks are
 * shell scripts); wrap it in a sized container — it fills its parent's height.
 */
export function CodeEditor({
  value,
  onChange,
  readOnly,
  className,
  wrap = false,
  yieldChord = null,
}: {
  value: string;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  className?: string;
  /** Soft-wrap long lines instead of scrolling horizontally. */
  wrap?: boolean;
  /** A chord (binding notation) the hosting dialog answers from this box, such
   *  as Generate's effective binding: no keymap of the editor content sees it,
   *  so its own use of the key (Ctrl/Cmd+G's find next) gives way. The search
   *  panel's field sits outside the content and keeps its own keymap, so there
   *  Ctrl/Cmd+G is still find next and the dialog doesn't answer. Only a chord
   *  that can fire in a text field is taken; anything else keeps every keymap. */
  yieldChord?: string | null;
}) {
  const isDark = useIsDark();
  const yielded =
    yieldChord !== null && firesInEditable(yieldChord) ? yieldChord : null;
  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      readOnly={readOnly}
      theme={isDark ? "dark" : "light"}
      height="100%"
      extensions={[
        shellLanguage,
        ...(wrap ? [EditorView.lineWrapping] : []),
        ...(yielded === null ? [] : yieldExtensions(yielded)),
      ]}
      basicSetup={{ foldGutter: false, highlightActiveLineGutter: false }}
      className={cn(
        "h-full overflow-hidden rounded-md border text-xs [&_.cm-editor]:h-full [&_.cm-focused]:outline-none",
        className,
      )}
    />
  );
}
