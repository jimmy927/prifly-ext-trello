/**
 * A session whose title says "Trello 12" belongs to card number 12 on the
 * chosen board: the number Trello shows on the card, not its short link.
 *
 * Whole words only: "xTrello 12", "Trello 12b" and "Trello 2.0" are not card
 * numbers, and neither is a bare "12" or "#12".
 */

import type { State } from "./world";

const TITLE_NUMBER = /(?<![\p{L}\p{N}_])trello[ \t]+(\d+)(?![\p{L}\p{N}_]|[.,]\d)/giu;

/** Every card number a title names, once each. */
export function cardNumbers(title: string): number[] {
  const found = new Set<number>();
  for (const match of title.matchAll(TITLE_NUMBER)) {
    const number = Number(match[1]);
    if (Number.isSafeInteger(number)) found.add(number);
  }
  return [...found];
}

/**
 * The session and card pairs the titles name that are not linked yet and that
 * the reader did not unlink by hand. Cards with no number are never matched.
 */
export function titleLinks(
  sessions: readonly { id: string; title: string }[],
  cards: readonly { shortLink: string; idShort?: number | undefined }[],
  state: Pick<State, "links" | "unlinked">,
): [sessionId: string, shortLink: string][] {
  const pairs: [string, string][] = [];
  for (const session of sessions) {
    for (const number of cardNumbers(session.title)) {
      for (const card of cards) {
        if (card.idShort !== number) continue;
        if (state.links[session.id]?.includes(card.shortLink) === true) continue;
        if (state.unlinked[session.id]?.includes(card.shortLink) === true) continue;
        pairs.push([session.id, card.shortLink]);
      }
    }
  }
  return pairs;
}
