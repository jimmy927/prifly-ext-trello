import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { askQueue } from "./ask-queue";
import { fakePrifly, type FakePrifly } from "./fake-prifly";
import { ANSWER_MS, createFinder, parseFound } from "./find-session";
import { action, activate, choices, open } from "./index";
import type { ExtensionSession, LaunchBoard, LaunchChoice, LlmAnswer, LlmRequest } from "./prifly-api";
import { load } from "./world";

const realFetch = globalThis.fetch;
const card = (shortLink: string, name: string, comments = 0) => ({
  id: shortLink,
  shortLink,
  idShort: 1,
  name,
  desc: "",
  url: `https://trello.com/c/${shortLink}`,
  idList: "l1",
  due: null,
  dueComplete: false,
  dateLastActivity: "2026-12-10T10:00:00Z",
  labels: [],
  members: [],
  badges: { comments, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
});
const session = (id: string, title: string, extra: Partial<ExtensionSession> = {}): ExtensionSession => ({
  id,
  title,
  cwd: "/x",
  state: "idle",
  ...extra,
});

beforeEach(() => {
  globalThis.fetch = (async (input: Request | string | URL) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/1/boards/b1/lists") return Response.json([{ id: "l1", name: "Doing" }]);
    if (pathname === "/1/boards/b1/cards")
      return Response.json([card("aaa", "Better boarding", 1), card("bbb", "Footer")]);
    if (pathname === "/1/boards/b1/actions")
      return Response.json([
        {
          date: "2026-12-09T10:00:00Z",
          memberCreator: { fullName: "Anna", username: "anna" },
          data: { text: "The welcome steps", card: { shortLink: "aaa" } },
        },
      ]);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});

let stop = () => {};
afterEach(() => {
  stop();
  stop = () => {};
  globalThis.fetch = realFetch;
});

const ok = (value: unknown): LlmAnswer => ({ ok: true, text: JSON.stringify(value), model: "m", backend: "claude" });
/** The finder's asks are told from the board's judgements by what they carry. */
const isFind = (request: LlmRequest) => "sessions" in JSON.parse(request.prompt);
const inputOf = (request: LlmRequest | undefined) => JSON.parse(request?.prompt ?? "{}");
/** Answers a search with the session of this title. */
const finds = (title: string) => (request: LlmRequest): LlmAnswer => {
  if (!isFind(request)) return ok({ cards: [] });
  const found = inputOf(request).sessions.find((s: { title: string }) => s.title === title);
  return ok({ session: found?.id ?? "" });
};

async function running(
  sessions: ExtensionSession[],
  llm: (request: LlmRequest) => Promise<LlmAnswer> | LlmAnswer,
  state: Record<string, unknown> = {},
  features = ["launch-status", "llm-ask", "session-facts"],
): Promise<FakePrifly> {
  const fake = fakePrifly("/x", { features, sessions, llm });
  fake.secrets.set("token", "t".repeat(40));
  await fake.database.set("state", { board: "b1", boardName: "Work", ...state });
  Object.assign(fake.api, { show: () => {} });
  stop = await activate(fake.api);
  return fake;
}
const face = async (key: string): Promise<LaunchChoice | undefined> =>
  ((await choices("card", "")) as LaunchBoard).items.find((item) => item.key === key);
const ids = (choice: LaunchChoice | undefined) => choice?.actions?.map((one) => one.id) ?? [];
const stateOf = (fake: FakePrifly) => JSON.parse(fake.database.docs.get("state") ?? "{}");

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error("never happened");
}
const asksAbout = (text: string) => async () => (await face("aaa"))?.status?.text === text;

const FOUND = "Is “onboarding-flow” its session?";
const SESSIONS = [session("id-1", "fix-footer"), session("id-2", "onboarding-flow", { branch: "odi-130" })];

describe("Find its session", () => {
  test("the card says it looks, then asks; nothing is linked until the reader says so", async () => {
    let answer: (value: LlmAnswer) => void = () => {};
    const fake = await running(SESSIONS, (request) =>
      isFind(request) ? new Promise((resolve) => { answer = resolve; }) : ok({ cards: [] }),
    );
    expect(ids(await face("aaa"))).toEqual(["ignore", "find-session", "link", "archive"]);
    expect(await action("aaa", "find-session")).toBe("Looking for the session of “Better boarding”.");
    const looking = await face("aaa");
    expect(looking?.status).toEqual({ tone: "muted", text: "Looking for its session…" });
    expect(looking?.actions?.find((one) => one.id === "find-session")?.disabled).toBe(true);
    await until(() => fake.asks.some(isFind));
    answer(ok({ session: "s2" }));
    await until(asksAbout(FOUND));
    expect(fake.changed).toContain("card");
    expect(stateOf(fake).links).toBeUndefined();
    const found = await face("aaa");
    expect(found?.status?.tone).toBe("critical");
    expect(ids(found)).toEqual(["accept-session:id-2", "reject-session:id-2", "ignore", "link", "archive"]);

    expect(await action("aaa", "accept-session:id-2")).toBe("Linked to onboarding-flow");
    expect(stateOf(fake).links).toEqual({ "id-2": ["aaa"] });
    const linked = await face("aaa");
    expect(linked?.started).toBe(true);
    expect(linked?.status).toBeUndefined();
    expect(ids(linked)).toEqual(["ignore", "link", "archive"]);
  });

  test("the suggested session can be opened first: nothing is linked and the card keeps asking", async () => {
    const fake = await running(SESSIONS, finds("onboarding-flow"), {}, ["launch-status", "llm-ask", "session-facts", "open-session"]);
    const opened: string[] = [];
    fake.api.openSession = (id) => void opened.push(id);
    await action("aaa", "find-session");
    await until(asksAbout(FOUND));
    expect((await face("aaa"))?.actions?.slice(0, 3).map((one) => one.label)).toEqual([
      "Open “onboarding-flow”",
      "Link to “onboarding-flow”",
      "Not its session",
    ]);
    expect(await action("aaa", "open-session:id-2")).toBe("“onboarding-flow” is open behind the board: press Escape to see it.");
    expect(opened).toEqual(["id-2"]);
    expect(stateOf(fake).links).toBeUndefined();
    expect((await face("aaa"))?.status?.text).toBe(FOUND);
    await expect(action("aaa", "open-session:gone")).rejects.toThrow("That session is no longer in prifly.");
    expect(opened).toEqual(["id-2"]);
    // "Read it here" is the module's own `open`: it reads the card, and shows no session.
    await expect(open("card", "aaa")).rejects.toThrow("Trello");
    expect(opened).toEqual(["id-2"]);
  });

  test("what is sent: the card with its comments, each session's facts and the cards it is on", async () => {
    const fake = await running(
      [session("id-1", "fix-footer", { brief: { done: ["a", "b", "c", "d"], next: [], blocked: [], blockedOnYou: [] } }), SESSIONS[1] as ExtensionSession],
      finds("onboarding-flow"),
      { links: { "id-1": ["bbb"] } },
    );
    await action("aaa", "find-session");
    await until(asksAbout(FOUND));
    const sent = inputOf(fake.asks.find(isFind));
    expect(fake.asks.find(isFind)?.tier).toBe("balanced");
    expect(sent.card.title).toBe("Better boarding");
    expect(sent.card.comments[0].text).toBe("The welcome steps");
    expect(sent.sessions[0]).toMatchObject({ id: "s1", title: "fix-footer", done: ["b", "c", "d"], onCards: ["Footer"] });
    expect(sent.sessions[1]).toMatchObject({ id: "s2", branch: "odi-130", onCards: [] });
    expect(fake.logs.join("\n")).not.toContain("onboarding");
  });

  test("one the reader said no to is remembered and not offered to the model again", async () => {
    const fake = await running(SESSIONS, finds("onboarding-flow"));
    await action("aaa", "find-session");
    await until(asksAbout(FOUND));
    await action("aaa", "reject-session:id-2");
    expect(stateOf(fake).unlinked).toEqual({ "id-2": ["aaa"] });
    expect((await face("aaa"))?.status).toBeUndefined();
    await action("aaa", "find-session");
    await until(asksAbout("No session found for it"));
    expect(inputOf(fake.asks.filter(isFind)[1]).sessions.map((s: { title: string }) => s.title)).toEqual(["fix-footer"]);
  });

  test("a refusal and an answer that does not read are said on the card, which can be asked again", async () => {
    let next: LlmAnswer = { ok: false, code: "not-allowed", reason: "x" };
    await running(SESSIONS, (request) => (isFind(request) ? next : ok({ cards: [] })));
    await action("aaa", "find-session");
    await until(asksAbout("Allow Trello to use models in Settings, Models"));
    expect(ids(await face("aaa"))).toContain("find-session");
    for (const bad of [ok({ session: "s99" }), { ...ok(null), text: "no json" } as LlmAnswer]) {
      next = bad;
      await action("aaa", "find-session");
      await until(asksAbout("Could not look for its session, try again"));
    }
  });

  test("a card with a session, and a prifly without a model, offer no search", async () => {
    await running(SESSIONS, finds(""), { links: { "id-1": ["bbb"] } });
    expect(ids(await face("bbb"))).not.toContain("find-session");
    stop();
    await running(SESSIONS, finds(""), {}, ["launch-status"]);
    expect(ids(await face("aaa"))).toEqual(["ignore", "link", "archive"]);
  });
});

test("linking another way while it looks drops the answer, and 'nothing found' leaves after a minute", async () => {
  let answer: (value: LlmAnswer) => void = () => {};
  const fake = fakePrifly("/x", { sessions: SESSIONS, llm: () => new Promise((resolve) => { answer = resolve; }) });
  const world = await load(fake.api);
  const timers: { run: () => void; ms: number }[] = [];
  const finder = createFinder(fake.api, { world: () => world, ask: askQueue(fake.api), setTimer: (run, ms) => timers.push({ run, ms }) });
  const one = card("aaa", "Better boarding") as never;
  finder.start(one);
  await until(() => fake.asks.length === 1);
  finder.clear("aaa");
  answer(ok({ session: "s2" }));
  await Bun.sleep(10);
  expect(finder.status("aaa")).toBeNull();
  finder.start(one);
  await until(() => fake.asks.length === 2);
  answer(ok({ session: "" }));
  await until(() => timers.length === 1);
  expect(finder.status("aaa")?.text).toBe("No session found for it");
  expect(timers[0]?.ms).toBe(ANSWER_MS);
  timers[0]?.run();
  expect(finder.status("aaa")).toBeNull();
});

test("asks run one at a time, in order, and a failed one does not stop the next", async () => {
  let running = 0;
  let most = 0;
  const fake = fakePrifly("/x", {
    llm: async (request) => {
      running += 1;
      most = Math.max(most, running);
      await Bun.sleep(5);
      running -= 1;
      if (request.prompt === "1") throw new Error("down");
      return ok(request.prompt);
    },
  });
  const ask = askQueue(fake.api);
  const all = await Promise.allSettled(["1", "2", "3"].map((prompt) => ask({ tier: "balanced", system: "", prompt })));
  expect(all.map((one) => one.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect(most).toBe(1);
  expect(fake.asks.map((one) => one.prompt)).toEqual(["1", "2", "3"]);
});

test("parseFound tells none from an answer that does not read", () => {
  expect(parseFound('{"session":""}', SESSIONS)).toBeNull();
  expect(parseFound('{"session":"s1"}', SESSIONS)?.id).toBe("id-1");
  expect(parseFound('{"session":"id-1"}', SESSIONS)).toBeUndefined();
  expect(parseFound("[]", SESSIONS)).toBeUndefined();
});
