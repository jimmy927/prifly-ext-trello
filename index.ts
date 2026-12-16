/**
 * Your Trello board, in prifly.
 *
 * "From a Trello card…", beside New session, lays your board out in its
 * columns; the card you pick becomes a session that starts knowing the whole
 * ticket — description, comments, checklists and every attached picture,
 * saved to disk and pointed at. The card then stays on that session's banner:
 * click it to open it in Trello, or use its menu to move it to another column
 * when the work moves.
 *
 * There is nothing to configure by hand. The first time you open the chooser
 * it offers the login; you sign in on Trello's own page however you normally
 * do, approve prifly, and then pick which of your boards to show. See
 * `setup.ts` for that, `auth.ts` for what is kept where, and `world.ts` for
 * what this extension keeps.
 */

import { join } from "node:path";
import { cardsTool } from "./cards-tool";
import { attachFileTool } from "./attach-file-tool";
import { createCardTool } from "./create-card-tool";
import { updateCardTool } from "./update-card-tool";
import { cardFace, cardItem, shortDate } from "./card-face";
import { cardPrompt } from "./card-prompt";
import { busyStatus, contextOf, statusOf } from "./card-status";
import { askQueue } from "./ask-queue";
import {
  ACCEPT_PREFIX,
  createFinder,
  FIND_ID,
  type Finder,
  OPEN_PREFIX,
  REJECT_PREFIX,
  searchable,
} from "./find-session";
import { canJudge, createJudge, type Judge } from "./judge";
import { LINK_ACTION, withLink } from "./link-actions";
import { readTools } from "./read-tools";
import type {
  ActionPicked,
  Decoration,
  DecorationAction,
  DecorationTone,
  ExtensionApi,
  ExtensionSession,
  Launch,
  LaunchBoard,
  LaunchChoice,
  LaunchItem,
  LaunchItemFile,
  LaunchPlace,
} from "./prifly-api";
import { knownSessions, linkedSessions, sessionById } from "./session-lookup";
import { titleLinks } from "./title-match";
import { isSetupKey, runSetup, setupChoices, setupTail } from "./setup";
import {
  archiveSettings,
  hasArchiveFollowUps,
  SUMMARY_PREFIX,
  summaryPrompt,
  summaryTool,
} from "./summary";
import {
  archiveCard,
  type Creds,
  dataUrl,
  download,
  fullCard,
  isDoneColumn,
  listCards,
  moveCard,
  moveCardTo,
  type Picture,
  pictureOf,
  pictureOfFile,
  posBetween,
  safeName,
  type TrelloCard,
} from "./trello";
import {
  type Config,
  changeState,
  configFromSettings,
  creds,
  linkByTitle,
  linkCard,
  listNamed,
  load,
  ready,
  reload,
  supported,
  unlinkCard,
  type World,
} from "./world";

let world: World | null = null;
let judge: Judge | null = null;
let finder: Finder | null = null;

/** Whether this prifly draws a card's status; without it the board is as it always was. */
function hasStatus(api: ExtensionApi): boolean {
  return api.features?.includes("launch-status") === true;
}

export async function activate(api: ExtensionApi): Promise<() => void> {
  world = await load(api);
  // Settings, state or secrets missing: the chooser says to update prifly
  // (`setupChoices`), and nothing else runs — no timer, no Trello calls.
  if (!supported(api)) {
    return () => {
      world = null;
    };
  }
  api.tools?.register([
    summaryTool(() => (world === null ? null : creds(world))),
    cardsTool(() => world),
    createCardTool(() => world),
    attachFileTool(() => world),
    updateCardTool(() => world),
    ...readTools(() => world),
  ]);
  if (canJudge(api)) {
    const ask = askQueue(api);
    judge = await createJudge(api, { world: () => world, ask });
    finder = createFinder(api, { world: () => world, ask });
  }
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const arm = () => {
    if (timer !== null) clearInterval(timer);
    if (world === null) return;
    timer = setInterval(() => {
      if (!stopped) void tick();
    }, world.config.refreshSeconds * 1000);
  };
  api.onSettings?.((values) => {
    if (world === null) return;
    // cwd, done and inProgress apply at next use; a new refresh rate re-arms the timer.
    const before = world.config.refreshSeconds;
    world.config = configFromSettings(values);
    if (world.config.refreshSeconds !== before) arm();
    // The chips carry what the archive dialog picks first, and the done tone: drawn again.
    if (ready(world)) show();
  });
  const tick = async () => {
    try {
      // Nothing is asked of Trello until the reader has logged in and chosen a
      // board: an extension that is only enabled should sit quiet, not pester.
      if (ready(here())) {
        await reload(here());
        await matchTitles(here());
        show();
      }
    } catch (caught) {
      // Trello down, a revoked token, no network: said in the log and tried
      // again next minute, with what was last seen still on screen.
      api.log("refresh_failed", { message: message(caught) });
    }
  };
  await tick();
  arm();
  return () => {
    stopped = true;
    if (timer !== null) clearInterval(timer);
    judge?.stop();
    judge = null;
    finder?.stop();
    finder = null;
    world = null;
  };
}

