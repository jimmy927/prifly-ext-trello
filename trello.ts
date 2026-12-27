/**
 * Trello, as much of it as this extension needs: the reader's boards, one
 * board's lists and cards, a card read whole, its attachments on disk, and a
 * card moved to another list.
 *
 * Every call carries the app key and the reader's own token (`auth.ts`): the
 * key names prifly, the token is the person, and `/members/me/...` means
 * whoever that token belongs to — so each reader sees their own boards and
 * nobody else's.
 */

const API = "https://api.trello.com/1";

import type { Auth as Creds } from "./auth";

export type { Creds };

export type TrelloList = { id: string; name: string };

export type TrelloCard = {
  id: string;
  shortLink: string;
  /** The number Trello shows on the card ("#12"); absent from a card read without it. */
  idShort?: number;
  name: string;
  desc: string;
  url: string;
  idList: string;
  /** Where the card sits in its list, lower is higher up; absent from a card read without it. */
  pos?: number;
  due: string | null;
  dueComplete: boolean;
  /** When anything last happened on the card, as an ISO date. */
  dateLastActivity: string;
  /** A label may have a name and no colour, or a colour and no name. */
  labels: { name: string; color: string | null }[];
  members: { fullName: string; username: string }[];
  badges: {
    comments: number;
    attachments: number;
    checkItems: number;
    checkItemsChecked: number;
  };
};

export type TrelloComment = { at: string; by: string; text: string };

export type TrelloCheckItem = { name: string; state: string };

export type TrelloChecklist = { name: string; items: TrelloCheckItem[] };

export type TrelloAttachment = {
  id: string;
  name: string;
  url: string;
  isUpload: boolean;
  /** When it was attached, as Trello dates it. */
  at: string;
};

/** A card with everything on it: what a session is meant to start from. */
export type FullCard = {
  card: TrelloCard;
  comments: TrelloComment[];
  checklists: TrelloChecklist[];
  attachments: TrelloAttachment[];
};

/** Trello wants its key and token on every request. */
function url(path: string, creds: Creds, params: Record<string, string> = {}): string {
  const query = new URLSearchParams({ key: creds.key, token: creds.token, ...params });
  return `${API}${path}?${query.toString()}`;
}

async function get<T>(path: string, creds: Creds, params?: Record<string, string>): Promise<T> {
  const response = await fetch(url(path, creds, params));
  if (!response.ok) throw new Error(`Trello ${path}: ${response.status} ${response.statusText}`);
  return (await response.json()) as T;
}

/** The board's open lists, left to right as the board shows them. */
export function lists(board: string, creds: Creds): Promise<TrelloList[]> {
  return get<TrelloList[]>(`/boards/${board}/lists`, creds, { filter: "open", fields: "id,name" });
}

/**
 * Every open card on the board, with what the chooser and the chips show, each
 * list's cards in the order Trello shows them; the response order is not
 * relied on.
 */
export async function cards(board: string, creds: Creds): Promise<TrelloCard[]> {
  const found = await get<TrelloCard[]>(`/boards/${board}/cards`, creds, {
    filter: "open",
    members: "true",
    member_fields: "fullName,username",
    fields: "id,shortLink,idShort,name,desc,url,idList,pos,due,dueComplete,dateLastActivity,labels,badges",
  });
  return found.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
}

/** One comment on one card of a board, as the whole board's comments list them. */
export type BoardComment = {
  /** The short link of the card it is on. */
  card: string;
  at: string;
  /** The writer's name, and the username that tells whose it is. */
  by: string;
  username: string;
  text: string;
};

type BoardCommentAction = {
  date?: string;
  memberCreator?: { fullName?: string; username?: string };
  data?: { text?: string; card?: { shortLink?: string } };
};

