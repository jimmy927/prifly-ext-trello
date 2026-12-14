import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCardTool } from "./create-card-tool";
import { fakePrifly } from "./fake-prifly";
import { action, activate, launched, move } from "./index";
import type { ConfirmSpec } from "./prifly-api";
import { isDoneColumn, positionIn } from "./trello";
import { updateCardTool } from "./update-card-tool";
import { load, type World } from "./world";

const realFetch = globalThis.fetch;
let writes: { url: URL; method: string; body: string }[] = [];

const LISTS = [
  { id: "l1", name: "Inbox" },
  { id: "l2", name: "Backlog" },
  { id: "l3", name: "DONE" },
];
const card = (id: string) => ({
  id,
  shortLink: id,
  name: id,
  desc: "",
  url: `https://trello.com/c/${id}`,
  idList: "l1",
  idBoard: "b1",
  labels: [],
  members: [],
  due: null,
  dueComplete: false,
  badges: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
});

beforeEach(() => {
  writes = [];
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ url, method, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "new", url: "https://trello.com/c/new" }));
    }
    if (url.pathname === "/1/boards/b1/lists") return Response.json(LISTS);
    if (url.pathname === "/1/boards/b1/cards") return Response.json([card("c1"), card("c2")]);
    const found = /^\/1\/cards\/(c\d)$/.exec(url.pathname)?.[1];
    if (found !== undefined) return Response.json(card(found));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Where each write put its card: list and position (null: none sent). */
const moves = () => writes.map((w) => [w.url.searchParams.get("idList"), w.url.searchParams.get("pos")]);

describe("isDoneColumn and positionIn", () => {
  test("only a column named done, any case", () => {
    expect(["done", "Done", "DONE"].map(isDoneColumn)).toEqual([true, true, true]);
    expect(["Done 2025", "Not done", "Released", ""].map(isDoneColumn)).toEqual([false, false, false, false]);
  });

  test("an asked position wins over the column's default", () => {
    expect(positionIn("Done", undefined)).toBe("top");
    expect(positionIn("Done", "bottom")).toBe("bottom");
    expect(positionIn("Inbox", undefined)).toBe("bottom");
    expect(positionIn("Inbox", "top")).toBe("top");
  });
});

async function tools() {
  const world = await load(fakePrifly("/x").api);
  world.session = { token: "tok" } as World["session"];
  world.state.board = "b1";
  world.state.boardName = "Work";
  const shown: ConfirmSpec[] = [];
  world.api.confirm = async (spec) => {
    shown.push(spec);
    return true;
  };
  const context = { session: "s", signal: new AbortController().signal };
  return {
    shown,
    update: (args: Record<string, unknown>) => updateCardTool(() => world).call(args, context),
    create: (args: Record<string, unknown>) => createCardTool(() => world).call(args, context),
  };
}

describe("trello_update_card into done", () => {
  test("one card goes to the top, and the confirm card says so", async () => {
    const { shown, update } = await tools();
    await update({ card: "c1", column: "done" });
    expect(moves()).toEqual([["l3", "top"]]);
    expect(shown[0]?.content).toContain("Inbox → DONE (top)");
    expect(shown[0]?.markdown).toContain("Inbox → DONE (top)");
  });

  test("a batch puts done moves on top and leaves the others at the bottom", async () => {
    const { shown, update } = await tools();
    await update({ updates: [{ card: "c1", column: "Done" }, { card: "c2", column: "Backlog" }] });
    expect(moves()).toEqual([["l3", "top"], ["l2", "bottom"]]);
    expect(shown[0]?.content).toContain("Inbox → DONE (top)");
    expect(shown[0]?.content).toContain("Inbox → Backlog (bottom)");
  });

  test("an explicit bottom is honoured, single and batch", async () => {
    const { shown, update } = await tools();
    await update({ card: "c1", column: "Done", position: "bottom" });
    await update({ updates: [{ card: "c2", column: "Done", position: "bottom" }] });
    expect(moves()).toEqual([["l3", "bottom"], ["l3", "bottom"]]);
    expect(shown[0]?.content).toContain("Inbox → DONE (bottom)");
  });
});

describe("trello_create_card in done", () => {
  const made = () => writes.map((w) => (JSON.parse(w.body) as { pos: string }).pos);

  test("defaults to the top, and the confirm card says so", async () => {
    const { shown, create } = await tools();
    await create({ column: "Done", title: "T" });
    expect(made()).toEqual(["top"]);
    expect(shown[0]?.summary).toBe('Create "T" at the top of DONE on Work');
    expect(shown[0]?.details).toContain("position: top");
  });

  test("an explicit bottom is honoured", async () => {
    const { shown, create } = await tools();
    await create({ column: "Done", title: "T", position: "bottom" });
    expect(made()).toEqual(["bottom"]);
    expect(shown[0]?.details).toContain("position: bottom");
  });
});

/** The extension running against the fake board, with `inProgress` as given. */
async function running(inProgress = "Backlog") {
  const fake = fakePrifly("/x", { settings: { inProgress } });
  fake.secrets.set("token", "t".repeat(40));
  await fake.database.set("state", { board: "b1", boardName: "Work" });
  Object.assign(fake.api, { show: () => {}, sessions: () => [] });
  return activate(fake.api);
}

describe("moves from the board, a chip and a started session", () => {
  let stop = () => {};
  afterEach(() => stop());

  test("move() into done sends top; into another column no position", async () => {
    stop = await running();
    await move("card", "c1", "l3");
    await move("card", "c2", "l2");
    expect(moves()).toEqual([["l3", "top"], ["l2", null]]);
  });

  test("the chip's move: into done sends top; into another column no position", async () => {
    stop = await running();
    expect(await action("c1", "move:l3")).toBe("Moved “c1” to DONE.");
    await action("c2", "move:l2");
    expect(moves()).toEqual([["l3", "top"], ["l2", null]]);
  });

  test("a started session whose in-progress column is done sends top", async () => {
    stop = await running("done");
    await launched("card", "c1", "s1");
    expect(moves()).toEqual([["l3", "top"]]);
  });

  test("a started session moves to another column with no position", async () => {
    stop = await running();
    await launched("card", "c1", "s1");
    expect(moves()).toEqual([["l2", null]]);
  });
});
