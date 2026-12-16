/**
 * Whose move a card is: the colour and the one line the board shows on it.
 *
 * Facts about the card's sessions come first and show at once; what the model
 * said about the rest (`judge.ts`) fills in later. Everything here is a pure
 * function of what it is given, so the clock is an argument.
 */

import type { DecorationTone, ExtensionApi, ExtensionSession, LaunchStatus } from "./prifly-api";
import { createHash } from "node:crypto";
import { linkedInOrder } from "./session-lookup";
import { isDoneColumn, type TrelloCard } from "./trello";
import type { World } from "./world";

/** The launcher this extension has. */
export const LAUNCHER = "card";

/** Whose move, as the model says it. */
export type Move = "reader" | "other" | "working" | "done" | "none";

export const MOVES: readonly Move[] = ["reader", "other", "working", "done", "none"];

/** The model's answer for one card, with the key of the facts it was given. */
export type Judged = { key: string; move: Move; line: string };

/** A line on the board is one line, at most this long. */
export const LINE_MAX = 80;

/** What a finished card says when its last item is too long for a line. */
const DONE_MAX = 60;

const TONES: Record<Exclude<Move, "none">, DecorationTone> = {
  reader: "critical",
  other: "warning",
  working: "info",
  done: "good",
};

/** One trimmed line of at most `max` characters; "" for anything that is not text or is blank. */
export function oneLine(text: unknown, max: number = LINE_MAX): string {
  if (typeof text !== "string") return "";
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** The status of a move; none for "none" and for a move with no words. */
export function statusOfMove(move: Move, line: unknown): LaunchStatus | null {
  if (move === "none") return null;
  const text = oneLine(line);
  return text === "" ? null : { tone: TONES[move], text };
}

const STOCKHOLM = "Europe/Stockholm";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The day, month and year of an instant on a Stockholm wall clock. */
function stockholm(at: number): { year: string; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: STOCKHOLM,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(at));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return { year: part("year"), month: Number(part("month")), day: Number(part("day")) };
}