/** The chips: one per card the session was started from or linked to. */
function show(): void {
  const at = here();
  const bySession: Record<string, Decoration[]> = {};
  const byShortLink = new Map(at.cards.map((card) => [card.shortLink, card]));
  const known = knownSessions(at.api);
  for (const [sessionId, shortLinks] of Object.entries(at.state.links)) {
    if (!known(sessionId)) continue;
    const chips = shortLinks.flatMap((shortLink) => {
      const card = byShortLink.get(shortLink);
      // A card that left the board — archived, or moved to another one — stops
      // being drawn; the link stays, in case it comes back.
      if (card === undefined) return [];
      return [chip(card, at, sessionId)];
    });
    if (chips.length > 0) bySession[sessionId] = chips;
  }
  at.api.show(bySession, []);
}

/**
 * A card on its session's banner. Its menu moves it, ignores it, asks the
 * session for a summary on it and unlinks it; on archive prifly offers the
 * moves as the card's choices — the reader's `archiveColumn` picked first —
 * and the summary as a box, ticked when `summaryOnArchive` is on.
 */
function chip(card: TrelloCard, at: World, sessionId: string): Decoration {
  const list = at.lists.find((entry) => entry.id === card.idList);
  const name = list?.name ?? "";
  const followUps = hasArchiveFollowUps(at.api);
  const settings = archiveSettings(at.api);
  const target = listNamed(at.lists, settings.archiveColumn);
  const moves: DecorationAction[] = at.lists
    .filter((entry) => entry.id !== card.idList)
    .map((entry) => ({
      id: `move:${entry.id}`,
      label: `Move to ${entry.name}`,
      ...(followUps ? { archive: { kind: "choice" as const, first: entry.id === target?.id } } : {}),
    }));
  // Only where prifly can hand the session a turn: without it, nothing would write it.
  const summary: DecorationAction[] =
    at.api.prompt === undefined
      ? []
      : [
          {
            id: `${SUMMARY_PREFIX}${sessionId}`,
            label: "Post a summary of this session on the card",
            confirm:
              "The session gets one more turn: it writes what was done, for the people on the board, and posts it on the card with pictures of the change.",
            ...(followUps
              ? { archive: { kind: "turn" as const, first: settings.summaryOnArchive } }
              : {}),
          },
        ];
  return {
    key: card.shortLink,
    icon: "trello",
    label: `${name === "" ? "" : `${name}: `}${short(card.name, 40)}`,
    tone: tone(card, name, at.config),
    details: [
      card.name,
      `${at.state.boardName} › ${name} · ${card.url}`,
      card.due === null ? "" : `Due ${card.due.slice(0, 10)}${card.dueComplete ? " (done)" : ""}`,
      card.members.length === 0
        ? ""
        : `Members: ${card.members.map((member) => member.fullName).join(", ")}`,
      `${card.badges.comments} comments · ${card.badges.attachments} attachments`,
    ].filter((line) => line !== ""),
    url: card.url,
    ...(followUps ? { place: name } : {}),
    // Every other list on the board: moving a card is a click, not a turn.
    // Then the same ignoring the board's card menu offers.
    actions: [
      ...moves,
      ...summary,
      at.state.ignored.includes(card.shortLink)
        ? { id: "unignore", label: "Show on the board again" }
        : { id: "ignore", label: "Never start a session from this" },
      unlinkAction(sessionId),
    ],
  };
}

