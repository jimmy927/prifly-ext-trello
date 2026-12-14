/**
 * What this extension knows while it runs, and what it keeps between runs.
 *
 * The plain configuration (where a card's session works, …) is prifly's
 * extension settings. What the extension remembers — which board they chose,
 * which session is on which card — is prifly's database (`api.state`), and the
 * login token is `api.secrets` (`auth.ts`), so all of it moves with prifly's
 * data. Nothing is kept in a file here, nothing is shared, and nothing is
 * anybody's but the reader's.
 */

import type { Session } from "./auth";
import { moveFromVault, PRIFLY_APP_KEY, readSession } from "./auth";
import type { ExtensionApi, SettingValues } from "./prifly-api";
import type { TrelloCard, TrelloList } from "./trello";
import { board as boardOf, type Creds, cards as cardsOf, lists as listsOf } from "./trello";

export type Config = {
  /** Where a card's session works; "" leaves the folder to the reader. */
  cwd: string;
  /** The lists that mean the work is over, drawn in the quiet colour. */
  done: string[];
  /**
   * The list a card moves to when a session is started from it, matched by
   * name without regard to case; "" leaves the card where it is.
   */
  inProgress: string;
  refreshSeconds: number;
  /** Words that make a list active for `trello_cards`: any list whose name contains one. */
  active: string[];
};

export type State = {
  /** The board the reader chose, by id; "" until they have. */
  board: string;
  boardName: string;
  /** The cards (by short link) each session was started from or linked to, oldest first. */
  links: Record<string, string[]>;
  /**
   * Links the reader took off by hand, and sessions they said are not a
   * card's, by session: matching titles by card number never puts them back,
   * and "Find its session" never suggests them. Linking the pair again clears it.
   */
  unlinked: Record<string, string[]>;
  /**
   * Cards the reader said never to start a session from, by short link: not
   * software work at all. Left off the board, and listed on their own.
   */
  ignored: string[];
  /** The Trello username of the login; `api.secrets` holds only the token. */
  member: string;
  /**
   * The old vault entry has been looked at (moved, or the reader logged in or
   * out since): it is never copied again, so Log out stays logged out.
   */
  migrated: boolean;
  /** The note about a vault entry of the reader's own has been shown. */
  vaultNoted: boolean;
};

export type World = {
  api: ExtensionApi;
  config: Config;
  session: Session | null;
  state: State;
  lists: TrelloList[];
  cards: TrelloCard[];
  /** The board shows the ignored cards instead of the rest, until switched back. */
  showIgnored: boolean;
  /** Set for this run when the reader's own vault entry `trello` is left and not yet mentioned. */
  vaultNote: boolean;
};

/** The two halves of a Trello call, when both are in hand. */
export function creds(world: World): Creds | null {
  if (world.session === null) return null;
  return { key: PRIFLY_APP_KEY, token: world.session.token };
}

/** Logged in, with a board chosen: everything else is setup (`setup.ts`). */
export function ready(world: World): boolean {
  return creds(world) !== null && world.state.board !== "";
}

/**
 * Whether this prifly can run the extension: it keeps the settings
 * (`api.settings`), the state (`api.state`) and keeps the login token in
 * `api.secrets` (the "secrets" feature). The vault is optional, for moving an
 * old login only. Otherwise nothing runs but the row that says to update prifly (`setup.ts`).
 */
export function supported(api: ExtensionApi): boolean {
  const features = api.features ?? [];
  return (
    features.includes("settings") &&
    api.settings !== undefined &&
    features.includes("state") &&
    api.state !== undefined &&
    features.includes("secrets") &&
    api.secrets !== undefined
  );
}

/**
 * The world at start. On a prifly that is not `supported` it is empty and
 * nothing is read.
 */
export async function load(api: ExtensionApi): Promise<World> {
  const stored = supported(api) ? await api.state?.get<unknown>(STATE_DOC) : undefined;
  const state = parseState(stored);
  const world: World = {
    api,
    config: configFromSettings(api.settings ?? {}),
    session: supported(api) ? await readSession(api, state.member) : null,
    state,
    lists: [],
    cards: [],
    showIgnored: false,
    vaultNote: false,
  };
  if (supported(api)) await migrate(world);
  return world;
}

/**
 * A login an earlier version filed in the vault moves into `api.secrets` once,
 * and the entry is forgotten. An entry the reader made themselves survives
 * `forget`: it is mentioned once, and never copied again after a Log out.
 */
async function migrate(world: World): Promise<void> {
  if (world.state.migrated || world.session !== null) return;
  const { moved, left } = await moveFromVault(world.api);
  // A vault with no entry leaves nothing to remember: logging in or out marks it done.
  if (!moved) return;
  world.session = await readSession(world.api, world.state.member);
  world.api.log("login_moved_from_vault", { left });
  const note = left && !world.state.vaultNoted;
  await changeState(world, (state) => {
    state.migrated = true;
    if (note) state.vaultNoted = true;
  });
  world.vaultNote = note;
}

