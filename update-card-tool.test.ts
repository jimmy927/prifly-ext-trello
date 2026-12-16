import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakePrifly } from "./fake-prifly";
import type { ConfirmSpec } from "./prifly-api";
import { updateCardTool } from "./update-card-tool";
import { load, type World } from "./world";

const realFetch = globalThis.fetch;
let calls: { url: string; method: string; body: string }[] = [];
let failPutFor = "";
const SHOT = `https://trello.com/1/cards/c1/attachments/${"a".repeat(24)}/download/shot.png`;
let shotStatus = 200;
let shotAuth = "";

type FakeCard = { id: string; name: string; desc: string; url: string; idList: string; idBoard: string; labels: { id: string; name: string; color: string }[]; due: string | null };
const cardsById: Record<string, FakeCard> = {
  c1: { id: "c1", name: "One", desc: "old", url: "https://trello.com/c/s1", idList: "l1", idBoard: "b1", labels: [{ id: "x1", name: "eltel", color: "green" }], due: null },
  c2: { id: "c2", name: "Two", desc: "", url: "https://trello.com/c/s2", idList: "l2", idBoard: "b1", labels: [], due: new Date(2026, 11, 17, 12).toISOString() },
};
const boardLabelList = [
  { id: "x1", name: "eltel", color: "green" },
  { id: "x2", name: "Väntar på svar", color: "orange" },
];

beforeEach(() => {
  calls = [];
  failPutFor = "";
  shotStatus = 200;
  shotAuth = "";
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: String(init?.body ?? "") });
    if (url.includes("/boards/b1/lists"))
      return new Response(JSON.stringify([{ id: "l1", name: "Inbox" }, { id: "l2", name: "Backlog" }]));
    if (method === "GET" && url.includes("/boards/b1/labels")) return new Response(JSON.stringify(boardLabelList));
    if (method === "POST" && url.includes("/1/labels?")) return new Response(JSON.stringify({ id: "new1", name: "Brand new", color: "yellow" }));
    if (method === "POST" && url.includes("/idLabels")) return new Response("[]");
    if (method === "DELETE" && url.includes("/idLabels/")) return new Response("{}");
    if (url === SHOT) {
      shotAuth = new Headers(init?.headers).get("Authorization") ?? "";
      return shotStatus === 200
        ? new Response("PNG", { headers: { "content-type": "image/png" } })
        : new Response("no", { status: shotStatus });
    }
    const found = /\/cards\/([A-Za-z0-9]+)(\/|\?)/.exec(url);
    const card = found?.[1] === undefined ? undefined : cardsById[found[1]];
    if (method === "GET" && card !== undefined) return new Response(JSON.stringify(card));
    if (method === "PUT" && card !== undefined) {
      if (card.id === failPutFor) return new Response("no", { status: 500 });
      return new Response("{}");
    }
    if (method === "POST" && url.includes("/actions/comments")) return new Response("{}");
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function setup(answer: boolean) {
  const world = await load(fakePrifly("/x").api);
  world.session = { token: "tok" } as World["session"];
  const shown: ConfirmSpec[] = [];
  world.api.confirm = async (spec) => {
    shown.push(spec);
    return answer;
  };
  const tool = updateCardTool(() => world);
  return { shown, run: (args: Record<string, unknown>) => tool.call(args, { session: "s", signal: new AbortController().signal }) };
}
const writes = () => calls.filter((c) => c.method !== "GET");