/** Over its due date and not ticked off is the one thing worth a loud chip. */
function tone(card: TrelloCard, list: string, config: Config): DecorationTone {
  if (config.done.includes(list)) return "muted";
  if (card.due !== null && !card.dueComplete && Date.parse(card.due) < Date.now()) return "warning";
  return "info";
}

/**
 * What the chooser shows: the setup steps until there are none, and then the
 * board — every column it has, the cards the filter leaves, and the two things
 * that are about the board rather than about a card.
 *
 * The columns stay when a filter empties them: a board with its columns
 * missing is not the board the reader knows.
 */
export async function choices(
  _launchId: string,
  query: string,
): Promise<LaunchChoice[] | LaunchBoard> {
  const at = here();
  const setup = await setupChoices(at);
  if (setup !== null) return setup;
  if (at.cards.length === 0) await reload(at);
  await matchTitles(at);
  const words = query.trim().toLowerCase();
  const ignored = new Set(at.state.ignored);
  const withStatus = hasStatus(at.api);
  const now = Date.now();
  const items = at.cards
    // The board, or — when the reader asked for them — only the ignored.
    .filter((card) => ignored.has(card.shortLink) === at.showIgnored)
    .filter((card) => matches(card, words))
    .map((card) => {
      const sessions = sessionsOf(at, card.shortLink);
      // A card being looked for a session for says so instead of whose move it is.
      const search = finder !== null && searchable(at, card.shortLink) ? finder : null;
      const status = withStatus
        ? search?.status(card.shortLink) ??
          (judge?.asking(card.shortLink) === true
            ? busyStatus(at.api, "Asking the model whose move it is…")
            : null) ??
          statusOf(card, contextOf(at, card), judge?.stored(card.shortLink), now)
        : null;
      const face = imported(
        cardFace(card, tone(card, listName(at, card.idList), at.config)),
        sessions,
        status !== null,
      );
      return linkable(
        ignorable(status === null ? face : { ...face, status }, ignored.has(card.shortLink)),
        search?.actions(card.shortLink) ?? [],
      );
    });
  // The model is asked in the background, never waited for: its answer comes
  // back through `launchChanged`, which has the board ask again.
  judge?.consider();
  return {
    columns: at.lists.map((list) => ({ id: list.id, name: list.name })),
    items,
    actions: [ignoredRow(at), ...setupTail(at)],
    ...(at.api.features?.includes("launch-order") === true ? { ordered: true } : {}),
  };
}

/**
 * A session whose title says "Trello 12" is linked to card 12, the way a
 * hand-made link is. Only what is new is written, and a link the reader took
 * off by hand is not put back.
 */
async function matchTitles(at: World): Promise<void> {
  if (!hasStatus(at.api)) return;
  try {
    const pairs = titleLinks(at.api.sessions(), at.cards, at.state);
    if (pairs.length === 0) return;
    let added = 0;
    await changeState(at, (state) => {
      added = 0;
      for (const [sessionId, shortLink] of pairs) if (linkByTitle(state, sessionId, shortLink)) added += 1;
    });
    if (added > 0) {
      at.api.log("linked_by_title", { count: added });
      // The chip is drawn now, not at the next refresh.
      if (ready(at)) show();
    }
  } catch (caught) {
    at.api.log("title_match_failed", { message: message(caught) });
  }
}

/** The row at the end of the board that switches to the ignored cards, and back. */
const SHOW_IGNORED = "view:ignored";

function ignoredRow(at: World): LaunchChoice {
  const onBoard = new Set(at.cards.map((card) => card.shortLink));
  const count = at.state.ignored.filter((shortLink) => onBoard.has(shortLink)).length;
  return at.showIgnored
    ? { key: SHOW_IGNORED, title: "Back to the board", group: "prifly", tone: "muted" }
    : {
        key: SHOW_IGNORED,
        title: `Show ignored cards (${count})`,
        group: "prifly",
        detail: "Cards you said never to start a session from.",
        tone: "muted",
      };
}

/**
 * A card's menu gains the way to say it is not software work — "Never start a
 * session from this" — or, on an ignored one, the way to take that back.
 */
function ignorable(face: LaunchChoice, ignored: boolean): LaunchChoice {
  const action = ignored
    ? { id: "unignore", label: "Show on the board again" }
    : { id: "ignore", label: "Never start a session from this" };
  return { ...face, actions: [action, ...(face.actions ?? [])] };
}

