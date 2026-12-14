import type { DecorationAction } from "./prifly-api";

/**
 * "Link to session…": prifly opens its session picker — every session,
 * searchable — and `action` gets the chosen one, so a session that was not
 * started from the card can carry its chip.
 */
export const LINK_ACTION: DecorationAction = {
  id: "link",
  label: "Link to session…",
  pick: "session",
};

/** The card's menu with the link rows just before "Archive card", the destructive one. */
export function withLink<T extends { id: string }>(actions: readonly T[], ...links: T[]): T[] {
  const at = actions.findIndex((action) => action.id === "archive");
  return at === -1 ? [...actions, ...links] : [...actions.slice(0, at), ...links, ...actions.slice(at)];
}
