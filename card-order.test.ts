import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakePrifly, type FakePrifly } from "./fake-prifly";
import { activate, choices, move } from "./index";
import type { LaunchBoard } from "./prifly-api";
import { posBetween } from "./trello";

const list = [
  { shortLink: "c", pos: 300 },
  { shortLink: "a", pos: 100 },
  { shortLink: "b", pos: 200 },
];

describe("posBetween", () => {
  const at = (key: string, before: string | null, after: string | null) =>
    posBetween(list, key, { before, after });

  test("between two cards, whatever order Trello listed them in", () => {
    expect(at("c", "b", "a")).toBe(150);
    expect(at("a", "c", "b")).toBe(250);
    expect(at("new", "b", "a")).toBe(150);
  });

  test("the top and the bottom", () => {
    expect(at("c", "a", null)).toBe("top");
    expect(at("a", null, "c")).toBe("bottom");
    expect(posBetween([], "a", { before: null, after: null })).toBe("bottom");
  });

  test("below the last card shown, with a hidden one after it: right below the shown one", () => {
    expect(at("new", null, "a")).toBe(150);
  });

  test("a neighbour that left the list falls back to the other, then to the bottom", () => {
    expect(at("new", "gone", "a")).toBe(150);
    expect(at("new", "gone", "gone too")).toBe("bottom");
  });
});

describe("a card dropped at a place on the board", () => {
  const realFetch = globalThis.fetch;
  let cards: Record<string, unknown>[] = [];
  let refuse = false;
  let fake: FakePrifly;
  let stop = () => {};

  const card = (id: string, idList: string, pos: number) => ({
    id, shortLink: id, name: id, desc: "", url: `https://trello.com/c/${id}`, idList, pos,
    labels: [], members: [], due: null, dueComplete: false, dateLastActivity: "",
    badges: { comments: 0, attachments: 0, checkItems: 0, checkItemsChecked: 0 },
  });

  beforeEach(() => {
    refuse = false;
    cards = [card("c", "l1", 300), card("a", "l1", 100), card("x", "l2", 50), card("b", "l1", 200)];
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === "PUT") {
        if (refuse) return new Response("no", { status: 401 });
        const moved = cards.find((entry) => url.pathname.endsWith(`/${entry["id"]}`));
        const pos = url.searchParams.get("pos");
        const end = pos === "top" ? 1 : pos === "bottom" ? 9999 : Number(pos);
        Object.assign(moved ?? {}, { idList: url.searchParams.get("idList"), pos: end });
        return Response.json({});
      }
      if (url.pathname === "/1/boards/b1/lists")
        return Response.json([{ id: "l1", name: "Denna Vecka" }, { id: "l2", name: "Done" }]);
      if (url.pathname === "/1/boards/b1/cards") return Response.json(cards);
      const of = /^\/1\/lists\/(l\d)\/cards$/.exec(url.pathname)?.[1];
      if (of !== undefined) return Response.json(cards.filter((entry) => entry["idList"] === of));
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    stop();
    globalThis.fetch = realFetch;
  });

  async function start(features: string[] = ["launch-order"]) {
    fake = fakePrifly("/x", { features });
    fake.secrets.set("token", "t".repeat(40));
    await fake.database.set("state", { board: "b1", boardName: "Work" });
    Object.assign(fake.api, { show: () => {}, sessions: () => [] });
    stop = await activate(fake.api);
  }
  const board = async () => (await choices("card", "")) as LaunchBoard;
  const column = async (id: string) =>
    (await board()).items.filter((item) => item.group === id).map((item) => item.key);

  test("the board lists a column in Trello's order and takes drops only where prifly can", async () => {
    await start();
    expect(await column("l1")).toEqual(["a", "b", "c"]);
    expect((await board()).ordered).toBe(true);
    stop();
    await start([]);
    expect("ordered" in (await board())).toBe(false);
  });

  test("within its column, then into another one, Done included", async () => {
    await start();
    await move("card", "c", "l1", { before: "b", after: "a" });
    expect(await column("l1")).toEqual(["a", "c", "b"]);
    await move("card", "a", "l1", { before: null, after: "b" });
    expect(await column("l1")).toEqual(["c", "b", "a"]);
    await move("card", "b", "l2", { before: null, after: "x" });
    expect(await column("l2")).toEqual(["x", "b"]);
    expect(fake.changed).toEqual(["card", "card", "card"]);
  });

  test("a move Trello refuses has the board asked again, the card where it was", async () => {
    await start();
    refuse = true;
    await expect(move("card", "c", "l1", { before: "a", after: null })).rejects.toThrow("401");
    expect(fake.changed).toEqual(["card"]);
    expect(await column("l1")).toEqual(["a", "b", "c"]);
  });
});