/**
 * A card can be linked to a session: "Link to session…", just before the
 * destructive "Archive card", opens prifly's session picker. Above it, on a
 * card no session is on, "Find its session"; once the card asks about one it
 * found, opening that one and the two answers come first in the menu.
 */
function linkable(face: LaunchChoice, search: readonly DecorationAction[]): LaunchChoice {
  const own = face.actions ?? [];
  const asks = search.some((row) => row.id.startsWith(ACCEPT_PREFIX));
  return {
    ...face,
    actions: asks
      ? [...search, ...withLink(own, LINK_ACTION)]
      : withLink(own, ...search, LINK_ACTION),
  };
}

/**
 * A card that has already become a session, marked as one.
 *
 * Nearly always a card is started once: the second pick is a slip, and the
 * two sessions then share a chip and a ticket without knowing it. So the board
 * tints the card, and picking it asks first — typing anything into that row
 * starts another session anyway, for the times that is what is wanted.
 */
function imported(
  face: LaunchChoice,
  sessions: ExtensionSession[],
  hasStatus = false,
): LaunchChoice {
  if (sessions.length === 0) return face;
  const names = sessions.map((session) => `“${short(session.title, 50)}”`).join(", ");
  return {
    ...face,
    started: true,
    // A status says it better than a line naming the session does.
    ...(hasStatus ? {} : { detail: `Already a session: ${names}` }),
    input: {
      title: `Already a session: ${names}. Type “again” to start another one anyway.`,
      placeholder: "again",
    },
  };
}

/** The sessions on this machine that were started from this card. */
function sessionsOf(at: World, shortLink: string): ExtensionSession[] {
  return linkedSessions(at.api, at.state.links, shortLink);
}

function listName(at: World, id: string): string {
  return at.lists.find((list) => list.id === id)?.name ?? "";
}

/** One card, read: its text, its checklists, its files and its conversation. */
export async function open(_launchId: string, key: string): Promise<LaunchItem> {
  const at = here();
  const auth = creds(at);
  if (auth === null) throw new Error("Not logged in to Trello.");
  const full = await fullCard(key, auth);
  const files: LaunchItemFile[] = [];
  for (const attachment of full.attachments) {
    // A picture is carried across so it can be looked at here; anything else
    // — a link to a GitHub issue, a file on a drive — stays where it is.
    const shot = await pictureOf(attachment, auth, PICTURE_LIMIT).catch(() => null);
    files.push({
      id: attachment.id,
      name: attachment.name,
      url: attachment.isUpload ? "" : attachment.url,
      data: shot === null ? "" : dataUrl(shot),
      at: attachment.at === "" ? "" : shortDate(attachment.at),
    });
  }
  return cardItem(
    full,
    at.lists.find((list) => list.id === full.card.idList),
    files,
  );
}

/**
 * Dragged into another column or to another place in its own (`place`), or
 * sent to a column from a card's menu, which says no place.
 */
export async function move(
  launchId: string,
  key: string,
  column: string,
  place?: LaunchPlace,
): Promise<void> {
  const at = here();
  const auth = creds(at);
  if (auth === null) throw new Error("Not logged in to Trello.");
  try {
    if (place === undefined) await moveToColumn(at, auth, key, column);
    else await moveCardTo(key, column, posBetween(await listCards(column, auth), key, place), auth);
    at.api.log("moved", { card: key, list: column, placed: place !== undefined });
    await reload(at);
    show();
  } finally {
    // The board holds a dropped card where it was dropped until it is asked
    // again: after a refused move that puts the card back.
    at.api.launchChanged?.(launchId);
  }
}

/** A move from the board, a chip or a started session: to the top of a done column. */
function moveToColumn(at: World, auth: Creds, key: string, idList: string): Promise<void> {
  return isDoneColumn(listName(at, idList))
    ? moveCardTo(key, idList, "top", auth)
    : moveCard(key, idList, auth);
}

/** Big enough for a screenshot, small enough for a frame on the socket. */
const PICTURE_LIMIT = 4_000_000;

/** What one opening message will carry: how many pictures, and how much of them. */
const MOST_PICTURES = 20;
const PICTURES_LIMIT = 16_000_000;

