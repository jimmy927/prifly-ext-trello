/**
 * The model fills in whose move the rest of the cards are, a while after the
 * board is drawn.
 *
 * `choices()` never waits for any of this: `consider()` is called from it and
 * returns at once, starting at most one background run. A run reads the
 * board's comments in one call, asks once for up to 40 cards, checks what came
 * back and keeps it (in memory and in `api.state`). It tells prifly to ask
 * `choices` again when the ask starts, so its cards say so, and when it ends.
 * Nobody calls `choices` again by itself, so a run that leaves cards over, or
 * a wait that is about to end, arms one timer that does.
 *
 * What goes to the model: card titles, descriptions, comments and the
 * sessions' status lines, to the model set for the Balanced tier in prifly's
 * Settings, Models. What comes back is checked here; none of it, and none of
 * what was sent, is ever logged.
 */

import { type Ask, askQueue } from "./ask-queue";
import {
  type AskComment,
  askFacts,
  cardKey,
  contextOf,
  type Judged,
  LAUNCHER,
  MOVES,
  type Move,
  oneLine,
  settledStatus,
  statusOf,
  stockholmDay,
} from "./card-status";
import { SCHEMA, SYSTEM } from "./judge-prompt";
import type { ExtensionApi, LlmAnswer } from "./prifly-api";
import { boardComments, type BoardComment, type TrelloCard } from "./trello";
import { creds, ready, type World } from "./world";

/** The document the answers are kept in. */
export const JUDGEMENTS_DOC = "judgements";

export const MOST_CARDS = 40;
const WAIT_AFTER_ASK = 2 * 60_000;
const WAIT_AFTER_FAILURE = 10 * 60_000;
const WAIT_NO_MODEL = 60 * 60_000;
const RECENT_MS = 60 * 24 * 60 * 60_000;
const NEWEST_COMMENTS = 6;
const COMMENT_CHARS = 1500;
const DESCRIPTION_CHARS = 1200;

export type JudgeOptions = {
  world: () => World | null;
  /** The model, shared with whoever else in the extension asks it (`ask-queue.ts`). */
  ask?: Ask;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export type Judge = {
  /** What the model last said about this card, whatever its key. */
  stored(shortLink: string): Judged | undefined;
  /** The model is being asked about this card now: the board says so on it. */
  asking(shortLink: string): boolean;
  /** Starts a run in the background when some card is due; never waits for it. */
  consider(): void;
  /** After this nothing is stored, called or armed. */
  stop(): void;
};

/** Whether this prifly lets the extension ask a model and tell the board it changed. */
export function canJudge(api: ExtensionApi): boolean {
  const features = api.features ?? [];
  return (
    features.includes("launch-status") &&
    features.includes("llm-ask") &&
    api.llm !== undefined &&
    api.state !== undefined &&
    typeof api.launchChanged === "function"
  );
}

/** The kept answers, as a stored document holds them; whatever is not an answer is dropped. */
export function parseJudgements(value: unknown): Map<string, Judged> {
  const kept = new Map<string, Judged>();
  const answers = (value as { answers?: unknown } | null | undefined)?.answers;
  if (typeof answers !== "object" || answers === null) return kept;
  for (const [card, raw] of Object.entries(answers)) {
    const entry = raw as Partial<Judged> | null;
    if (typeof entry !== "object" || entry === null) continue;
    const { key, move, line } = entry;
    if (typeof key !== "string" || typeof line !== "string") continue;
    if (!MOVES.includes(move as Move)) continue;
    kept.set(card, { key, move: move as Move, line });
  }
  return kept;
}

/**
 * The answer, checked: null when it is not JSON or not the shape asked for.
 * A card it does not know is ignored, a move it does not know is dropped, a
 * move with no words is none, the first answer for a card wins.
 */
export function parseAnswer(text: string, asked: ReadonlySet<string>): Map<string, Omit<Judged, "key">> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const cards = (parsed as { cards?: unknown } | null)?.cards;
  if (!Array.isArray(cards)) return null;
  const answers = new Map<string, Omit<Judged, "key">>();
  for (const raw of cards) {
    if (typeof raw !== "object" || raw === null) return null;
    const { card, move, line } = raw as Record<string, unknown>;
    if (typeof card !== "string" || typeof move !== "string" || typeof line !== "string") return null;
    if (!asked.has(card) || answers.has(card)) continue;
    if (!MOVES.includes(move as Move)) continue;
    const words = oneLine(line);
    answers.set(card, move === "none" || words === "" ? { move: "none", line: "" } : { move: move as Move, line: words });
  }
  return answers;
}