/** The newest comments of the whole board in one call, newest first; Trello caps it at 1000. */
export async function boardComments(board: string, creds: Creds): Promise<BoardComment[]> {
  const actions = await get<BoardCommentAction[]>(`/boards/${board}/actions`, creds, {
    filter: "commentCard",
    limit: "1000",
  });
  return actions.flatMap((action) => {
    const card = action.data?.card?.shortLink;
    const text = action.data?.text;
    if (typeof card !== "string" || typeof text !== "string") return [];
    return [
      {
        card,
        at: action.date ?? "",
        by: action.memberCreator?.fullName ?? action.memberCreator?.username ?? "someone",
        username: action.memberCreator?.username ?? "",
        text,
      },
    ];
  });
}

export type ListCard = Pick<
  TrelloCard,
  "id" | "shortLink" | "name" | "url" | "idList" | "labels" | "dateLastActivity" | "due" | "dueComplete"
> & {
  /** Where the card sits in its list: lower is higher up. */
  pos: number;
};

/** Every open card of one list, with its `pos`; the response order is not relied on. */
export function listCards(idList: string, creds: Creds): Promise<ListCard[]> {
  return get<ListCard[]>(`/lists/${idList}/cards`, creds, {
    filter: "open",
    fields: "id,shortLink,name,url,idList,labels,dateLastActivity,pos,due,dueComplete",
  });
}

export function board(id: string, creds: Creds): Promise<{ id: string; name: string }> {
  return get(`/boards/${id}`, creds, { fields: "id,name" });
}

export type BoardSummary = { id: string; name: string; shortLink: string; closed: boolean };

/** The boards this token can see: the reader's own, whoever they are. */
export function myBoards(creds: Creds): Promise<BoardSummary[]> {
  return get<BoardSummary[]>("/members/me/boards", creds, {
    filter: "open",
    fields: "id,name,shortLink,closed",
  });
}

/** One card and everything hanging off it. */
export async function fullCard(id: string, creds: Creds): Promise<FullCard> {
  const [card, actions, checklists, attachments] = await Promise.all([
    get<TrelloCard>(`/cards/${id}`, creds, {
      members: "true",
      member_fields: "fullName,username",
      fields: "id,shortLink,name,desc,url,idList,due,dueComplete,labels,badges",
    }),
    get<CommentAction[]>(`/cards/${id}/actions`, creds, {
      filter: "commentCard",
      limit: "100",
    }),
    get<RawChecklist[]>(`/cards/${id}/checklists`, creds),
    get<RawAttachment[]>(`/cards/${id}/attachments`, creds),
  ]);
  return {
    card,
    // Trello hands them back newest first; a conversation reads the other way.
    comments: actions
      .map((action) => ({
        at: action.date,
        by: action.memberCreator?.fullName ?? action.memberCreator?.username ?? "someone",
        text: action.data?.text ?? "",
      }))
      .reverse(),
    checklists: checklists.map((list) => ({
      name: list.name,
      items: list.checkItems.map((item) => ({ name: item.name, state: item.state })),
    })),
    attachments: attachments.map((attachment) => ({
      id: attachment.id,
      name: attachment.name,
      url: attachment.url,
      isUpload: attachment.isUpload,
      at: attachment.date ?? "",
    })),
  };
}

type CommentAction = {
  date: string;
  memberCreator?: { fullName?: string; username?: string };
  data?: { text?: string };
};
type RawChecklist = { name: string; checkItems: { name: string; state: string }[] };
type RawAttachment = {
  id: string;
  name: string;
  url: string;
  isUpload: boolean;
  date?: string;
};

/** Off the board, where Trello keeps it until somebody sends it back. */
export async function archiveCard(id: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}`, creds, { closed: "true" }), { method: "PUT" });
  if (!response.ok) throw new Error(`Trello could not archive the card: ${response.status}`);
}

/**
 * Whether a list is a done column: named "done", any case. A card moved into
 * or made in one goes to its top, where it can be found again. Not the `done`
 * setting, which only picks the cards drawn in the quiet colour.
 */
export function isDoneColumn(name: string): boolean {
  return name.trim().toLowerCase() === "done";
}

/** Where a card goes in a column: as asked, else the top of a done column and the bottom of any other. */
export function positionIn(column: string, asked: unknown): "top" | "bottom" {
  if (asked === "top" || asked === "bottom") return asked;
  return isDoneColumn(column) ? "top" : "bottom";
}

/** Move a card to another list, leaving the position to Trello. */
export async function moveCard(id: string, idList: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}`, creds, { idList }), { method: "PUT" });
  if (!response.ok) throw new Error(`Trello could not move the card: ${response.status}`);
}