/** Title, description, labels and members: what a person would search by. */
function matches(card: TrelloCard, words: string): boolean {
  if (words === "") return true;
  const haystack = [
    card.name,
    card.desc,
    card.shortLink,
    ...card.labels.map((label) => label.name),
    ...card.members.map((member) => member.fullName),
  ]
    .join(" ")
    .toLowerCase();
  return words.split(/\s+/).every((word) => haystack.includes(word));
}

/**
 * The whole card, as a session's first prompt, with its pictures on disk —
 * or, for one of the setup rows, a step taken and no session at all.
 */
export async function launch(
  _launchId: string,
  key: string,
  input: string,
  how?: { again: boolean },
): Promise<Launch> {
  const at = here();
  if (key === SHOW_IGNORED) {
    at.showIgnored = !at.showIgnored;
    return { prompt: "", message: at.showIgnored ? "Showing the ignored cards." : "" };
  }
  if (isSetupKey(key)) {
    const done = await runSetup(at, key, input);
    if (done !== null) {
      if (ready(at)) {
        await reload(at);
        show();
      } else at.api.show({}, []);
      return done;
    }
  }
  // Nothing typed means the card was picked without being asked — the Start
  // button of a card opened for reading. A card that is already a session is
  // started again only when the reader answered the row that asks, or chose
  // "New session from this card…" on one of its sessions — the card then
  // stays linked to both (`launched`).
  const already = sessionsOf(at, key);
  if (already.length > 0 && input === "" && how?.again !== true) {
    const name = at.cards.find((card) => card.shortLink === key)?.name ?? "This card";
    return {
      prompt: "",
      message: `“${short(name, 60)}” is already a session: “${already[0]?.title ?? ""}”. Pick it on the board to start another one anyway.`,
    };
  }
  return await cardLaunch(at, key);
}

/** The picture formats a session can be handed directly. */
const INLINE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * A card, as a session starts from it: the whole ticket as its first prompt,
 * every attachment saved beside it, and the pictures handed over with the
 * message rather than left as paths.
 *
 * Both, deliberately. The pictures are in the opening turn because a
 * screenshot is usually half of what a ticket says and a session that has to
 * go and open one often does not; the files are on disk because that is how
 * it looks at one again later, and how it reaches the ones too big to carry.
 */
async function cardLaunch(at: World, key: string): Promise<Launch> {
  const auth = creds(at);
  if (auth === null) throw new Error("Not logged in to Trello.");
  const full = await fullCard(key, auth);
  const folder = join(at.api.folder, "cards", safeName(full.card.shortLink));
  const files: string[] = [];
  const external: { name: string; url: string }[] = [];
  const pictures: Picture[] = [];
  let carried = 0;
  for (const [index, attachment] of full.attachments.entries()) {
    const filename = `${index + 1}-${safeName(attachment.name)}`;
    const saved = await download(attachment, folder, auth, filename).catch(() => null);
    if (saved === null) {
      external.push({ name: attachment.name, url: attachment.url });
      continue;
    }
    files.push(saved);
    const mediaType = typeOf(saved);
    // Twenty is the most a turn takes, and a message of tens of megabytes
    // helps nobody: past either, the file on disk is what is left.
    if (mediaType === null || pictures.length >= MOST_PICTURES) continue;
    const picture = await pictureOfFile(saved, mediaType).catch(() => null);
    if (picture === null) continue;
    carried += picture.base64.length;
    if (carried > PICTURES_LIMIT) continue;
    pictures.push(picture);
  }
  at.api.log("launch", {
    card: full.card.shortLink,
    files: files.length,
    carried: pictures.length,
  });
  return {
    prompt: cardPrompt({
      full,
      list: at.lists.find((list) => list.id === full.card.idList),
      boardName: at.state.boardName,
      folder,
      files,
      external,
      carried: pictures.length,
    }),
    cwd: at.config.cwd,
    name: sessionName(full.card),
    images: pictures.map((picture) => ({
      mediaType: picture.mediaType as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
      data: picture.base64,
    })),
  };
}

/** What a saved file is, by its name; null for anything a turn cannot take. */
function typeOf(path: string): string | null {
  const ext = path.toLowerCase().split(".").at(-1) ?? "";
  const guess = ext === "jpg" ? "jpeg" : ext;
  const mediaType = `image/${guess}`;
  return INLINE.has(mediaType) ? mediaType : null;
}