describe("trello_update_card", () => {
  test("move shows from → to and writes list and position", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", column: "backlog", position: "top" });
    expect(shown[0]?.content).toContain("Inbox → Backlog");
    expect(shown[0]?.content).toContain("One");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.url).toContain("idList=l2");
    expect(writes()[0]?.url).toContain("pos=top");
    expect(answer).toContain("moved to Backlog");
  });

  test("comment is posted", async () => {
    const { run } = await setup(true);
    await run({ card: "https://trello.com/c/c1/x", comment: "obsolete" });
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(writes()[0]?.body ?? "{}")).toEqual({ text: "obsolete" });
  });

  test("markdown quotes the comment and description whole; content is unchanged", async () => {
    const { shown, run } = await setup(true);
    const body = "**bold**\n\n- one\n- two";
    await run({ card: "c1", comment: body, description_append: "## Head" });
    expect(shown[0]?.markdown).toBe(
      "**One** (in Inbox)\n\nComment:\n\n> **bold**\n>\n> - one\n> - two\n\nAdded to the description:\n\n> ## Head",
    );
    expect(shown[0]?.content).toBe(`“One” (in Inbox)\n  comment: ${body}\n  append to description: ## Head`);
  });

  test("a Trello picture in the comment is drawn on the card; the comment keeps its address", async () => {
    const { shown, run } = await setup(true);
    const body = `Look:\n\n![Mockup](${SHOT})\n\n- one`;
    await run({ card: "c1", comment: body });
    expect(shown[0]?.markdown).toContain(`> ![Mockup](data:image/png;base64,${btoa("PNG")})\n>\n> - one`);
    expect(shown[0]?.markdown).not.toContain(SHOT);
    expect(shotAuth).toContain('oauth_token="tok"');
    expect(shown[0]?.content).toContain(SHOT);
    expect(JSON.parse(writes()[0]?.body ?? "{}")).toEqual({ text: body });
  });

  test("a picture Trello does not give is a link on the card", async () => {
    const { shown, run } = await setup(true);
    shotStatus = 404;
    await run({ card: "c1", comment: `![Mockup](${SHOT})` });
    expect(shown[0]?.markdown).toContain(`> [Mockup](${SHOT})`);
    expect(writes()).toHaveLength(1);
  });

  test("a picture from elsewhere is left alone and never sent the login", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", comment: "![x](https://example.com/x.png)" });
    expect(shown[0]?.markdown).toContain("![x](https://example.com/x.png)");
    expect(calls.some((c) => c.url.includes("example.com"))).toBe(false);
  });

  test("markdown escapes a card's name", async () => {
    const { shown, run } = await setup(true);
    cardsById["c3"] = { ...cardsById["c1"]!, id: "c3", name: "a*b_c" };
    await run({ card: "c3", archive: true });
    delete cardsById["c3"];
    expect(shown[0]?.markdown).toBe("**a\\*b\\_c** (in Inbox)\n\n- archive");
    expect(shown[0]?.content).toContain("a*b_c");
  });

  test("append keeps the old description under a blank line", async () => {
    const { run } = await setup(true);
    await run({ card: "c1", description_append: "more" });
    expect(JSON.parse(writes()[0]?.body ?? "{}")).toEqual({ desc: "old\n\nmore" });
    await run({ card: "c2", description_append: "first" });
    expect(JSON.parse(writes()[1]?.body ?? "{}")).toEqual({ desc: "first" });
  });

  test("archive comes after the other changes", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", comment: "done", archive: true, column: "Backlog" });
    expect(shown[0]?.content).toContain("archive");
    expect(writes().map((w) => (w.url.includes("closed=true") ? "archive" : w.method === "POST" ? "comment" : "move"))).toEqual(["move", "comment", "archive"]);
  });

  test("cancelled changes nothing", async () => {
    const { run } = await setup(false);
    const answer = await run({ card: "c1", archive: true });
    expect(answer).toStartWith("Not done: you cancelled");
    expect(writes()).toHaveLength(0);
  });

  test("an unknown column lists the valid ones and asks nothing", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", column: "Nope" });
    expect(answer).toContain("Valid columns: Inbox, Backlog");
    expect(shown).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  test("no change given is refused", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1" });
    expect(answer).toContain("no change given");
    expect(shown).toHaveLength(0);
  });

  test("a batch is one confirm card and writes every update", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({
      updates: [{ card: "c1", column: "Backlog" }, { card: "c2", comment: "dup", archive: true }],
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]?.content).toContain("One");
    expect(shown[0]?.content).toContain("Two");
    expect(shown[0]?.markdown).toBe(
      "**One** (in Inbox)\n\n- move: Inbox → Backlog (bottom)\n\n---\n\n**Two** (in Backlog)\n\n- archive\n\nComment:\n\n> dup",
    );
    expect(writes()).toHaveLength(3);
    expect(answer).toContain("Updated 2 cards");
  });

  test("one invalid entry refuses the whole batch, naming it", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ updates: [{ card: "c1", column: "Backlog" }, { card: "c2", column: "Nope" }] });
    expect(answer).toContain("update 2 (c2)");
    expect(shown).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  test("a part-way failure says what was done and what was not", async () => {
    const { run } = await setup(true);
    failPutFor = "c2";
    const answer = await run({
      updates: [{ card: "c1", column: "Backlog" }, { card: "c2", archive: true }],
    });
    expect(answer).toContain("Stopped at update 2");
    expect(answer).toContain("Done:\n“One”");
  });

  test("adding an existing board label keeps the card's own", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", labels_add: ["väntar PÅ svar"] });
    expect(shown[0]?.content).toContain("label: + Väntar på svar");
    expect(shown[0]?.content).not.toContain("(new");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.method).toBe("POST");
    expect(writes()[0]?.url).toContain("/cards/c1/idLabels?");
    expect(writes()[0]?.url).toContain("value=x2");
    expect(answer).toContain("label Väntar på svar added");
  });

  test("adding a label the card has is a no-op, not an error", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", labels_add: ["ELTEL"] });
    expect(shown[0]?.content).toContain("already on the card");
    expect(writes()).toHaveLength(0);
    expect(answer).toContain("Updated 1 card");
  });

  test("a new label is created on the board with its colour, then added", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", labels_add: ["Brand new"], label_color: "Purple" });
    expect(shown[0]?.content).toContain("label: + Brand new (new, purple)");
    expect(writes()).toHaveLength(2);
    expect(writes()[0]?.url).toContain("/1/labels?");
    expect(writes()[0]?.url).toContain("idBoard=b1");
    expect(writes()[0]?.url).toContain("color=purple");
    expect(writes()[0]?.url).toContain("name=Brand+new");
    expect(writes()[1]?.url).toContain("value=new1");
  });

  test("a new label defaults to yellow", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", labels_add: ["Brand new"] });
    expect(shown[0]?.content).toContain("label: + Brand new (new, yellow)");
    expect(writes()[0]?.url).toContain("color=yellow");
  });

  test("a colour Trello does not have is refused", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", labels_add: ["x"], label_color: "teal" });
    expect(answer).toContain("not a Trello colour");
    expect(shown).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  test("removing a label takes it off the card and never deletes the board label", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", labels_remove: ["Eltel"] });
    expect(shown[0]?.content).toContain("label: − eltel");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.method).toBe("DELETE");
    expect(writes()[0]?.url).toContain("/cards/c1/idLabels/x1?");
  });

  test("removing a label the card lacks refuses the call", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({ card: "c1", labels_remove: ["nope"] });
    expect(answer).toContain('has no label "nope"');
    expect(answer).toContain("Labels on it: eltel");
    expect(shown).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  test("a due date given as a day is set at noon local and shown as that day", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", due: "2026-12-17" });
    expect(shown[0]?.content).toContain("due: none → Thu 17 Dec 2026");
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.method).toBe("PUT");
    const due = new URL(writes()[0]?.url ?? "").searchParams.get("due") ?? "";
    expect(new Date(due).getTime()).toBe(new Date(2026, 11, 17, 12).getTime());
  });

  test("a due date-time is kept to the minute", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c1", due: "2026-12-17T08:30:00Z" });
    expect(shown[0]?.content).toContain("due: none → Thu 17 Dec 2026");
    expect(new URL(writes()[0]?.url ?? "").searchParams.get("due")).toBe("2026-12-17T08:30:00.000Z");
  });

  test("null and an empty string clear the due date", async () => {
    const { shown, run } = await setup(true);
    await run({ card: "c2", due: null });
    expect(shown[0]?.content).toContain("→ none");
    expect(shown[0]?.content).toContain("due: Thu 17 Dec 2026");
    expect(new URL(writes()[0]?.url ?? "").searchParams.get("due")).toBe("null");
    await run({ card: "c2", due: "" });
    expect(new URL(writes()[1]?.url ?? "").searchParams.get("due")).toBe("null");
  });

  test("an invalid due date is refused", async () => {
    const { shown, run } = await setup(true);
    for (const due of ["2026-02-30", "next week", "17/12/2026"]) {
      expect(await run({ card: "c1", due })).toContain("not a valid date");
    }
    expect(shown).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });

  test("a batch with labels and due dates is one confirm card", async () => {
    const { shown, run } = await setup(true);
    const answer = await run({
      updates: [
        { card: "c1", labels_add: ["Brand new"], due: "2026-12-17" },
        { card: "c2", labels_add: ["Brand new", "Väntar på svar"], labels_remove: [], due: null },
      ],
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]?.content).toContain("due: none → Thu 17 Dec 2026");
    expect(shown[0]?.content).toContain("due: Thu 17 Dec 2026 → none");
    // the new label is created once for the whole batch: 1 create, 3 adds, 2 due writes
    expect(writes().filter((w) => w.url.includes("/1/labels?"))).toHaveLength(1);
    expect(writes().filter((w) => w.url.includes("/idLabels?"))).toHaveLength(3);
    expect(answer).toContain("Updated 2 cards");
  });

  test("not logged in", async () => {
    const world = await load(fakePrifly("/x").api);
    const answer = await updateCardTool(() => world).call({ card: "c1", archive: true }, { session: "s", signal: new AbortController().signal });
    expect(answer).toContain("Not logged in");
  });
});