/** A comment on a card, in Trello's Markdown, as the reader. */
export async function comment(id: string, text: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}/actions/comments`, creds), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`Trello could not comment on the card: ${response.status}`);
}

/** A card's name and long id; throws when Trello does not know the card. */
export function cardHead(id: string, creds: Creds): Promise<{ id: string; name: string }> {
  return get<{ id: string; name: string }>(`/cards/${id}`, creds, { fields: "id,name" });
}

/** A file from disk attached to a card; its address on Trello, for a comment to show it by. */
export async function attach(
  id: string,
  path: string,
  name: string,
  creds: Creds,
): Promise<string> {
  const form = new FormData();
  form.append("name", name);
  form.append("file", Bun.file(path), name);
  const response = await fetch(url(`/cards/${id}/attachments`, creds), {
    method: "POST",
    body: form,
  });
  if (!response.ok) throw new Error(`Trello could not attach ${name}: ${response.status}`);
  return ((await response.json()) as { url: string }).url;
}

/** One of the scaled copies Trello makes of an uploaded picture. */
type RawPreview = { url: string; width?: number; height?: number };

/** The upload, as Trello answers it and as a later read of it does. */
type RawUpload = { id: string; url: string; previews?: RawPreview[] };

/** How long to wait between reads for Trello to make the previews, when the upload's answer has none. */
const PREVIEW_WAITS = [500, 1000, 2000];

/**
 * A picture from disk attached to a card, for a comment to draw it inline: the
 * address of its largest preview.
 *
 * Trello draws an image in a comment only from a preview's address,
 * `…/attachments/<id>/previews/<previewId>/download/<name>` — what its own
 * editor writes when a picture is pasted. The attachment's own `…/download/`
 * address shows as a grey "Preview unavailable" box. The picture is not made
 * the card's cover, which Trello does to an uploaded image unless told not to.
 * When Trello never makes a preview, the attachment's own address is the best
 * there is.
 */
export async function attachPicture(
  id: string,
  path: string,
  name: string,
  creds: Creds,
  waits: readonly number[] = PREVIEW_WAITS,
): Promise<string> {
  const form = new FormData();
  form.append("name", name);
  form.append("setCover", "false");
  form.append("file", Bun.file(path), name);
  const response = await fetch(url(`/cards/${id}/attachments`, creds), { method: "POST", body: form });
  if (!response.ok) throw new Error(`Trello could not attach ${name}: ${response.status}`);
  let upload = (await response.json()) as RawUpload;
  for (const wait of waits) {
    if (largest(upload.previews) !== null) break;
    await Bun.sleep(wait);
    upload = await get<RawUpload>(`/cards/${id}/attachments/${upload.id}`, creds, { fields: "id,url,previews" });
  }
  return largest(upload.previews) ?? upload.url;
}

function largest(previews: RawPreview[] | undefined): string | null {
  const area = (preview: RawPreview) => (preview.width ?? 0) * (preview.height ?? 0);
  const best = (previews ?? []).reduce<RawPreview | null>(
    (most, preview) => (most === null || area(preview) > area(most) ? preview : most),
    null,
  );
  return best?.url ?? null;
}

/**
 * An attachment, saved beside the others.
 *
 * Trello serves an upload's bytes only to a request that signs itself in the
 * OAuth header — key and token in the query string are refused — while an
 * attachment that is only a link to somewhere else is not Trello's to serve
 * at all, and is left to the session to fetch if it wants it.
 */
export async function download(
  attachment: TrelloAttachment,
  into: string,
  creds: Creds,
  /** What to call it: unique within the card, since "image.png" rarely is. */
  filename: string,
): Promise<string | null> {
  if (!attachment.isUpload) return null;
  const response = await fetch(attachment.url, {
    headers: {
      Authorization: `OAuth oauth_consumer_key="${creds.key}", oauth_token="${creds.token}"`,
    },
  });
  if (!response.ok) return null;
  const path = `${into}/${filename}`;
  await Bun.write(path, await response.arrayBuffer());
  return path;
}

/**
 * An attachment's bytes, for showing rather than saving.
 *
 * Only pictures, and only small ones: they travel to the window inside the
 * card's text as data, and a 20 MB photograph would be a 27 MB frame on a
 * socket that also carries the sessions.
 */
export type Picture = { mediaType: string; base64: string };

export async function pictureOf(
  attachment: Pick<TrelloAttachment, "url" | "isUpload">,
  creds: Creds,
  limitBytes: number,
  signal?: AbortSignal,
): Promise<Picture | null> {
  if (!attachment.isUpload) return null;
  const response = await fetch(attachment.url, {
    ...(signal === undefined ? {} : { signal }),
    headers: {
      Authorization: `OAuth oauth_consumer_key="${creds.key}", oauth_token="${creds.token}"`,
    },
  });
  if (!response.ok) return null;
  const mediaType = (response.headers.get("content-type") ?? "").split(";")[0] ?? "";
  if (!mediaType.startsWith("image/")) return null;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > limitBytes) return null;
  return { mediaType, base64: Buffer.from(bytes).toString("base64") };
}

/** The same picture as a `data:` URI, for prose that has to carry it. */
export function dataUrl(picture: Picture): string {
  return `data:${picture.mediaType};base64,${picture.base64}`;
}

/** A picture, read from a file already on disk. */
export async function pictureOfFile(path: string, mediaType: string): Promise<Picture> {
  return { mediaType, base64: Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64") };
}

/** A file name that is only a file name: no folders, no surprises. */
export function safeName(name: string): string {
  const cleaned = name.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "");
  return cleaned === "" ? "attachment" : cleaned.slice(0, 80);
}

/** What a card id is, whatever form it came in: a trello.com/c/ link, a short id or a long one. */
export function normalizeCardId(text: string): string {
  const found = /trello\.com\/c\/([A-Za-z0-9]+)/.exec(text);
  return (found?.[1] ?? text).trim();
}

export type SearchHit = { name: string; url: string; closed: boolean };

/** Trello's own full-text search over cards; it ranks open boards first. */
export async function searchCards(query: string, limit: number, creds: Creds): Promise<SearchHit[]> {
  const found = await get<{ cards?: SearchHit[] }>("/search", creds, {
    query,
    modelTypes: "cards",
    card_fields: "name,url,desc,idBoard,closed",
    cards_limit: String(limit),
    partial: "true",
  });
  return (found.cards ?? []).map((hit) => ({ name: hit.name, url: hit.url, closed: hit.closed === true }));
}

export type BoardEntry = { id: string; name: string; url: string; closed: boolean };

/** Every board the token can see, archived ones too; the caller filters. */
export async function boardsOf(creds: Creds): Promise<BoardEntry[]> {
  const boards = await get<BoardEntry[]>("/members/me/boards", creds, { fields: "name,url,closed" });
  return boards.map((entry) => ({ ...entry, closed: entry.closed === true }));
}

/** A list's name, for a card to say which column it is in. */
export async function listName(id: string, creds: Creds): Promise<string> {
  return (await get<{ name: string }>(`/lists/${id}`, creds, { fields: "name" })).name;
}

/** A card made at the top or bottom of a list; what Trello answers with. */
export async function createCard(
  idList: string,
  name: string,
  desc: string,
  pos: "top" | "bottom",
  creds: Creds,
): Promise<{ id: string; shortLink: string; url: string }> {
  const response = await fetch(url("/cards", creds), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idList, name, desc, pos }),
  });
  if (!response.ok) throw new Error(`Trello could not create the card: ${response.status}`);
  return (await response.json()) as { id: string; shortLink: string; url: string };
}

export type CardInfo = {
  id: string;
  name: string;
  desc: string;
  url: string;
  idList: string;
  idBoard: string;
  /** The labels on the card (absent in an answer that did not carry them). */
  labels?: BoardLabel[];
  /** The due date as an ISO date-time, or null. */
  due?: string | null;
};

/** A card's name, description, address, list, board, labels and due date; throws when Trello does not know it. */
export function cardInfo(id: string, creds: Creds): Promise<CardInfo> {
  return get<CardInfo>(`/cards/${id}`, creds, { fields: "id,name,desc,url,idList,idBoard,labels,due" });
}

export type BoardLabel = { id: string; name: string; color: string | null };

/** The colours Trello gives a label. */
export const LABEL_COLORS = ["green", "yellow", "orange", "red", "purple", "blue", "sky", "lime", "pink", "black"];

/** Every label of a board, named or not. */
export function boardLabels(board: string, creds: Creds): Promise<BoardLabel[]> {
  return get<BoardLabel[]>(`/boards/${board}/labels`, creds, { fields: "id,name,color", limit: "1000" });
}

/** A new label on a board; what Trello answers with. */
export async function createLabel(board: string, name: string, color: string, creds: Creds): Promise<BoardLabel> {
  const response = await fetch(url("/labels", creds, { name, color, idBoard: board }), { method: "POST" });
  if (!response.ok) throw new Error(`Trello could not create the label ${name}: ${response.status}`);
  return (await response.json()) as BoardLabel;
}

/** Put a board label on a card. */
export async function addLabel(id: string, idLabel: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}/idLabels`, creds, { value: idLabel }), { method: "POST" });
  if (!response.ok) throw new Error(`Trello could not add the label: ${response.status}`);
}