/** "2026-12-17": the local day in Stockholm, which is what "today" means to the reader. */
export function stockholmDay(at: number): string {
  const { year, month, day } = stockholm(at);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** "17 Dec", the Stockholm date of an ISO time. */
export function stockholmDate(at: number): string {
  const { month, day } = stockholm(at);
  return `${day} ${MONTHS[month - 1] ?? ""}`;
}

/** Whether prifly's tray would call the session busy. */
export function isWorking(state: string): boolean {
  return state === "starting" || state === "working" || state === "agents";
}

/** " (1a2b3c4d)" or " (commit 1a2b3c4d)": 7 to 40 hex characters with a digit among them. */
const COMMIT_HASH =
  /\s*\((?:(?:commit|sha|hash|revision|rev|at|in|on)\s+)?`?(?=[0-9a-f]*\d)[0-9a-f]{7,40}`?\)/gi;

/** A line of a session's own brief without its commit hashes, which say nothing on a board. */
function briefLine(item: unknown, max?: number): string {
  return oneLine(typeof item === "string" ? item.replace(COMMIT_HASH, "") : item, max);
}

/** The last thing a session lists as done: a line of at most 60 characters, or "Finished". */
function doneText(sessions: readonly ExtensionSession[]): string {
  for (const session of [...sessions].reverse()) {
    const items = session.brief?.done ?? [];
    for (const item of [...items].reverse()) {
      const line = briefLine(item, Number.MAX_SAFE_INTEGER);
      if (line === "") continue;
      return line.length <= DONE_MAX ? line : "Finished";
    }
  }
  return "Finished";
}

/**
 * What needs no model: a finished card with a session, or a session working
 * on it now. A card with one of these is never asked about.
 */
export function settledStatus(
  column: string,
  sessions: readonly ExtensionSession[],
): LaunchStatus | null {
  if (sessions.length > 0 && isDoneColumn(column)) return { tone: "good", text: doneText(sessions) };
  if (sessions.some((session) => session.archived !== true && isWorking(session.state))) {
    return { tone: "info", text: "Being worked on" };
  }
  return null;
}

/**
 * The fallback, from the sessions that are not archived: what is blocked on
 * the reader, what is blocked, a snooze that has not ended, a question asked.
 */
export function briefStatus(
  sessions: readonly ExtensionSession[],
  now: number,
): LaunchStatus | null {
  const live = sessions.filter((session) => session.archived !== true);
  for (const [list, tone] of [
    ["blockedOnYou", "critical"],
    ["blocked", "warning"],
  ] as const) {
    for (const session of live) {
      for (const item of session.brief?.[list] ?? []) {
        const text = briefLine(item);
        if (text !== "") return { tone, text };
      }
    }
  }
  for (const session of live) {
    const until = Date.parse(session.snoozedUntil ?? "");
    if (!Number.isNaN(until) && until > now) {
      return { tone: "warning", text: `Snoozed until ${stockholmDate(until)}` };
    }
  }
  if (live.some((session) => session.asksYou === true)) {
    return { tone: "critical", text: "Waiting for you" };
  }
  return null;
}

/**
 * A card the model is being asked about now. Where prifly can turn a spinner
 * beside the words it does; an older one refuses the field and gets the words.
 */
export function busyStatus(api: ExtensionApi, text: string): LaunchStatus {
  const spins = api.features?.includes("launch-status-busy") === true;
  return { tone: "muted", text, ...(spins ? { busy: true } : {}) };
}

/** What one session says to the model, and what its facts are for the key. asksYou is left out on purpose. */
export type AskSession = {
  title: string;
  state: string;
  snoozedUntil: string | null;
  archived: boolean;
  done: string[];
  next: string[];
  blocked: string[];
  blockedOnYou: string[];
};

export function askSession(session: ExtensionSession): AskSession {
  const brief = session.brief;
  return {
    title: session.title,
    state: session.state,
    snoozedUntil: session.snoozedUntil ?? null,
    archived: session.archived === true,
    done: (brief?.done ?? []).slice(-8),
    next: brief?.next ?? [],
    blocked: brief?.blocked ?? [],
    blockedOnYou: brief?.blockedOnYou ?? [],
  };
}

/** One comment as the model gets it. */
export type AskComment = { by: string; at: string; text: string };

/** The part of a card the model gets without any comment: all the key is made of, with the day. */
export function askFacts(card: TrelloCard, column: string, sessions: readonly ExtensionSession[]) {
  return {
    title: card.name,
    column,
    labels: card.labels.map((label) => label.name || label.color || "").filter((name) => name !== ""),
    due: card.due,
    description: card.desc,
    dateLastActivity: card.dateLastActivity,
    sessions: sessions.map(askSession),
  };
}

/** The same card, the same sessions' facts and the same local day: the same key. */
export function cardKey(
  card: TrelloCard,
  column: string,
  sessions: readonly ExtensionSession[],
  now: number,
): string {
  const text = JSON.stringify([askFacts(card, column, sessions), stockholmDay(now)]);
  return createHash("sha1").update(text).digest("hex").slice(0, 20);
}

/** A card, where it is and its sessions, as the status needs them. */
export type CardContext = { column: string; sessions: ExtensionSession[] };

export function contextOf(at: World, card: TrelloCard): CardContext {
  return {
    column: at.lists.find((list) => list.id === card.idList)?.name ?? "",
    sessions: linkedInOrder(at.api, at.state.links, card.shortLink),
  };
}

/**
 * Whose move a card is, or null when nothing says. In order: a finished card
 * with a session, a session working on it, the model's answer for exactly
 * these facts, and then what the sessions themselves say.
 */
export function statusOf(
  card: TrelloCard,
  context: CardContext,
  stored: Judged | undefined,
  now: number,
): LaunchStatus | null {
  const settled = settledStatus(context.column, context.sessions);
  if (settled !== null) return settled;
  if (stored !== undefined && stored.key === cardKey(card, context.column, context.sessions, now)) {
    const judged = statusOfMove(stored.move, stored.line);
    if (judged !== null) return judged;
  }
  return briefStatus(context.sessions, now);
}
