import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { askComments, createJudge, type Judge, JUDGEMENTS_DOC, MOST_CARDS, parseAnswer, parseJudgements } from "./judge";
import { fakePrifly, type FakePrifly } from "./fake-prifly";
import type { ExtensionSession, LlmAnswer, LlmRequest } from "./prifly-api";
import type { BoardComment, TrelloCard } from "./trello";
import { load, type World } from "./world";

const realFetch = globalThis.fetch;
const START = Date.parse("2026-12-14T10:00:00Z");
const MIN = 60_000;

const LISTS = [
  { id: "l1", name: "Doing" },
  { id: "l2", name: "Done" },
];

const card = (id: string, extra: Partial<TrelloCard> = {}): TrelloCard =>
  ({
    id,
    shortLink: id,
    idShort: Number(id.replace(/\D/g, "")) || 1,
    name: `Title of ${id}`,
    desc: "",
    url: `https://trello.com/c/${id}`,
    idList: "l1",
    due: null,
    dueComplete: false,
    dateLastActivity: "2026-12-10T10:00:00Z",
    labels: [],
    members: [],
    badges: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
    ...extra,
  }) as TrelloCard;

const session = (id: string, extra: Partial<ExtensionSession> = {}): ExtensionSession => ({
  id,
  title: `Session ${id}`,
  cwd: "/x",
  state: "idle",
  ...extra,
});

const comment = (cardId: string, text: string, daysAgo: number, username = "anna"): BoardComment => ({
  card: cardId,
  at: new Date(START - daysAgo * 86_400_000).toISOString(),
  by: `Name ${username}`,
  username,
  text,
});

type Setup = {
  fake?: FakePrifly;
  cards: TrelloCard[];
  links?: Record<string, string[]>;
  sessions?: ExtensionSession[];
  comments?: BoardComment[];
  /** What the model says for a card id; left out, the reader's move. */
  moves?: Record<string, [string, string]>;
  llm?: (request: LlmRequest) => Promise<LlmAnswer> | LlmAnswer;
};

let commentFetches = 0;
let commentsFail = false;
let comments: BoardComment[] = [];