/**
 * The session that card became: remembered, so the chip finds its row again,
 * and the card moved to the in-progress column, since starting a session on it
 * is starting the work.
 */
export async function launched(_launchId: string, key: string, sessionId: string): Promise<void> {
  const at = here();
  await changeState(at, (state) => linkCard(state, sessionId, key));
  finder?.clear(key);
  await startWork(at, key);
  show();
}

/**
 * The card into the in-progress column, unless it is there already. A board
 * without that column, or Trello refusing, leaves the card where it was: the
 * session has started either way, and the chip can still move it.
 */
async function startWork(at: World, key: string): Promise<void> {
  const auth = creds(at);
  const target = listNamed(at.lists, at.config.inProgress);
  const card = at.cards.find((entry) => entry.shortLink === key);
  if (auth === null || target === undefined || card?.idList === target.id) return;
  try {
    await moveToColumn(at, auth, key, target.id);
    at.api.log("moved", { card: key, list: target.id, why: "launched" });
    await reload(at);
  } catch (caught) {
    at.api.log("move_failed", { card: key, list: target.id, message: message(caught) });
  }
}

/**
 * What a card's menu offers, wherever that menu is: the chip on a session, or
 * the card on the board. The board is read again afterwards, so an archived
 * card is simply not there any more.
 */
export async function action(
  key: string,
  actionId: string,
  picked?: ActionPicked,
): Promise<string> {
  const at = here();
  const auth = creds(at);
  if (auth === null) throw new Error("Not logged in to Trello.");
  const name = at.cards.find((card) => card.shortLink === key)?.name ?? "The card";
  const done = await carryOut(at, auth, key, actionId, name, picked);
  await reload(at);
  show();
  return done;
}

async function carryOut(
  at: World,
  auth: Creds,
  key: string,
  actionId: string,
  name: string,
  picked?: ActionPicked,
): Promise<string> {
  if (actionId === "ignore" || actionId === "unignore") {
    await changeState(at, (state) => {
      const rest = state.ignored.filter((shortLink) => shortLink !== key);
      state.ignored = actionId === "ignore" ? [...rest, key] : rest;
    });
    at.api.log(actionId === "ignore" ? "ignored" : "unignored", { card: key });
    return actionId === "ignore"
      ? `“${name}” is off the board. “Show ignored cards” at the end brings it back.`
      : `“${name}” is back on the board.`;
  }
  if (actionId === LINK_ACTION.id) {
    // A prifly without the session picker calls this with nothing picked.
    if (picked === undefined) throw new Error("This prifly cannot pick a session yet: update it.");
    return await link(at, key, picked.sessionId);
  }
  if (actionId === FIND_ID) {
    const card = at.cards.find((entry) => entry.shortLink === key);
    if (card === undefined) throw new Error("That card is no longer on the board.");
    if (finder === null) throw new Error("This prifly cannot ask a model yet: update it.");
    return finder.start(card);
  }
  if (actionId.startsWith(OPEN_PREFIX))
    return openFound(at, key, actionId.slice(OPEN_PREFIX.length));
  if (actionId.startsWith(ACCEPT_PREFIX))
    return await link(at, key, actionId.slice(ACCEPT_PREFIX.length));
  if (actionId.startsWith(REJECT_PREFIX))
    return await reject(at, key, actionId.slice(REJECT_PREFIX.length), name);
  if (actionId.startsWith(UNLINK_PREFIX))
    return await unlink(at, key, actionId.slice(UNLINK_PREFIX.length), name);
  if (actionId.startsWith(SUMMARY_PREFIX))
    return await askSummary(at, key, actionId.slice(SUMMARY_PREFIX.length));
  if (actionId === "archive") {
    await archiveCard(key, auth);
    at.api.log("archived", { card: key });
    return `Archived “${name}”.`;
  }
  if (actionId.startsWith("move:")) {
    const idList = actionId.slice("move:".length);
    await moveToColumn(at, auth, key, idList);
    at.api.log("moved", { card: key, list: idList });
    const list = at.lists.find((entry) => entry.id === idList)?.name ?? "another list";
    return `Moved “${name}” to ${list}.`;
  }
  throw new Error(`Nothing to do for ${actionId}`);
}