/** The newest comments of one card, oldest first, as the model gets them. */
export function askComments(comments: readonly BoardComment[], member: string): AskComment[] {
  return [...comments]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, NEWEST_COMMENTS)
    .reverse()
    .map((comment) => ({
      by: member !== "" && comment.username.toLowerCase() === member.toLowerCase() ? "the reader" : comment.by,
      at: comment.at,
      text: comment.text.slice(0, COMMENT_CHARS),
    }));
}

/** A reason for a run's end: logged, and what decides how long to wait. */
type Outcome = "ok" | "nothing" | "no-model" | "not-allowed" | "capped" | "failed" | "bad-answer" | "threw" | "comments-failed";

export async function createJudge(api: ExtensionApi, options: JudgeOptions): Promise<Judge> {
  const now = options.now ?? Date.now;
  const ask = options.ask ?? askQueue(api);
  const setTimer = options.setTimer ?? ((run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let memory = new Map<string, Judged>();
  try {
    memory = parseJudgements(await api.state?.get<unknown>(JUDGEMENTS_DOC));
  } catch {
    api.log("judgements_unreadable");
  }
  let stopped = false;
  let running = false;
  let timer: unknown = null;
  let nextAllowed = 0;
  let hourLong = false;
  /** The cards of the ask under way. */
  let asking: ReadonlySet<string> = new Set();

  const redraw = (): void => {
    try {
      api.launchChanged?.(LAUNCHER);
    } catch {
      api.log("launch_changed_failed");
    }
  };

  const alive = (at: World): boolean => !stopped && options.world() === at && creds(at) !== null;

  const persist = async (): Promise<void> => {
    const answers = Object.fromEntries(memory);
    await api.state?.update<unknown>(JUDGEMENTS_DOC, () => ({ answers }));
  };

  /** What is not answered yet for these facts, the cards the reader ignored left out. */
  const due = (at: World, t: number): { card: TrelloCard; key: string }[] => {
    const ignored = new Set(at.state.ignored);
    return at.cards.flatMap((card) => {
      if (ignored.has(card.shortLink)) return [];
      const context = contextOf(at, card);
      if (settledStatus(context.column, context.sessions) !== null) return [];
      const key = cardKey(card, context.column, context.sessions, t);
      return memory.get(card.shortLink)?.key === key ? [] : [{ card, key }];
    });
  };

  const arm = (t: number): void => {
    if (timer !== null || stopped || hourLong) return;
    timer = setTimer(() => {
      timer = null;
      if (!stopped) redraw();
    }, Math.max(0, nextAllowed - t));
  };

  const statuses = (at: World, t: number): Map<string, string> =>
    new Map(
      at.cards.map((card) => {
        const status = statusOf(card, contextOf(at, card), memory.get(card.shortLink), t);
        return [card.shortLink, status === null ? "" : `${status.tone}|${status.text}`];
      }),
    );

  const remember = (at: World, answers: Map<string, Judged>, prune: boolean): boolean => {
    const t = now();
    const before = statuses(at, t);
    for (const [card, answer] of answers) memory.set(card, answer);
    // Only against a board that loaded and is still the one asked about: an
    // empty list or a switched board is no reason to forget anything.
    if (prune && at.cards.length > 0) {
      const onBoard = new Set(at.cards.map((card) => card.shortLink));
      for (const card of [...memory.keys()]) if (!onBoard.has(card)) memory.delete(card);
    }
    const after = statuses(at, t);
    return [...after].some(([card, status]) => before.get(card) !== status);
  };

  const run = async (at: World): Promise<void> => {
    const started = now();
    const board = at.state.board;
    let outcome: Outcome = "nothing";
    let asked = 0;
    try {
      if (timer !== null) clearTimer(timer);
      timer = null;
      const today = stockholmDay(started);
      const open = due(at, started).sort(
        (a, b) => Date.parse(b.card.dateLastActivity) - Date.parse(a.card.dateLastActivity),
      );
      const keys = new Map(open.map((entry) => [entry.card.shortLink, entry.key]));
      const sessionsOf = new Map(open.map((entry) => [entry.card.shortLink, contextOf(at, entry.card)]));
      const none = new Map<string, Judged>();
      const settleNone = (shortLink: string) =>
        none.set(shortLink, { key: keys.get(shortLink) ?? "", move: "none", line: "" });
      // No session and no comment: nothing to look at, and not looked at again.
      const candidates = open.filter(({ card }) => {
        const hasSession = (sessionsOf.get(card.shortLink)?.sessions.length ?? 0) > 0;
        if (hasSession || card.badges.comments > 0) return true;
        settleNone(card.shortLink);
        return false;
      });
      let comments: BoardComment[] = [];
      const auth = creds(at);
      if (candidates.some(({ card }) => card.badges.comments > 0) && auth !== null) {
        try {
          comments = await boardComments(board, auth);
        } catch {
          outcome = "comments-failed";
        }
      }
      if (!alive(at)) return;
      if (outcome === "comments-failed") {
        nextAllowed = now() + WAIT_AFTER_FAILURE;
        hourLong = false;
        remember(at, none, false);
        await persist();
        return;
      }
      const byCard = new Map<string, BoardComment[]>();
      for (const comment of comments) byCard.set(comment.card, [...(byCard.get(comment.card) ?? []), comment]);
      const askable = candidates.filter(({ card }) => {
        const hasSession = (sessionsOf.get(card.shortLink)?.sessions.length ?? 0) > 0;
        const recent = (byCard.get(card.shortLink) ?? []).some((comment) => started - Date.parse(comment.at) <= RECENT_MS);
        if (hasSession || recent) return true;
        settleNone(card.shortLink);
        return false;
      });
      const batch = askable.slice(0, MOST_CARDS);
      asked = batch.length;
      let changed = false;
      let answered: Map<string, Judged> = new Map();
      if (batch.length > 0) {
        const input = {
          today,
          cards: batch.map(({ card }) => {
            const context = sessionsOf.get(card.shortLink);
            const facts = askFacts(card, context?.column ?? "", context?.sessions ?? []);
            return {
              card: card.shortLink,
              title: facts.title,
              column: facts.column,
              labels: facts.labels,
              due: facts.due,
              description: card.desc.slice(0, DESCRIPTION_CHARS),
              comments: askComments(byCard.get(card.shortLink) ?? [], at.state.member),
              sessions: facts.sessions,
            };
          }),
        };
        asking = new Set(batch.map(({ card }) => card.shortLink));
        redraw();
        let answer: LlmAnswer | null = null;
        try {
          answer = await ask({ tier: "balanced", system: SYSTEM, schema: SCHEMA, prompt: JSON.stringify(input) });
        } catch {
          outcome = "threw";
        }
        if (!alive(at)) return;
        if (answer !== null && !answer.ok) outcome = answer.code;
        if (answer?.ok === true) {
          const parsed = parseAnswer(answer.text, new Set(batch.map(({ card }) => card.shortLink)));
          if (parsed === null) outcome = "bad-answer";
          else {
            outcome = "ok";
            for (const { card } of batch) {
              const said = parsed.get(card.shortLink) ?? { move: "none" as const, line: "" };
              answered.set(card.shortLink, { key: keys.get(card.shortLink) ?? "", ...said });
            }
          }
        }
        const t = now();
        hourLong = outcome === "no-model" || outcome === "not-allowed";
        nextAllowed = t + (outcome === "ok" ? WAIT_AFTER_ASK : hourLong ? WAIT_NO_MODEL : WAIT_AFTER_FAILURE);
      }
      answered = new Map([...none, ...answered]);
      changed = remember(at, answered, options.world() === at && at.state.board === board);
      await persist();
      // Cards that said they were being asked about are drawn again below.
      if (changed && asking.size === 0 && alive(at)) redraw();
    } finally {
      running = false;
      // However the ask ended, no card goes on saying it is under way.
      if (asking.size > 0) {
        asking = new Set();
        if (!stopped) redraw();
      }
      if (!stopped) {
        api.log("judged", { cards: asked, ms: Math.max(0, now() - started), outcome });
        // Cards left over, or the same ones after a failure: ask again when the wait ends.
        const live = options.world();
        if (live === at && alive(at) && due(at, now()).length > 0 && now() < nextAllowed) arm(now());
      }
    }
  };

  return {
    stored: (shortLink) => memory.get(shortLink),
    asking: (shortLink) => asking.has(shortLink),
    consider() {
      if (stopped) return;
      const at = options.world();
      if (at === null || !ready(at)) return;
      const t = now();
      const open = due(at, t);
      if (open.length === 0) return;
      if (running) return;
      if (t < nextAllowed) {
        // Cards that need no model are settled now, a wait or not.
        const quiet = open.filter(({ card }) => contextOf(at, card).sessions.length === 0 && card.badges.comments === 0);
        if (quiet.length > 0) {
          remember(at, new Map(quiet.map(({ card, key }) => [card.shortLink, { key, move: "none" as const, line: "" }])), false);
          persist().catch(() => api.log("judgements_not_stored"));
        }
        if (open.length > quiet.length) arm(t);
        return;
      }
      running = true;
      run(at).catch(() => {
        running = false;
        api.log("judge_crashed");
      });
    },
    stop() {
      stopped = true;
      asking = new Set();
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