/** Take a label off a card; the board's label stays. */
export async function removeLabel(id: string, idLabel: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}/idLabels/${idLabel}`, creds), { method: "DELETE" });
  if (!response.ok) throw new Error(`Trello could not remove the label: ${response.status}`);
}

/** Set a card's due date (an ISO date-time), or clear it with null. */
export async function setDue(id: string, due: string | null, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}`, creds, { due: due ?? "null" }), { method: "PUT" });
  if (!response.ok) throw new Error(`Trello could not set the due date: ${response.status}`);
}

/** Replace a card's description (callers append by passing the old text plus the new). */
export async function setDescription(id: string, desc: string, creds: Creds): Promise<void> {
  const response = await fetch(url(`/cards/${id}`, creds), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ desc }),
  });
  if (!response.ok) throw new Error(`Trello could not update the description: ${response.status}`);
}

/** The cards a card is dropped between, by short link; null where there is none. */
export type Between = { before: string | null; after: string | null };

/**
 * The `pos` that puts the card `key` directly above `before`, or else directly
 * below `after`, in a list read just now. The half-way point to the card on the
 * other side is taken from the whole list, so a card the board did not show
 * (filtered out, ignored) keeps its place. A neighbour that has left the list
 * since falls back to the other one, and neither left means the bottom.
 */
export function posBetween(
  list: readonly Pick<ListCard, "shortLink" | "pos">[],
  key: string,
  { before, after }: Between,
): number | "top" | "bottom" {
  const rest = list.filter((card) => card.shortLink !== key).sort((a, b) => a.pos - b.pos);
  const indexOf = (shortLink: string | null) =>
    shortLink === null ? -1 : rest.findIndex((card) => card.shortLink === shortLink);
  const above = indexOf(before);
  // The index the card takes: the place of the one it goes above, or one past the one it goes below.
  const index = above !== -1 ? above : indexOf(after) + 1;
  if (above === -1 && index === 0) return "bottom";
  const next = rest[index];
  if (next === undefined) return "bottom";
  const previous = rest[index - 1];
  return previous === undefined ? "top" : (previous.pos + next.pos) / 2;
}

/** Move a card to a list at the top or bottom of it, or at a `pos` in it. */
export async function moveCardTo(
  id: string,
  idList: string,
  pos: number | "top" | "bottom",
  creds: Creds,
): Promise<void> {
  const response = await fetch(url(`/cards/${id}`, creds, { idList, pos: String(pos) }), { method: "PUT" });
  if (!response.ok) throw new Error(`Trello could not move the card: ${response.status}`);
}