/** The chip's menu id prefix for taking it off its session; the full session id follows. */
const UNLINK_PREFIX = "unlink:";

/** Only removes the link: the card itself is left alone in Trello. */
function unlinkAction(sessionId: string): DecorationAction {
  return { id: `${UNLINK_PREFIX}${sessionId}`, label: "Unlink from this session" };
}

/** A session that was not started from the card, given its chip anyway — beside the ones it has. */
async function link(at: World, key: string, sessionId: string): Promise<string> {
  await changeState(at, (state) => linkCard(state, sessionId, key));
  finder?.clear(key);
  show();
  at.api.log("linked", { card: key, session: sessionId.slice(0, 8) });
  const title = sessionById(at.api, sessionId)?.title;
  return `Linked to ${title ?? sessionId.slice(0, 8)}`;
}

/**
 * The suggested session shown, so the reader can tell whether it is the
 * card's. Nothing is linked and the card keeps asking. prifly leaves the
 * board open on top of the session, so the answer says how to see it.
 */
function openFound(at: World, key: string, sessionId: string): string {
  if (at.api.openSession === undefined) throw new Error("This prifly cannot open a session from here yet: update it.");
  const title = sessionById(at.api, sessionId)?.title;
  if (title === undefined) throw new Error("That session is no longer in prifly.");
  at.api.openSession(sessionId);
  at.api.log("find_session_opened", { card: key, session: sessionId.slice(0, 8) });
  return `“${title}” is open behind the board: press Escape to see it.`;
}

/** A suggested session that is not the card's: remembered, so neither a search nor its title links it. */
async function reject(at: World, key: string, sessionId: string, name: string): Promise<string> {
  await changeState(at, (state) => unlinkCard(state, sessionId, key));
  finder?.clear(key);
  at.api.log("find_session_rejected", { card: key, session: sessionId.slice(0, 8) });
  const title = sessionById(at.api, sessionId)?.title ?? sessionId.slice(0, 8);
  return `“${title}” will not be suggested for “${name}” again.`;
}

/**
 * The session asked to put a summary of its work on the card: one more turn,
 * which writes it and posts it with `trello_post_summary`. On archive prifly
 * waits for that turn before archiving.
 */
async function askSummary(at: World, key: string, sessionId: string): Promise<string> {
  if (at.api.prompt === undefined) throw new Error("This prifly cannot give a session a turn yet: update it.");
  const card = at.cards.find((entry) => entry.shortLink === key);
  if (card === undefined) throw new Error("That card is no longer on the board.");
  const { delivered } = await at.api.prompt(sessionId, summaryPrompt(card));
  at.api.log("summary_asked", { card: key, session: sessionId.slice(0, 8), delivered });
  if (!delivered) throw new Error("The session could not be reached to write the summary.");
  const title = sessionById(at.api, sessionId)?.title;
  return `${title ?? sessionId.slice(0, 8)} is writing a summary for “${short(card.name, 50)}”.`;
}

/** A link made by mistake, undone from the chip: the card itself is left alone in Trello. */
async function unlink(at: World, key: string, sessionId: string, name: string): Promise<string> {
  await changeState(at, (state) => unlinkCard(state, sessionId, key));
  show();
  at.api.log("unlinked", { card: key, session: sessionId.slice(0, 8) });
  const title = sessionById(at.api, sessionId)?.title;
  return `Unlinked “${name}” from ${title ?? sessionId.slice(0, 8)}.`;
}

function here(): World {
  if (world === null) throw new Error("The Trello extension is not running");
  return world;
}

/**
 * What the session and its branch are called: the card's title, cut to what a
 * sidebar row can show.
 *
 * The title and nothing else. A card's id in front of it — `iAUMPITJ På
 * Response-searchlistan…` — is eight characters of noise on every row and at
 * the head of every branch name, and it buys nothing: the card rides on the
 * session's banner with a link, and its URL is the second line of the prompt.
 *
 * Not a slug, either. prifly makes the folder and the branch from this
 * (`worktreeSlug` in its wire), and it knows how to fold "På" into `pa` —
 * which a hand-rolled one here did not, cutting Swedish words in half.
 */
function sessionName(card: TrelloCard): string {
  return short(card.name, 60);
}

function short(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function message(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}
