import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
} from "react";
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import { SelectClipText } from "@/components/select-clip-text";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { clipTitleFromText } from "@/lib/clip-title";
import { required, useAppForm } from "@/lib/form";
import {
  useGlobalAutocrlf,
  useGlobalDefaultBranch,
  useGlobalIdentity,
  useLocalIdentity,
  useSetGlobalAutocrlf,
  useSetGlobalDefaultBranch,
  useSetGlobalIdentity,
  useSetLocalIdentity,
} from "@/lib/git/queries";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";

/** core.autocrlf choices; the sentinel "default" maps to an unset value (Base
 *  UI Select needs a non-empty item value). */
const AUTOCRLF_UNSET = "default";
const AUTOCRLF_OPTIONS = [
  { value: AUTOCRLF_UNSET, label: "Git default (unset)" },
  {
    value: "true",
    label: "True — check out CRLF, commit LF (recommended on Windows)",
  },
  {
    value: "input",
    label: "Input — commit LF, leave checkouts as-is (macOS/Linux)",
  },
  { value: "false", label: "False — no conversion either way" },
] as const;

/** Trigger labels — without them Base UI shows the raw config value ("input")
 *  instead of the explanatory option text. */
const AUTOCRLF_ITEMS: Record<string, string> = Object.fromEntries(
  AUTOCRLF_OPTIONS.map((o) => [o.value, o.label]),
);

const IDENTITY_FIELDS = ["name", "email"] as const;

/**
 * Global git identity (config --global user.name/email). Lives in gitconfig,
 * not app settings, so it applies immediately with its own Save — same
 * pattern as the API-key form.
 */
export function GitIdentitySection() {
  const identity = useGlobalIdentity();
  const setIdentity = useSetGlobalIdentity();

  const form = useAppForm({
    defaultValues: { name: "", email: "" },
    onSubmit: async ({ value }) => {
      try {
        const saved = { name: value.name.trim(), email: value.email.trim() };
        await setIdentity.mutateAsync(saved);
        // Not one the user typed in while this ran.
        for (const key of IDENTITY_FIELDS)
          if (form.getFieldValue(key) === value[key]) settle(key, saved[key]);
        toast.success("Git identity updated");
      } catch (e) {
        toastError(e);
      }
    },
  });

  /** Shows a saved value in a field, which counts as untouched from then on. */
  function settle(key: (typeof IDENTITY_FIELDS)[number], value: string) {
    // Takes the field's error too: a submit ahead of the first read leaves one.
    form.resetField(key);
    form.setFieldValue(key, value, {
      dontUpdateMeta: true,
      dontValidate: true,
    });
  }

  // What the user typed stays, however late the saved identity arrives: a deep link
  // puts the focus in Name before it is read.
  const seed = useEffectEvent((saved: { name: string; email: string }) => {
    for (const key of IDENTITY_FIELDS)
      if (!form.getFieldMeta(key)?.isDirty) settle(key, saved[key]);
  });
  useEffect(() => {
    if (identity.data) seed(identity.data);
  }, [identity.data]);

  const nameId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const landingFrame = useRef<number | null>(null);
  const settingsAnchor = useUiStore((s) => s.settingsAnchor);
  const clearSettingsAnchor = useUiStore((s) => s.clearSettingsAnchor);

  // A deep link lands here once: a frame after the scroll (a closing dialog's focus
  // return would steal an earlier focus) the Name field takes focus. No cleanup is
  // returned here: clearing the anchor re-runs this effect, which would cancel the
  // frame.
  useLayoutEffect(() => {
    if (settingsAnchor !== "git-identity") return;
    sectionRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    clearSettingsAnchor();
    if (landingFrame.current !== null)
      cancelAnimationFrame(landingFrame.current);
    landingFrame.current = requestAnimationFrame(() => {
      landingFrame.current = null;
      landFocus(document.getElementById(nameId));
    });
  }, [settingsAnchor, clearSettingsAnchor, nameId]);
  useEffect(
    () => () => {
      if (landingFrame.current !== null)
        cancelAnimationFrame(landingFrame.current);
    },
    [],
  );

  return (
    <section ref={sectionRef} className="scroll-mt-6 space-y-4">
      <div>
        <h2 className="text-sm font-medium">Git identity</h2>
        <p className="text-xs text-muted-foreground">
          The author on new commits in every repository (a repository's own git
          config can override it). Saved to your global git config and applied
          immediately.
        </p>
      </div>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          form.handleSubmit();
        }}
      >
        <div className="grid max-w-xl grid-cols-2 gap-3">
          <form.AppField
            name="name"
            validators={{ onChange: ({ value }) => required(value) }}
          >
            {(field) => (
              <field.TextField
                id={nameId}
                label="Name"
                placeholder="Your name"
              />
            )}
          </form.AppField>
          <form.AppField
            name="email"
            validators={{ onChange: ({ value }) => required(value) }}
          >
            {(field) => (
              <field.TextField label="Email" placeholder="you@example.com" />
            )}
          </form.AppField>
        </div>
        <form.AppForm>
          <form.SubmitButton>Save identity</form.SubmitButton>
        </form.AppForm>
      </form>
    </section>
  );
}

/**
 * Default branch for new repositories. Lives in global git config
 * (`init.defaultBranch`), not app settings, so it applies to a command-line
 * `git init` too and has its own Save — same pattern as the git-identity form.
 */
