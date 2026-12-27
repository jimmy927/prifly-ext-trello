import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionApi } from "./prifly-api";
import { archiveSettings, hasArchiveFollowUps, summaryPrompt, summaryTool } from "./summary";
import { attachPicture } from "./trello";

const api = (fields: Partial<ExtensionApi>) => fields as ExtensionApi;

describe("archiveSettings", () => {
  test("a prifly without settings: summary ticked, the card left where it is", () => {
    expect(archiveSettings(api({}))).toEqual({ summaryOnArchive: true, archiveColumn: "" });
  });

  test("the reader's values", () => {
    const settings = { summaryOnArchive: false, archiveColumn: "Done" };
    expect(archiveSettings(api({ settings }))).toEqual(settings);
  });
});

test("archive fields only for a prifly that takes them", () => {
  expect(hasArchiveFollowUps(api({}))).toBe(false);
  expect(hasArchiveFollowUps(api({ features: ["archive-follow-ups"] }))).toBe(true);
});

test("the summary turn names the card and the tool", () => {
  const prompt = summaryPrompt({ name: "Fix login", shortLink: "aB3dE", url: "https://t/c/aB3dE" });
  expect(prompt).toContain("“Fix login”");
  expect(prompt).toContain("card `aB3dE`");
  expect(prompt).toContain("mcp__prifly__trello_post_summary");
});

describe("trello_post_summary", () => {
  const realFetch = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  const png = join(dir, "kallor.png");
  writeFileSync(png, "PNG");
  const att = "https://trello.com/1/cards/c1/attachments/a1";
  const small = { url: `${att}/previews/p1/download/kallor.png`, width: 150, height: 53 };
  const full = { url: `${att}/previews/p2/download/kallor.png`, width: 1150, height: 405 };
  let calls: { url: string; method: string; body: unknown }[] = [];

  function fake(upload: object, reads: object[] = []) {
    calls = [];
    globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });
      if (method === "POST" && url.includes("/cards/c1/attachments")) return Response.json(upload);
      if (method === "GET" && url.includes("/cards/c1/attachments/a1")) return Response.json(reads.shift() ?? upload);
      if (method === "POST" && url.includes("/cards/c1/actions/comments")) return Response.json({});
      return new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
  }
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const run = (args: Record<string, unknown>) =>
    summaryTool(() => ({ key: "k", token: "t" })).call(args, { session: "s", signal: new AbortController().signal });
  const posted = () => {
    const call = calls.find((c) => c.url.includes("/actions/comments"));
    return (JSON.parse(String(call?.body)) as { text: string }).text;
  };

  test("the comment draws the picture from its largest preview, not the attachment's download address", async () => {
    fake({ id: "a1", url: `${att}/download/kallor.png`, previews: [small, full] });
    await run({ card: "c1", text: "Klart.", pictures: [{ path: png, caption: "Källorna" }] });
    expect(posted()).toBe(`Klart.\n\n![Källorna](${full.url})`);
  });

  test("the picture is not made the card's cover", async () => {
    fake({ id: "a1", url: `${att}/download/kallor.png`, previews: [full] });
    await run({ card: "c1", text: "Klart.", pictures: [{ path: png }] });
    const upload = calls.find((c) => c.method === "POST" && c.url.includes("/attachments"));
    expect((upload?.body as FormData).get("setCover")).toBe("false");
  });

  test("previews Trello makes after the upload are read back", async () => {
    fake({ id: "a1", url: `${att}/download/kallor.png`, previews: [] }, [
      { id: "a1", url: `${att}/download/kallor.png`, previews: [full] },
    ]);
    await run({ card: "c1", text: "Klart.", pictures: [{ path: png }] });
    expect(posted()).toContain(`![kallor.png](${full.url})`);
  });

  test("a picture Trello makes no preview of keeps the attachment's own address", async () => {
    const download = `${att}/download/kallor.png`;
    fake({ id: "a1", url: download });
    const at = await attachPicture("c1", png, "kallor.png", { key: "k", token: "t" }, [0, 0]);
    expect(at).toBe(download);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);
  });
});