beforeEach(() => {
  commentFetches = 0;
  commentsFail = false;
  comments = [];
  globalThis.fetch = (async (input: Request | string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/1/boards/b1/actions") {
      commentFetches += 1;
      if (commentsFail) return new Response("{}", { status: 500 });
      expect(url.searchParams.get("filter")).toBe("commentCard");
      expect(url.searchParams.get("limit")).toBe("1000");
      return Response.json(
        comments.map((c) => ({
          date: c.at,
          memberCreator: { fullName: c.by, username: c.username },
          data: { text: c.text, card: { shortLink: c.card } },
        })),
      );
    }
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A model that answers every card it is asked about. */
const saying =
  (moves: Record<string, [string, string]> = {}) =>
  (request: LlmRequest): LlmAnswer => {
    const input = JSON.parse(request.prompt) as { cards: { card: string }[] };
    const cards = input.cards.map((entry) => {
      const [move, line] = moves[entry.card] ?? ["reader", "Look at it"];
      return { card: entry.card, move, line };
    });
    return { ok: true, text: JSON.stringify({ cards }), model: "m", backend: "claude" };
  };

const refused = (code: "no-model" | "not-allowed" | "capped" | "failed") => (): LlmAnswer => ({
  ok: false,
  code,
  reason: "Invented reason",
});

async function setup(options: Setup) {
  const fake =
    options.fake ??
    fakePrifly("/x", {
      features: ["launch-status", "llm-ask", "session-facts"],
      sessions: options.sessions ?? [],
      llm: options.llm ?? saying(options.moves),
    });
  const world: World = await load(fake.api);
  world.session = { token: "tok", member: "jimmy" };
  world.state.board = "b1";
  world.state.member = "jimmy";
  world.lists = LISTS;
  world.cards = options.cards;
  world.state.links = options.links ?? {};
  comments = options.comments ?? [];
  const clock = { t: START };
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const judge = await createJudge(fake.api, {
    world: () => world,
    now: () => clock.t,
    setTimer: (run, ms) => {
      const timer = { run, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  });
  return { fake, world, judge, clock, timers, live: () => timers.filter((t) => !t.cleared) };
}

/** Lets the background run finish: it logs `judged` as its last act. */
async function settled(fake: FakePrifly, runs = 1): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (fake.logs.filter((line) => line.startsWith("judged")).length >= runs) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("the run did not end");
}

const stored = (judge: Judge, id: string) => judge.stored(id);

describe("parseAnswer", () => {
  const asked = new Set(["a", "b"]);
  const text = (cards: unknown) => JSON.stringify({ cards });

  test("bad JSON or a wrong shape is a failure", () => {
    expect(parseAnswer("no json", asked)).toBeNull();
    expect(parseAnswer("{}", asked)).toBeNull();
    expect(parseAnswer(text("x"), asked)).toBeNull();
    expect(parseAnswer(text([{ card: "a", move: 3, line: "" }]), asked)).toBeNull();
    expect(parseAnswer(text([7]), asked)).toBeNull();
  });

  test("unknown cards are ignored, unknown moves dropped, lines made one line", () => {
    const got = parseAnswer(
      text([
        { card: "zzz", move: "reader", line: "Not asked" },
        { card: "a", move: "maybe", line: "Odd" },
        { card: "b", move: "other", line: `  Waiting\nfor Anna ${"x".repeat(100)} ` },
      ]),
      asked,
    );
    expect(got?.has("zzz")).toBe(false);
    expect(got?.has("a")).toBe(false);
    const line = got?.get("b")?.line ?? "";
    expect(line.startsWith("Waiting for Anna")).toBe(true);
    expect(line.length).toBe(80);
  });

  test("a move with no words counts as none", () => {
    expect(parseAnswer(text([{ card: "a", move: "reader", line: "  \n " }]), asked)?.get("a")).toEqual({
      move: "none",
      line: "",
    });
  });
});

describe("parseJudgements and askComments", () => {
  test("a stored document is read defensively", () => {
    const got = parseJudgements({ answers: { a: { key: "k", move: "reader", line: "x" }, b: { key: 1 }, c: 5 } });
    expect([...got.keys()]).toEqual(["a"]);
    expect(parseJudgements(undefined).size).toBe(0);
    expect(parseJudgements({ answers: [] }).size).toBe(0);
  });

  test("the newest six, oldest first, cut to 1500, the reader's own named so", () => {
    const many = Array.from({ length: 9 }, (_, i) => comment("c1", `n${i}`, 9 - i, i === 8 ? "Jimmy" : "anna"));
    const got = askComments([...many, comment("c1", "z".repeat(2000), 0.5)], "jimmy");
    expect(got.map((c) => c.text.slice(0, 2))).toEqual(["n4", "n5", "n6", "n7", "n8", "zz"].map((t) => t.slice(0, 2)));
    expect(got).toHaveLength(6);
    expect(got.at(-1)?.text.length).toBe(1500);
    expect(got.at(-2)?.by).toBe("the reader");
    expect(got[0]?.by).toBe("Name anna");
  });
});

describe("the judge's runs", () => {
  test("a card with a session is asked once; the answer shows and is not asked again", async () => {
    const s = await setup({ cards: [card("c1")], sessions: [session("s1")], links: { s1: ["c1"] } });
    s.judge.consider();
    await settled(s.fake);
    expect(s.fake.asks).toHaveLength(1);
    expect(s.fake.asks[0]?.tier).toBe("balanced");
    expect(stored(s.judge, "c1")?.move).toBe("reader");
    expect(s.fake.changed).toEqual(["card", "card"]);
    // The wait is over, nothing is due: no second ask.
    s.clock.t += 3 * MIN;
    s.judge.consider();
    await Bun.sleep(5);
    expect(s.fake.asks).toHaveLength(1);
    const doc = JSON.parse(s.fake.database.docs.get(JUDGEMENTS_DOC) ?? "{}");
    expect(doc.answers.c1.move).toBe("reader");
  });

  test("the input holds what was said it holds", async () => {
    const c = card("c1", { desc: "d".repeat(2000), labels: [{ name: "Bug", color: "red" }], due: "2026-12-20T00:00:00Z" });
    const s = await setup({
      cards: [c],
      sessions: [session("s1", { brief: { done: Array.from({ length: 10 }, (_, i) => `d${i}`), next: ["n"], blocked: [], blockedOnYou: ["y"] }, asksYou: true })],
      links: { s1: ["c1"] },
      comments: [comment("c1", "Please check", 2, "jimmy")],
    });
    s.world.cards = [{ ...c, badges: { ...c.badges, comments: 1 } }];
    s.judge.consider();
    await settled(s.fake);
    const input = JSON.parse(s.fake.asks[0]?.prompt ?? "{}");
    expect(input.today).toBe("2026-12-14");
    const entry = input.cards[0];
    expect(entry.card).toBe("c1");
    expect(entry.column).toBe("Doing");
    expect(entry.labels).toEqual(["Bug"]);
    expect(entry.description).toHaveLength(1200);
    expect(entry.comments).toEqual([{ by: "the reader", at: expect.any(String), text: "Please check" }]);
    expect(entry.sessions[0].done).toHaveLength(8);
    expect(entry.sessions[0].blockedOnYou).toEqual(["y"]);
    expect(JSON.stringify(entry.sessions[0])).not.toContain("asksYou");
  });

  test("a changed fact is asked again", async () => {
    const s = await setup({ cards: [card("c1")], sessions: [session("s1")], links: { s1: ["c1"] } });
    s.judge.consider();
    await settled(s.fake);
    s.clock.t += 3 * MIN;
    s.fake.sessions[0] = session("s1", { brief: { done: ["Built it"], next: [], blocked: [], blockedOnYou: [] } });
    s.judge.consider();
    await settled(s.fake, 2);
    expect(s.fake.asks).toHaveLength(2);
  });

  test("flipping asksYou starts no new ask", async () => {
    const s = await setup({ cards: [card("c1")], sessions: [session("s1")], links: { s1: ["c1"] } });
    s.judge.consider();
    await settled(s.fake);
    s.clock.t += 3 * MIN;
    s.fake.sessions[0] = session("s1", { asksYou: true });
    s.judge.consider();
    await Bun.sleep(5);
    expect(s.fake.asks).toHaveLength(1);
  });

  test("done-column cards, working cards and ignored cards are never sent", async () => {
    const s = await setup({
      cards: [card("c1", { idList: "l2" }), card("c2"), card("c3"), card("c4")],
      sessions: [session("s1"), session("s2", { state: "working" }), session("s3"), session("s4")],
      links: { s1: ["c1"], s2: ["c2"], s3: ["c3"], s4: ["c4"] },
    });
    s.world.state.ignored = ["c3"];
    s.judge.consider();
    await settled(s.fake);
    const sent = (JSON.parse(s.fake.asks[0]?.prompt ?? "{}").cards as { card: string }[]).map((c) => c.card);
    expect(sent).toEqual(["c4"]);
  });

  test("an archived session with asksYou is asked about, and a session with asksYou is too", async () => {
    const s = await setup({
      cards: [card("c1"), card("c2")],
      sessions: [session("s1", { asksYou: true, archived: true }), session("s2", { asksYou: true })],
      links: { s1: ["c1"], s2: ["c2"] },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(JSON.parse(s.fake.asks[0]?.prompt ?? "{}").cards).toHaveLength(2);
  });

  test("a card with neither session nor comment is none and not looked at again; no comments fetched", async () => {
    const s = await setup({ cards: [card("c1"), card("c2")] });
    s.judge.consider();
    await settled(s.fake);
    expect(s.fake.asks).toHaveLength(0);
    expect(commentFetches).toBe(0);
    expect(stored(s.judge, "c1")?.move).toBe("none");
    expect(s.fake.changed).toEqual([]);
  });

  test("an old comment alone is none; a recent one is asked; comments are fetched once", async () => {
    const withComments = (id: string) => card(id, { badges: { comments: 1, attachments: 0, checkItems: 0, checkItemsChecked: 0 } });
    const s = await setup({
      cards: [withComments("c1"), withComments("c2"), card("c3"), card("c4")],
      comments: [comment("c1", "Ancient", 90), comment("c2", "Fresh", 3)],
      sessions: [session("s4")],
      links: { s4: ["c4"] },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(commentFetches).toBe(1);
    const sent = (JSON.parse(s.fake.asks[0]?.prompt ?? "{}").cards as { card: string }[]).map((c) => c.card).sort();
    expect(sent).toEqual(["c2", "c4"]);
    expect(stored(s.judge, "c1")?.move).toBe("none");
    expect(stored(s.judge, "c3")?.move).toBe("none");
  });

  test("an asked card left out of the answer is stored as none", async () => {
    const s = await setup({
      cards: [card("c1"), card("c2")],
      sessions: [session("s1"), session("s2")],
      links: { s1: ["c1"], s2: ["c2"] },
      llm: (request) => {
        const full = JSON.parse((saying() as (r: LlmRequest) => { text: string })(request).text);
        return { ok: true, text: JSON.stringify({ cards: full.cards.slice(0, 1) }), model: "m", backend: "claude" };
      },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(stored(s.judge, "c1")?.move).toBe("reader");
    expect(stored(s.judge, "c2")?.move).toBe("none");
  });

  test("an invalid answer stores nothing and waits ten minutes", async () => {
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => ({ ok: true, text: "not json", model: "m", backend: "claude" }),
    });
    s.judge.consider();
    await settled(s.fake);
    expect(stored(s.judge, "c1")).toBeUndefined();
    expect(s.fake.changed).toEqual(["card", "card"]);
    expect(s.live().map((t) => t.ms)).toEqual([10 * MIN]);
    expect(s.fake.logs.at(-1)).toContain('"outcome":"bad-answer"');
  });

  for (const [code, wait] of [
    ["failed", 10 * MIN],
    ["capped", 10 * MIN],
    ["no-model", null],
    ["not-allowed", null],
  ] as const) {
    test(`${code}: facts alone, one log line, ${wait === null ? "no timer, an hour of quiet" : "a timer for the wait"}`, async () => {
      const s = await setup({
        cards: [card("c1")],
        sessions: [session("s1", { brief: { done: [], next: [], blocked: ["Waiting on ops"], blockedOnYou: [] } })],
        links: { s1: ["c1"] },
        llm: refused(code),
      });
      s.judge.consider();
      await settled(s.fake);
      expect(stored(s.judge, "c1")).toBeUndefined();
      expect(s.fake.changed).toEqual(["card", "card"]);
      expect(s.fake.logs.filter((l) => l.startsWith("judged"))).toHaveLength(1);
      expect(s.fake.logs.at(-1)).toContain(`"outcome":"${code}"`);
      expect(s.live().map((t) => t.ms)).toEqual(wait === null ? [] : [wait]);
      // Inside the wait nothing is asked, however often the board opens.
      s.clock.t += wait === null ? 59 * MIN : 9 * MIN;
      s.judge.consider();
      s.judge.consider();
      await Bun.sleep(5);
      expect(s.fake.asks).toHaveLength(1);
      // After it, one more.
      s.clock.t += 2 * MIN;
      s.judge.consider();
      await settled(s.fake, 2);
      expect(s.fake.asks).toHaveLength(2);
    });
  }

  test("a thrown ask is a ten minute wait and nothing unhandled", async () => {
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => {
        throw new Error("Boom with Title of c1");
      },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(s.fake.logs.at(-1)).toContain('"outcome":"threw"');
    expect(s.live().map((t) => t.ms)).toEqual([10 * MIN]);
    expect(s.fake.logs.join("\n")).not.toContain("Title of c1");
  });

  test("a failed comments fetch is a ten minute wait with no ask", async () => {
    commentsFail = true;
    const c = card("c1", { badges: { comments: 2, attachments: 0, checkItems: 0, checkItemsChecked: 0 } });
    const s = await setup({ cards: [c], comments: [comment("c1", "x", 1)] });
    commentsFail = true;
    s.judge.consider();
    await settled(s.fake);
    expect(s.fake.asks).toHaveLength(0);
    expect(s.fake.logs.at(-1)).toContain('"outcome":"comments-failed"');
    expect(s.live().map((t) => t.ms)).toEqual([10 * MIN]);
  });

  test("two considers at once make one ask", async () => {
    let release: (answer: LlmAnswer) => void = () => {};
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => new Promise<LlmAnswer>((resolve) => (release = resolve)),
    });
    s.judge.consider();
    s.judge.consider();
    await Bun.sleep(5);
    s.judge.consider();
    expect(s.fake.asks).toHaveLength(1);
    release(saying()(s.fake.asks[0] as LlmRequest));
    await settled(s.fake);
    expect(s.fake.asks).toHaveLength(1);
  });

  test("more than 40 cards go out in two asks, newest activity first, with the wait between", async () => {
    const cards = Array.from({ length: 45 }, (_, i) =>
      card(`c${i + 1}`, { dateLastActivity: new Date(START - (i + 1) * 3_600_000).toISOString() }),
    );
    const links = Object.fromEntries(cards.map((c) => [`s${c.shortLink}`, [c.shortLink]]));
    const s = await setup({ cards, sessions: cards.map((c) => session(`s${c.shortLink}`)), links });
    s.judge.consider();
    await settled(s.fake);
    const first = (JSON.parse(s.fake.asks[0]?.prompt ?? "{}").cards as { card: string }[]).map((c) => c.card);
    expect(first).toHaveLength(MOST_CARDS);
    expect(first[0]).toBe("c1");
    expect(first).not.toContain("c45");
    // Cards are left: one timer, for the end of the two minutes.
    expect(s.live().map((t) => t.ms)).toEqual([2 * MIN]);
    // An open board inside the wait asks nothing and arms nothing more.
    s.clock.t += MIN;
    s.judge.consider();
    await Bun.sleep(5);
    expect(s.fake.asks).toHaveLength(1);
    expect(s.live()).toHaveLength(1);
    s.clock.t += MIN;
    s.judge.consider();
    await settled(s.fake, 2);
    const second = (JSON.parse(s.fake.asks[1]?.prompt ?? "{}").cards as { card: string }[]).map((c) => c.card);
    expect(second).toHaveLength(5);
    // Nothing is left: no timer is waiting.
    expect(s.live()).toHaveLength(0);
  });

  test("the timer asks the board again, and an open board starts the next ask: no loop", async () => {
    const cards = Array.from({ length: 41 }, (_, i) => card(`c${i + 1}`));
    const links = Object.fromEntries(cards.map((c) => [`s${c.shortLink}`, [c.shortLink]]));
    let again: () => void = () => {};
    const fake = fakePrifly("/x", {
      features: ["launch-status", "llm-ask", "session-facts"],
      sessions: cards.map((c) => session(`s${c.shortLink}`)),
      llm: saying(),
      onLaunchChanged: () => again(),
    });
    const s = await setup({ fake, cards, links });
    // A board that is open asks choices again; here that is consider.
    again = () => s.judge.consider();
    s.judge.consider();
    await settled(s.fake);
    await Bun.sleep(5);
    expect(s.fake.asks).toHaveLength(1);
    const timer = s.live()[0];
    expect(timer?.ms).toBe(2 * MIN);
    s.clock.t += 2 * MIN;
    timer?.run();
    await settled(s.fake, 2);
    await Bun.sleep(5);
    expect(s.fake.asks).toHaveLength(2);
    expect(s.live().filter((t) => t !== timer)).toHaveLength(0);
  });

  test("the board is drawn again as the ask starts and as it ends; and no timer when nothing is due", async () => {
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      moves: { c1: ["none", ""] },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(s.fake.changed).toEqual(["card", "card"]);
    expect(s.live()).toHaveLength(0);
  });

  test("answers of cards that left the board go, but not when the list is empty or the board changed", async () => {
    const s = await setup({
      cards: [card("c1"), card("c2")],
      sessions: [session("s1"), session("s2")],
      links: { s1: ["c1"], s2: ["c2"] },
    });
    s.judge.consider();
    await settled(s.fake);
    expect(stored(s.judge, "c2")).toBeDefined();
    // c2 leaves; c3 arrives and is asked: c2's answer is dropped.
    s.world.cards = [card("c1"), card("c3")];
    s.fake.sessions.push(session("s3"));
    s.world.state.links = { s1: ["c1"], s3: ["c3"] };
    s.clock.t += 3 * MIN;
    s.judge.consider();
    await settled(s.fake, 2);
    expect(stored(s.judge, "c2")).toBeUndefined();
    // An empty card list forgets nothing.
    s.world.cards = [];
    expect(stored(s.judge, "c1")).toBeDefined();
    const doc = JSON.parse(s.fake.database.docs.get(JUDGEMENTS_DOC) ?? "{}");
    expect(Object.keys(doc.answers).sort()).toEqual(["c1", "c3"]);
  });

  test("a board switched while the ask ran drops nothing", async () => {
    let release: (answer: LlmAnswer) => void = () => {};
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => new Promise<LlmAnswer>((resolve) => (release = resolve)),
    });
    s.judge.consider();
    await Bun.sleep(5);
    s.world.state.board = "b2";
    s.world.cards = [card("other")];
    release(saying()(s.fake.asks[0] as LlmRequest));
    await settled(s.fake);
    expect(stored(s.judge, "c1")).toBeDefined();
  });

  test("only the cards sent are being asked about, and no longer once the ask ends, badly too", async () => {
    let end: () => void = () => {};
    const s = await setup({
      cards: [card("c1"), card("c2")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => new Promise<LlmAnswer>((_, reject) => (end = () => reject(new Error("gone")))),
    });
    s.judge.consider();
    await Bun.sleep(5);
    expect(s.fake.changed).toEqual(["card"]);
    expect(s.judge.asking("c1")).toBe(true);
    expect(s.judge.asking("c2")).toBe(false);
    end();
    await settled(s.fake);
    expect(s.judge.asking("c1")).toBe(false);
    expect(s.fake.changed).toEqual(["card", "card"]);
  });

  test("after stop nothing is stored, called or armed", async () => {
    let release: (answer: LlmAnswer) => void = () => {};
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => new Promise<LlmAnswer>((resolve) => (release = resolve)),
    });
    s.judge.consider();
    await Bun.sleep(5);
    s.judge.stop();
    release(saying()(s.fake.asks[0] as LlmRequest));
    await Bun.sleep(10);
    expect(s.fake.database.docs.has(JUDGEMENTS_DOC)).toBe(false);
    expect(s.fake.changed).toEqual(["card"]);
    expect(s.timers).toHaveLength(0);
    expect(s.fake.logs.some((l) => l.startsWith("judged"))).toBe(false);
  });

  test("after a logout nothing is stored either", async () => {
    let release: (answer: LlmAnswer) => void = () => {};
    const s = await setup({
      cards: [card("c1")],
      sessions: [session("s1")],
      links: { s1: ["c1"] },
      llm: () => new Promise<LlmAnswer>((resolve) => (release = resolve)),
    });
    s.judge.consider();
    await Bun.sleep(5);
    s.world.session = null;
    release(saying()(s.fake.asks[0] as LlmRequest));
    await Bun.sleep(10);
    expect(s.fake.database.docs.has(JUDGEMENTS_DOC)).toBe(false);
    expect(s.fake.changed).toEqual(["card", "card"]);
  });

  test("answers kept before a restart are read once and not asked again", async () => {
    const first = await setup({ cards: [card("c1")], sessions: [session("s1")], links: { s1: ["c1"] } });
    first.judge.consider();
    await settled(first.fake);
    const fake = fakePrifly("/x", {
      features: ["launch-status", "llm-ask", "session-facts"],
      sessions: [session("s1")],
      llm: saying(),
      database: first.fake.database,
    });
    const again = await setup({ fake, cards: [card("c1")], links: { s1: ["c1"] } });
    again.judge.consider();
    await Bun.sleep(5);
    expect(fake.asks).toHaveLength(0);
    expect(again.judge.stored("c1")?.move).toBe("reader");
  });

  test("logs hold no card text, no title, no comment, no name", async () => {
    const c = card("c1", {
      name: "Secret roadmap title",
      desc: "Secret description",
      badges: { comments: 1, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
    });
    const s = await setup({
      cards: [c],
      sessions: [session("s1", { title: "Secret session title" })],
      links: { s1: ["c1"] },
      comments: [comment("c1", "Secret comment", 1, "secretperson")],
      moves: { c1: ["reader", "Secret line"] },
    });
    s.judge.consider();
    await settled(s.fake);
    const logs = s.fake.logs.join("\n");
    for (const text of ["Secret", "secretperson", "Name"]) expect(logs).not.toContain(text);
    expect(logs).toContain('"cards":1');
  });
});
