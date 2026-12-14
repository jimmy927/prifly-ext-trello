import { describe, expect, test } from "bun:test";
import {
  askSession,
  briefStatus,
  cardKey,
  oneLine,
  settledStatus,
  statusOf,
  stockholmDate,
  stockholmDay,
} from "./card-status";
import type { ExtensionSession } from "./prifly-api";
import type { TrelloCard } from "./trello";

const NOW = Date.parse("2026-12-14T10:00:00Z");

const session = (extra: Partial<ExtensionSession> = {}): ExtensionSession => ({
  id: "s1",
  title: "Invented session",
  cwd: "/x",
  state: "idle",
  ...extra,
});

const card = {
  id: "i1",
  shortLink: "c1",
  name: "Invented card",
  desc: "Words",
  labels: [{ name: "Bug", color: "red" }],
  due: null,
  dateLastActivity: "2026-12-10T10:00:00Z",
} as unknown as TrelloCard;

const brief = (extra: Partial<NonNullable<ExtensionSession["brief"]>>) => ({
  done: [],
  next: [],
  blocked: [],
  blockedOnYou: [],
  ...extra,
});

describe("oneLine", () => {
  test("folds newlines, trims and cuts at 80", () => {
    expect(oneLine("  a\n\nb  ")).toBe("a b");
    expect(oneLine("x".repeat(200)).length).toBe(80);
    expect(oneLine("   ")).toBe("");
    expect(oneLine(7)).toBe("");
  });
});

describe("Stockholm dates", () => {
  test("a snooze ending just before midnight UTC is the next day in Stockholm", () => {
    const at = Date.parse("2026-12-16T23:30:00Z");
    expect(stockholmDate(at)).toBe("17 Dec");
    expect(stockholmDay(at)).toBe("2026-12-17");
    expect(stockholmDate(Date.parse("2026-07-01T22:30:00Z"))).toBe("2 Jul");
  });

  test("the snooze fallback says it", () => {
    const snoozed = session({ snoozedUntil: "2026-12-16T23:30:00Z" });
    expect(briefStatus([snoozed], NOW)).toEqual({ tone: "warning", text: "Snoozed until 17 Dec" });
    expect(briefStatus([session({ snoozedUntil: "2026-12-01T00:00:00Z" })], NOW)).toBeNull();
  });
});

describe("settledStatus", () => {
  test("a done column with a session is good, with the newest done item when short", () => {
    const old = session({ id: "a", brief: brief({ done: ["Old thing"] }) });
    const newer = session({ id: "b", brief: brief({ done: ["First", "Shipped the footer"] }) });
    expect(settledStatus("Done", [old, newer])).toEqual({ tone: "good", text: "Shipped the footer" });
    expect(settledStatus("Done", [newer, session({ id: "c" })])).toEqual({
      tone: "good",
      text: "Shipped the footer",
    });
  });

  test("a long item or none is Finished, and a done card with no session has no status", () => {
    expect(settledStatus("done", [session({ brief: brief({ done: ["y".repeat(61)] }) })])).toEqual({
      tone: "good",
      text: "Finished",
    });
    expect(settledStatus("Done", [session()])).toEqual({ tone: "good", text: "Finished" });
    expect(settledStatus("Done", [])).toBeNull();
  });

  test("a session working now is info, starting, working and agents alike", () => {
    for (const state of ["starting", "working", "agents"]) {
      expect(settledStatus("Doing", [session({ state })])).toEqual({ tone: "info", text: "Being worked on" });
    }
    expect(settledStatus("Doing", [session({ state: "idle" })])).toBeNull();
  });

  test("an archived session is not working on anything", () => {
    expect(settledStatus("Doing", [session({ state: "working", archived: true })])).toBeNull();
  });
});

describe("commit hashes in a brief's lines", () => {
  const done = (item: string) =>
    settledStatus("Done", [session({ brief: brief({ done: [item] }) })])?.text;

  test("a parenthesised hash goes, before the length is checked", () => {
    expect(done("Footer narrowed, landed on master (1a2b3c4d)")).toBe("Footer narrowed, landed on master");
    expect(done("Landed (commit 1a2b3c4d), all checks green")).toBe("Landed, all checks green");
    expect(done(`${"y".repeat(60)} (${"1a2b3c4d".repeat(5)})`)).toBe("y".repeat(60));
    expect(briefStatus([session({ brief: brief({ blockedOnYou: ["Land the footer (1a2b3c4d)"] }) })], NOW)).toEqual({
      tone: "critical",
      text: "Land the footer",
    });
    expect(briefStatus([session({ brief: brief({ blocked: ["CI on the footer (1A2B3C4)"] }) })], NOW)).toEqual({
      tone: "warning",
      text: "CI on the footer",
    });
  });

  test("an ordinary parenthesis stays", () => {
    for (const line of [
      "Shipped it (2 files)",
      "Shipped it (Trello 12)",
      "Shipped it (defaced)",
      "Shipped it (1a2b3c)",
      "Shipped 1a2b3c4d",
    ]) {
      expect(done(line)).toBe(line);
    }
  });
});

