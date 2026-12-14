import { describe, expect, test } from "bun:test";
import { cardNumbers, titleLinks } from "./title-match";

describe("cardNumbers", () => {
  test("Trello N, any case, in brackets or not, every number in the title", () => {
    expect(cardNumbers("Fix the footer (Trello 12)")).toEqual([12]);
    expect(cardNumbers("TRELLO 7: header")).toEqual([7]);
    expect(cardNumbers("trello 3 and Trello 40, Trello 3")).toEqual([3, 40]);
    expect(cardNumbers("Done in Trello 12.")).toEqual([12]);
  });

  test("a bare number, a hash or a longer word is no card", () => {
    for (const title of [
      "Fix 12",
      "Fix #12",
      "Trello #12",
      "xTrello 12",
      "Trello 12b",
      "Trello 2.0",
      "Trello",
      "Trello  ",
      "Trello12",
    ]) {
      expect(cardNumbers(title)).toEqual([]);
    }
  });
});

describe("titleLinks", () => {
  const cards = [
    { shortLink: "aaa", idShort: 1 },
    { shortLink: "bbb", idShort: 2 },
    { shortLink: "ccc" },
  ];
  const sessions = [{ id: "s1", title: "Work (Trello 1) and Trello 2" }];

  test("pairs a session with the cards its title names, once", () => {
    expect(titleLinks(sessions, cards, { links: {}, unlinked: {} })).toEqual([
      ["s1", "aaa"],
      ["s1", "bbb"],
    ]);
  });

  test("leaves out what is linked and what the reader unlinked", () => {
    expect(titleLinks(sessions, cards, { links: { s1: ["aaa"] }, unlinked: { s1: ["bbb"] } })).toEqual([]);
  });
});