export function GitSection() {
  const defaultBranch = useGlobalDefaultBranch();
  const setDefaultBranch = useSetGlobalDefaultBranch();

  const form = useAppForm({
    defaultValues: { defaultBranch: "" },
    onSubmit: async ({ value }) => {
      try {
        await setDefaultBranch.mutateAsync(value.defaultBranch.trim());
        toast.success("Default branch updated");
      } catch (e) {
        toastError(e);
      }
    },
  });

  // Seed once git config arrives. "" (unset) is a valid value, so guard on
  // `!== undefined`, not truthiness. keepDefaultValues: otherwise the per-render
  // options sync clobbers the seeded value (untouched form).
  const seed = useEffectEvent((branch: string) =>
    form.reset({ defaultBranch: branch }, { keepDefaultValues: true }),
  );
  useEffect(() => {
    if (defaultBranch.data !== undefined) seed(defaultBranch.data);
  }, [defaultBranch.data]);

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-medium">Default branch</h2>
        <p className="text-xs text-muted-foreground">
          The branch new repositories start on — used by GitDesktop and a
          command-line <span className="font-mono">git init</span> alike. Saved
          to your global git config (init.defaultBranch) and applied
          immediately.
        </p>
      </div>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          form.handleSubmit();
        }}
      >
        <form.AppField
          name="defaultBranch"
          validators={{ onChange: ({ value }) => required(value) }}
        >
          {(field) => (
            <field.TextField
              label="Default branch for new repositories"
              placeholder="main"
              className="max-w-60 font-mono"
              warning={(value) =>
                value.startsWith("-") || value.trim().includes(" ")
                  ? "Branch names can't start with - or contain spaces."
                  : null
              }
            />
          )}
        </form.AppField>
        <form.AppForm>
          <form.SubmitButton>Save default branch</form.SubmitButton>
        </form.AppForm>
      </form>
    </section>
  );
}

/**
 * Global line-ending policy (`git config --global core.autocrlf`). A discrete
 * choice, so it applies on change — no Save button.
 */
export function LineEndingsSection() {
  const autocrlf = useGlobalAutocrlf();
  const setAutocrlf = useSetGlobalAutocrlf();

  // Map an unknown/unset stored value onto the "default" sentinel for display.
  const raw = autocrlf.data ?? "";
  const value = AUTOCRLF_OPTIONS.some((o) => o.value === raw)
    ? raw
    : AUTOCRLF_UNSET;

  async function change(next: string | null) {
    if (next === null) return;
    try {
      await setAutocrlf.mutateAsync(next === AUTOCRLF_UNSET ? "" : next);
      toast.success("Line-ending policy updated");
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-medium">Line endings</h2>
        <p className="text-xs text-muted-foreground">
          How git converts between CRLF and LF when you check out and commit
          files (core.autocrlf), saved to your global git config.
        </p>
      </div>
      <Select
        items={AUTOCRLF_ITEMS}
        value={value}
        onValueChange={change}
        disabled={autocrlf.isPending || setAutocrlf.isPending}
      >
        <SelectTrigger className="w-full max-w-md">
          {/* The trigger draws its value as a flex line clamp, which cuts without an ellipsis. */}
          <SelectValue
            className="block! min-w-0 flex-initial truncate"
            onMouseEnter={clipTitleFromText}
          />
        </SelectTrigger>
        <SelectContent className="max-w-[min(28rem,80vw)]">
          {AUTOCRLF_OPTIONS.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              <SelectClipText>{o.label}</SelectClipText>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </section>
  );
}

/**
 * Per-repository identity override (`git config --local user.name/email`) for
 * the open repo. Blank fields clear the override so the repo uses the global
 * identity. Only rendered when a repo is open.
 */
export function RepoIdentitySection({ repoPath }: { repoPath: string }) {
  const local = useLocalIdentity(repoPath);
  const global = useGlobalIdentity();
  const setLocal = useSetLocalIdentity(repoPath);

  const hasOverride = Boolean(local.data?.name || local.data?.email);
  const globalLabel =
    global.data?.name || global.data?.email
      ? `${global.data.name}${global.data.email ? ` <${global.data.email}>` : ""}`.trim()
      : "your global identity";

  const form = useAppForm({
    defaultValues: { name: "", email: "" },
    onSubmit: async ({ value }) => {
      const name = value.name.trim();
      const email = value.email.trim();
      if (Boolean(name) !== Boolean(email)) {
        toast.error(
          "Set both a name and an email, or clear both to use your global identity.",
        );
        return;
      }
      try {
        await setLocal.mutateAsync({ name, email });
        toast.success(
          name ? "Repository identity set" : "Using your global identity",
        );
      } catch (e) {
        toastError(e);
      }
    },
  });

  // Reseed when the override (or the repo) changes. local.data is always an
  // object once loaded — empty strings mean "no override". keepDefaultValues:
  // see GitSection.
  const seed = useEffectEvent((name: string, email: string) =>
    form.reset({ name, email }, { keepDefaultValues: true }),
  );
  useEffect(() => {
    if (local.data) seed(local.data.name, local.data.email);
  }, [local.data]);

  async function clear() {
    try {
      await setLocal.mutateAsync({ name: "", email: "" });
      seed("", "");
      toast.success("Using your global identity");
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-medium">This repository's identity</h2>
        <p className="text-xs text-muted-foreground">
          Override the commit author for this repository only (git config
          --local). Leave both blank to use {globalLabel}.
        </p>
      </div>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          form.handleSubmit();
        }}
      >
        <div className="grid max-w-xl grid-cols-2 gap-3">
          <form.AppField name="name">
            {(field) => (
              <field.TextField label="Name" placeholder="Your name" />
            )}
          </form.AppField>
          <form.AppField name="email">
            {(field) => (
              <field.TextField label="Email" placeholder="you@example.com" />
            )}
          </form.AppField>
        </div>
        <div className="flex items-center gap-2">
          <form.AppForm>
            <form.SubmitButton>Save override</form.SubmitButton>
          </form.AppForm>
          {hasOverride && (
            <Button type="button" variant="outline" size="sm" onClick={clear}>
              Use global identity
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}