describe("statusOf", () => {
  const key = (sessions: ExtensionSession[]) => cardKey(card, "Doing", sessions, NOW);
  const context = (sessions: ExtensionSession[]) => ({ column: "Doing", sessions });

  test("a stored judgement with the current key is mapped to its colour", () => {
    const s = [session()];
    const stored = (move: "reader" | "other" | "working" | "done", line = "Say yes") => ({ key: key(s), move, line });
    expect(statusOf(card, context(s), stored("reader"), NOW)).toEqual({ tone: "critical", text: "Say yes" });
    expect(statusOf(card, context(s), stored("other"), NOW)?.tone).toBe("warning");
    expect(statusOf(card, context(s), stored("working"), NOW)?.tone).toBe("info");
    expect(statusOf(card, context(s), stored("done"), NOW)?.tone).toBe("good");
  });

  test("a judgement for other facts is not used", () => {
    const s = [session()];
    expect(statusOf(card, context(s), { key: "old", move: "reader", line: "x" }, NOW)).toBeNull();
  });

  test("none shows the fallback for a card with a session and nothing for one without", () => {
    const blocked = [session({ brief: brief({ blocked: ["Waiting for access"] }) })];
    const none = { key: key(blocked), move: "none" as const, line: "" };
    expect(statusOf(card, context(blocked), none, NOW)).toEqual({ tone: "warning", text: "Waiting for access" });
    expect(statusOf(card, context([]), { ...none, key: key([]) }, NOW)).toBeNull();
  });

  test("a working session beats a cached judgement", () => {
    const s = [session({ state: "working" })];
    expect(statusOf(card, context(s), { key: key(s), move: "reader", line: "Land it" }, NOW)).toEqual({
      tone: "info",
      text: "Being worked on",
    });
  });

  test("asksYou or blockedOnYou with a cached other judgement is warning, with the judgement's line", () => {
    for (const extra of [{ asksYou: true }, { brief: brief({ blockedOnYou: ["Pick a colour"] }) }]) {
      const s = [session(extra)];
      expect(statusOf(card, context(s), { key: key(s), move: "other", line: "Mail sent, awaiting Anna" }, NOW)).toEqual({
        tone: "warning",
        text: "Mail sent, awaiting Anna",
      });
    }
  });

  test("asksYou alone is the last fallback", () => {
    expect(statusOf(card, context([session({ asksYou: true })]), undefined, NOW)).toEqual({
      tone: "critical",
      text: "Waiting for you",
    });
    const both = session({ asksYou: true, brief: brief({ blocked: ["B"], blockedOnYou: ["Y"] }) });
    expect(statusOf(card, context([both]), undefined, NOW)).toEqual({ tone: "critical", text: "Y" });
  });

  test("an archived session gives no fallback and no working status", () => {
    const archived = session({
      archived: true,
      state: "working",
      asksYou: true,
      snoozedUntil: "2027-01-01T00:00:00Z",
      brief: brief({ blocked: ["B"], blockedOnYou: ["Y"] }),
    });
    expect(statusOf(card, context([archived]), undefined, NOW)).toBeNull();
  });

  test("the first blockedOnYou beats the first blocked, across sessions", () => {
    const a = session({ id: "a", brief: brief({ blocked: ["Waiting on ops"] }) });
    const b = session({ id: "b", brief: brief({ blockedOnYou: ["Review the plan"] }) });
    expect(statusOf(card, context([a, b]), undefined, NOW)).toEqual({ tone: "critical", text: "Review the plan" });
  });

  test("asksYou is neither sent nor part of the key", () => {
    const a = [session({ asksYou: false })];
    const b = [session({ asksYou: true })];
    expect(key(a)).toBe(key(b));
    expect(JSON.stringify(askSession(b[0] as ExtensionSession))).not.toContain("asksYou");
  });

  test("the key changes with a fact, and with the local day", () => {
    expect(key([session()])).not.toBe(key([session({ state: "working" })]));
    expect(cardKey(card, "Doing", [], NOW)).not.toBe(cardKey(card, "Doing", [], NOW + 86_400_000));
    expect(cardKey(card, "Doing", [], NOW)).not.toBe(cardKey({ ...card, desc: "Other" }, "Doing", [], NOW));
  });
});
