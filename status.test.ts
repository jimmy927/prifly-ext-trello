import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cardFace } from "./card-face";
import { fakePrifly, type FakePrifly } from "./fake-prifly";
import { action, activate, choices, launched } from "./index";
import type { ExtensionSession, LaunchBoard, LaunchChoice, LlmAnswer, LlmRequest } from "./prifly-api";

const realFetch = globalThis.fetch;

const LISTS = [
  { id: "l1", name: "Doing" },
  { id: "l2", name: "Done" },
];
const card = (shortLink: string, idShort: number, idList = "l1") => ({
  id: shortLink,
  shortLink,
  idShort,
  name: `Invented ${shortLink}`,
  desc: "",
  url: `https://trello.com/c/${shortLink}`,
  idList,
  due: null,
  dueComplete: false,
  dateLastActivity: "2026-12-10T10:00:00Z",
  labels: [],
  members: [],
  badges: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
});
let cards = [card("aaa", 1), card("bbb", 2), card("ccc", 3, "l2")];

const session = (id: string, title: string, extra: Partial<ExtensionSession> = {}): ExtensionSession => ({
  id,
  title,
  cwd: "/x",
  state: "idle",
  ...extra,
});

beforeEach(() => {
  cards = [card("aaa", 1), card("bbb", 2), card("ccc", 3, "l2")];
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if ((init?.method ?? "GET") !== "GET") return new Response("{}");
    if (url.pathname === "/1/boards/b1/lists") return Response.json(LISTS);
    if (url.pathname === "/1/boards/b1/cards") {
      expect(url.searchParams.get("fields")).toContain("idShort");
      return Response.json(cards);
    }
    if (url.pathname === "/1/boards/b1/actions") return Response.json([]);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const ALL = ["launch-status", "llm-ask", "session-facts"];

let stop = () => {};
afterEach(() => stop());

async function running(options: {
  features?: string[];
  sessions?: ExtensionSession[];
  llm?: (request: LlmRequest) => Promise<LlmAnswer> | LlmAnswer;
  state?: Record<string, unknown>;
  onLaunchChanged?: () => void;
}): Promise<FakePrifly> {
  const fake = fakePrifly("/x", {
    features: options.features ?? ALL,
    sessions: options.sessions ?? [],
    ...(options.llm === undefined ? {} : { llm: options.llm }),
    ...(options.onLaunchChanged === undefined ? {} : { onLaunchChanged: options.onLaunchChanged }),
  });
  fake.secrets.set("token", "t".repeat(40));
  await fake.database.set("state", { board: "b1", boardName: "Work", ...options.state });
  Object.assign(fake.api, { show: () => {} });
  stop = await activate(fake.api);
  return fake;
}

const board = async (): Promise<Record<string, LaunchChoice>> => {
  const shown = (await choices("card", "")) as LaunchBoard;
  return Object.fromEntries(shown.items.map((item) => [item.key, item]));
};
const links = (fake: FakePrifly) => (JSON.parse(fake.database.docs.get("state") ?? "{}") as { links?: unknown }).links;
const stateOf = (fake: FakePrifly) => JSON.parse(fake.database.docs.get("state") ?? "{}");

const says = (request: LlmRequest): LlmAnswer => {
  const input = JSON.parse(request.prompt) as { cards: { card: string }[] };
  return {
    ok: true,
    text: JSON.stringify({ cards: input.cards.map((c) => ({ card: c.card, move: "other", line: "Waiting for Anna" })) }),
    model: "m",
    backend: "claude",
  };
};

describe("sessions are linked by the card number in their title", () => {
  test("Trello N links it, a bare number does not, and the chip's link is the card's short link", async () => {
    const fake = await running({
      sessions: [session("s1", "Fix footer (Trello 1)"), session("s2", "Fix 2"), session("s3", "Trello 2.0 plan")],
    });
    await board();
    expect(links(fake)).toEqual({ s1: ["aaa"] });
  });

  test("a session that appears later gets its chip when the board opens, and only then", async () => {
    const fake = await running({});
    const shown: Record<string, unknown>[] = [];
    Object.assign(fake.api, { show: (bySession: Record<string, unknown>) => shown.push(bySession) });
    await board();
    expect(shown).toHaveLength(0);
    fake.sessions.push(session("s1", "Fix (Trello 1)"));
    await board();
    expect(shown).toHaveLength(1);
    expect(Object.keys(shown[0] ?? {})).toEqual(["s1"]);
    await board();
    expect(shown).toHaveLength(1);
  });

  test("nothing new, nothing written", async () => {
    const fake = await running({ sessions: [session("s1", "Fix (Trello 1)")] });
    await board();
    const writes = fake.database.writes();
    await board();
    await board();
    expect(fake.database.writes()).toBe(writes);
  });

  test("a link removed by hand stays removed; a manual link and a started session bring it back", async () => {
    const fake = await running({ sessions: [session("s1", "Fix (Trello 1)")] });
    await board();
    expect(links(fake)).toEqual({ s1: ["aaa"] });
    await action("aaa", "unlink:s1");
    await board();
    expect(links(fake)).toEqual({});
    expect(stateOf(fake).unlinked).toEqual({ s1: ["aaa"] });
    // Linked by hand: the record goes, and the link is there.
    await action("aaa", "link", { sessionId: "s1" });
    expect(links(fake)).toEqual({ s1: ["aaa"] });
    expect(stateOf(fake).unlinked).toEqual({});
    await action("aaa", "unlink:s1");
    await board();
    expect(links(fake)).toEqual({});
    // A session started from the card.
    await launched("card", "aaa", "s1");
    expect(links(fake)).toEqual({ s1: ["aaa"] });
    expect(stateOf(fake).unlinked).toEqual({});
  });

  test("a card that leaves the board keeps its link", async () => {
    const fake = await running({ sessions: [session("s1", "Fix (Trello 1)")] });
    await board();
    cards = [card("bbb", 2)];
    await action("bbb", "ignore");
    expect(links(fake)).toEqual({ s1: ["aaa"] });
  });

  test("a prifly without launch-status links nothing by title", async () => {
    const fake = await running({ features: [], sessions: [session("s1", "Fix (Trello 1)")] });
    await board();
    expect(links(fake)).toBeUndefined();
  });

  test("state saved before the field is read, and gains it", async () => {
    const fake = await running({ state: { links: { s9: ["bbb"] }, ignored: [] }, sessions: [session("s9", "Old")] });
    const items = await board();
    expect(items["bbb"]?.status).toBeUndefined();
    expect(items["bbb"]?.started).toBe(true);
    await action("bbb", "unlink:s9");
    expect(stateOf(fake).unlinked).toEqual({ s9: ["bbb"] });
  });
});

const ASKING = "Asking the model whose move it is…";

describe("the board with a status", () => {
  test("facts show at once; the detail line is gone but started and input stay", async () => {
    const fake = await running({
      llm: says,
      sessions: [
        session("s1", "Work", { state: "working" }),
        session("s3", "Shipped", { brief: { done: ["Footer is live"], next: [], blocked: [], blockedOnYou: [] } }),
      ],
      state: { links: { s1: ["aaa"], s3: ["ccc"] } },
    });
    const items = await board();
    expect(items["aaa"]?.status).toEqual({ tone: "info", text: "Being worked on" });
    expect(items["ccc"]?.status).toEqual({ tone: "good", text: "Footer is live" });
    expect(items["aaa"]?.started).toBe(true);
    expect(items["aaa"]?.input?.placeholder).toBe("again");
    expect(items["aaa"]?.detail).toBe("");
    expect(items["bbb"] && "status" in items["bbb"]).toBe(false);
    expect(fake.asks).toHaveLength(0);
  });

  test("choices returns while the model is still pending, and the answer arrives by launchChanged", async () => {
    let release: (answer: LlmAnswer) => void = () => {};
    const fake = await running({
      sessions: [session("s2", "Work")],
      state: { links: { s2: ["bbb"] } },
      llm: () => new Promise<LlmAnswer>((resolve) => (release = resolve)),
    });
    const items = await board();
    expect(items["bbb"]?.status).toBeUndefined();
    expect(items["bbb"]?.detail).toContain("Already a session");
    await Bun.sleep(5);
    expect(fake.asks).toHaveLength(1);
    // Told to draw again, the board says what is going on, on that card alone.
    expect(fake.changed).toEqual(["card"]);
    const asking = await board();
    expect(asking["bbb"]?.status).toEqual({ tone: "muted", text: ASKING });
    expect(asking["aaa"]?.status).toBeUndefined();
    release(says(fake.asks[0] as LlmRequest));
    for (let i = 0; i < 100 && fake.changed.length === 1; i += 1) await Bun.sleep(2);
    expect(fake.changed).toEqual(["card", "card"]);
    expect((await board())["bbb"]?.status).toEqual({ tone: "warning", text: "Waiting for Anna" });
  });

  test("a prifly that has a spinner is told the card is busy", async () => {
    await running({
      features: [...ALL, "launch-status-busy"],
      sessions: [session("s2", "Work")],
      state: { links: { s2: ["bbb"] } },
      llm: () => new Promise<LlmAnswer>(() => {}),
    });
    await board();
    await Bun.sleep(5);
    expect((await board())["bbb"]?.status).toEqual({ tone: "muted", text: ASKING, busy: true });
  });

  test("two opens at once make one ask", async () => {
    const fake = await running({ sessions: [session("s2", "Work")], state: { links: { s2: ["bbb"] } }, llm: says });
    await Promise.all([board(), board()]);
    await Bun.sleep(20);
    expect(fake.asks).toHaveLength(1);
  });

  test("launchChanged that has the board ask again does not loop", async () => {
    let again: () => void = () => {};
    const fake = await running({
      sessions: [session("s2", "Work")],
      state: { links: { s2: ["bbb"] } },
      llm: says,
      onLaunchChanged: () => again(),
    });
    again = () => void board();
    await board();
    await Bun.sleep(30);
    expect(fake.asks).toHaveLength(1);
    expect(fake.changed).toHaveLength(2);
  });

  test("without llm-ask nothing is asked, the facts still show", async () => {
    const fake = await running({
      features: ["launch-status", "session-facts"],
      sessions: [session("s2", "Work", { brief: { done: [], next: [], blocked: ["Waiting for access"], blockedOnYou: [] } })],
      state: { links: { s2: ["bbb"] } },
    });
    expect((await board())["bbb"]?.status).toEqual({ tone: "warning", text: "Waiting for access" });
    expect(fake.asks).toHaveLength(0);
  });

  test("session facts are read only with session-facts", async () => {
    await running({
      features: ["launch-status"],
      sessions: [session("s2", "Work", { asksYou: true, snoozedUntil: "2099-01-01T00:00:00Z" })],
      state: { links: { s2: ["bbb"] } },
    });
    const items = await board();
    // asksYou and the snooze are facts this prifly did not promise: none is read.
    expect(items["bbb"] && "status" in items["bbb"]).toBe(false);
  });
});

describe("a prifly without launch-status", () => {
  test("the items are what they always were", async () => {
    const fake = await running({
      features: [],
      llm: says,
      sessions: [session("s2", "Fix (Trello 2)", { state: "working" })],
      state: { links: { s2: ["bbb"] } },
    });
    const items = await board();
    const plain = cardFace(card("bbb", 2) as never, "info");
    expect(items["bbb"]).toEqual({
      ...plain,
      started: true,
      detail: "Already a session: “Fix (Trello 2)”",
      input: {
        title: "Already a session: “Fix (Trello 2)”. Type “again” to start another one anyway.",
        placeholder: "again",
      },
      actions: [
        { id: "ignore", label: "Never start a session from this" },
        ...(plain.actions ?? []).filter((entry) => entry.id !== "archive"),
        { id: "link", label: "Link to session…", pick: "session" },
        ...(plain.actions ?? []).filter((entry) => entry.id === "archive"),
      ],
    });
    for (const item of Object.values(items)) expect("status" in item).toBe(false);
    expect(fake.asks).toHaveLength(0);
    expect(fake.changed).toEqual([]);
  });
});
