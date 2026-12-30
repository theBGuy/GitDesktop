import { isMac } from "./binding";
import {
  ACTIONS,
  type ActionId,
  isActionHere,
  resolveDefaultBinding,
} from "./registry";

/** THE default for an action on this platform; every reader of a default goes
 *  through it (the `raw-default-binding-read` guard bans a member read). */
export function defaultBindingOf(action: {
  id: string;
  defaultBinding: string | null;
}): string | null {
  return resolveDefaultBinding(action, isMac);
}

/**
 * The binding every action answers to under `overrides`, on this platform: THE
 * one place an override is resolved against a default. An action's own
 * override wins (null = explicitly unbound); otherwise its default, except that
 * a default yields, reading as unassigned, when another current action's
 * non-null override holds the same chord. An override stored under an id that
 * is no current action, or no action on this system (`isActionHere`), shadows
 * nothing, and such an action reads null whatever its default. An override that
 * is neither a string nor null counts as absent, as does a container that is no
 * plain object: the settings file is hand-editable and the map's entries are not
 * healed, while every resolved binding must be a string or null (the formatting
 * helpers need a string).
 */
export function effectiveBindings(
  overrides: Readonly<Record<string, string | null>> | undefined,
): Map<ActionId, string | null> {
  const table: unknown = overrides;
  const own = (id: string): string | null | undefined => {
    if (
      typeof table !== "object" ||
      table === null ||
      Array.isArray(table) ||
      !Object.hasOwn(table, id)
    )
      return undefined;
    const value: unknown = (table as Record<string, unknown>)[id];
    return typeof value === "string" || value === null ? value : undefined;
  };
  const overridden = new Set<string>();
  for (const action of ACTIONS) {
    if (!isActionHere(action.id)) continue;
    const override = own(action.id);
    if (typeof override === "string") overridden.add(override);
  }
  const map = new Map<ActionId, string | null>();
  for (const action of ACTIONS) {
    if (!isActionHere(action.id)) {
      map.set(action.id, null);
      continue;
    }
    const override = own(action.id);
    if (override !== undefined) {
      map.set(action.id, override);
      continue;
    }
    const def = defaultBindingOf(action);
    map.set(action.id, def !== null && overridden.has(def) ? null : def);
  }
  return map;
}