/** What the board has now. Leaves what was last seen alone when it cannot ask. */
export async function reload(world: World): Promise<void> {
  const auth = creds(world);
  if (auth === null || world.state.board === "") return;
  const [lists, cards] = await Promise.all([
    listsOf(world.state.board, auth),
    cardsOf(world.state.board, auth),
  ]);
  world.lists = lists;
  world.cards = cards;
  if (world.state.boardName === "") {
    const name = (await boardOf(world.state.board, auth)).name;
    await changeState(world, (state) => {
      state.boardName = name;
    });
  }
}

/** The list called `name` on the board, whatever its case; none for "". */
export function listNamed(lists: readonly TrelloList[], name: string): TrelloList | undefined {
  const wanted = name.trim().toLowerCase();
  if (wanted === "") return undefined;
  return lists.find((list) => list.name.trim().toLowerCase() === wanted);
}

/** The column names of a comma-separated setting, trimmed, none empty. */
export function columnList(text: string): string[] {
  return text
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** The default of the `activeColumns` setting, as the manifest has it. */
export const ACTIVE_COLUMNS = "progress, denna vecka, this week";

/**
 * The config from the manifest's settings. `cwd` is taken as typed, never
 * normalised: on Windows it is `C:\Users\…`.
 */
export function configFromSettings(values: SettingValues): Config {
  const text = (id: string, fallback: string): string => {
    const value = values[id];
    return typeof value === "string" ? value : fallback;
  };
  const seconds = values["refreshSeconds"];
  return {
    cwd: text("cwd", "").trim(),
    done: columnList(text("done", "Done")),
    inProgress: text("inProgress", "In Progress"),
    refreshSeconds: Math.max(15, typeof seconds === "number" ? seconds : 60),
    active: columnList(text("activeColumns", ACTIVE_COLUMNS)),
  };
}

/** The document the board choice, card links and the rest live in. */
const STATE_DOC = "state";

/** The state a stored document holds; what is missing is empty. */
export function parseState(value: unknown): State {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Partial<State>;
  return {
    board: typeof raw.board === "string" ? raw.board : "",
    boardName: typeof raw.boardName === "string" ? raw.boardName : "",
    links: cardLists(raw.links),
    unlinked: cardLists(raw.unlinked),
    ignored: Array.isArray(raw.ignored)
      ? raw.ignored.filter((id): id is string => typeof id === "string")
      : [],
    member: typeof raw.member === "string" ? raw.member : "",
    migrated: raw.migrated === true,
    vaultNoted: raw.vaultNoted === true,
  };
}

/**
 * Change the state, on the stored document inside `update`, so two writes at
 * once cannot lose each other's change; `world.state` then takes the result.
 */
export async function changeState(world: World, mutate: (state: State) => void): Promise<void> {
  const store = world.api.state;
  if (store === undefined) throw new Error("This prifly keeps no extension state.");
  const kept = await store.update<unknown>(STATE_DOC, (current) => {
    const next = parseState(current);
    mutate(next);
    return next;
  });
  Object.assign(world.state, parseState(kept));
}

/** Each session's card short links, once each; a session with none is left out. */
export function cardLists(raw: unknown): Record<string, string[]> {
  const kept: Record<string, string[]> = {};
  if (typeof raw !== "object" || raw === null) return kept;
  for (const [session, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const ids = value.filter((id): id is string => typeof id === "string" && id !== "");
    if (ids.length > 0) kept[session] = [...new Set(ids)];
  }
  return kept;
}

/** The card added to the session's, once; the ones it already carries stay. */
export function linkCard(state: State, sessionId: string, shortLink: string): void {
  forgetUnlinked(state, sessionId, shortLink);
  const cards = state.links[sessionId] ?? [];
  if (!cards.includes(shortLink)) state.links[sessionId] = [...cards, shortLink];
}

/** A link the session's title names, unless the reader unlinked that pair by hand. */
export function linkByTitle(state: State, sessionId: string, shortLink: string): boolean {
  if (state.unlinked[sessionId]?.includes(shortLink) === true) return false;
  const cards = state.links[sessionId] ?? [];
  if (cards.includes(shortLink)) return false;
  state.links[sessionId] = [...cards, shortLink];
  return true;
}

function forgetUnlinked(state: State, sessionId: string, shortLink: string): void {
  const rest = (state.unlinked[sessionId] ?? []).filter((card) => card !== shortLink);
  if (rest.length === 0) delete state.unlinked[sessionId];
  else state.unlinked[sessionId] = rest;
}

/** The card taken off the session, and remembered as taken off; a session left with none is forgotten. */
export function unlinkCard(state: State, sessionId: string, shortLink: string): void {
  const taken = state.unlinked[sessionId] ?? [];
  if (!taken.includes(shortLink)) state.unlinked[sessionId] = [...taken, shortLink];
  const cards = (state.links[sessionId] ?? []).filter((card) => card !== shortLink);
  if (cards.length === 0) delete state.links[sessionId];
  else state.links[sessionId] = cards;
}
