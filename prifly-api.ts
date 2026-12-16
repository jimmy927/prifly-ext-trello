/**
 * A copy of prifly's extension contract (apps/desktop-host/src/extensions/api.ts
 * in jimmy927/prifly), kept here so this extension type-checks on its own.
 *
 * What an extension is given, and what it gives back — the whole contract.
 *
 * An extension is a folder with a `prifly-extension.json` manifest and a
 * TypeScript or JavaScript module the host imports:
 *
 *     { "id": "vastai", "name": "Vast.ai boxes", "main": "index.ts",
 *       "description": "…", "version": "0.1.0" }
 *
 * Python tools come from a `pyproject.toml` and `uv.lock` beside it: prifly
 * builds the extension's `.venv` before starting it (`python.ts`).
 *
 * The module exports `activate(api)`, which may return a function the host
 * calls to stop it. It runs inside the host, with the host's rights: enable
 * only extensions you would run yourself.
 */

export type DecorationTone = "good" | "warning" | "critical" | "info" | "muted";

/** One of the icons the window has: see `DECORATION_ICONS` in `@prifly/wire`. */
export type DecorationIcon =
  | "server"
  | "cpu"
  | "gpu"
  | "hard-drive"
  | "cloud"
  | "box"
  | "zap"
  | "activity"
  | "dollar"
  | "clock"
  | "alert"
  | "check"
  | "link"
  | "trello"
  | "dot";

/** One item in a chip's own menu: "Move to Doing" on a Trello card. */
/** One item in a chip's menu: "Move to Doing" on a Trello card, "Destroy box…" on a Vast.ai one. */
export type DecorationAction = {
  id: string;
  /** The menu's words: "Destroy box…". */
  label: string;
  /** Asked before it runs: what it will do and what is lost. */
  confirm?: string | undefined;
  /** Drawn in the danger colour. */
  destructive?: boolean | undefined;
  /** Shown greyed out and not choosable: it does not apply now. */
  disabled?: boolean | undefined;
  /**
   * What the reader picks before it runs. `"session"` opens prifly's session
   * picker — every session, ended and archived ones too, searchable — and the
   * action handler is called with the chosen one as its third argument.
   * Cancelling the picker calls nothing.
   */
  pick?: "session" | undefined;
  /**
   * Offered in the archive dialog for this item, once its session is done.
   * `choice` is one of the item's radio options (a column to move a card to);
   * `turn` is a box under them whose action gives the session one more turn
   * (`prompt`), and the session is archived once that turn has ended. `first`
   * picks the choice, or ticks the box, before the reader does anything.
   * Where `api.features` includes "archive-follow-ups": an older prifly
   * refuses the field.
   */
  archive?: { kind: "choice" | "turn"; first?: boolean } | undefined;
};

/** What the reader picked for an action with `pick` set; see `DecorationAction.pick`. */
export type ActionPicked = { sessionId: string };

export type Decoration = {
  /** Stable within the extension, so the window keeps an item's place. */
  key: string;
  icon: DecorationIcon;
  /** A few words: "lc-box1 $0.42/h". */
  label: string;
  tone: DecorationTone;
  /** Shown on hover, one line each. */
  details: string[];
  /**
   * What a click on the item opens: a program in a terminal window of
   * prifly's own — `ssh` to a Vast.ai box. Run without a shell, as the reader.
   */
  terminal?: { title: string; command: string[] } | undefined;
  /** Where clicking the chip leads, in the reader's browser; left out, nowhere. */
  url?: string;
  /**
   * The item's menu, from its ▾ and from a right-click. Choosing one calls
   * the module's `action` export, or the handler given to `api.onAction`,
   * with the item's key and the action's id — after asking the reader
   * `confirm`, when it is not "".
   */
  actions?: DecorationAction[] | undefined;
  /**
   * Where the item stands now — the column a card is in — named in the
   * archive dialog ("Leave in In Progress"). Where `api.features` includes
   * "archive-follow-ups".
   */
  place?: string | undefined;
};

/** A column of a board, in the order the board has them. */
export type LaunchColumn = { id: string; name: string };

/** The colours a label may wear; see `LABEL_COLOURS` in `@prifly/wire`. */
export type LabelColour =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "grey";

/** What an item says about itself at a glance. */
export type LaunchBadges = {
  comments?: number;
  attachments?: number;
  checklistDone?: number;
  checklistTotal?: number;
  /** A date written as the extension would have it read — "24 Sep" — or "". */
  due?: string;
  dueDone?: boolean;
  dueLate?: boolean;
};

/** One thing a launcher can start a session from: a card, an issue, a ticket. */
export type LaunchChoice = {
  /** The extension's own name for it; handed back when the reader picks it. */
  key: string;
  title: string;
  /** What it is filed under, drawn as a column: a board's list. */
  group?: string;
  /** A line under the title: who is on it, when it is due. */
  detail?: string;
  tone?: DecorationTone;
  /** Picking it asks this first; what is typed reaches `launch` as `input`. */
  input?: { title: string; placeholder?: string };
  /** Where it lives, for the reader's own browser. */
  url?: string;
  /** Label colours, drawn as stripes across the top of the card. */
  stripes?: LabelColour[];
  /** What its right-click menu offers; answered by this module's `action`. */
  actions?: DecorationAction[];
  /** Who is on it; the window draws initials. */
  people?: string[];
  badges?: LaunchBadges;
  /** A session was already started from it; the board tints the card. */
  started?: boolean;
  /**
   * Where it stands now: the board tints the card in `tone`'s colour, in place
   * of `started`'s blue, and says `text` on a line of its own under the title.
   * Where `api.features` includes "launch-status": an older prifly refuses the
   * whole item.
   */
  status?: LaunchStatus;
};

/**
 * Where a board's item stands, in a few words and a colour. By convention
 * critical is the reader's move, warning somebody else's, info being worked
 * on, and good finished.
 */
export type LaunchStatus = {
  tone: DecorationTone;
  text: string;
  /**
   * The extension is working something out about the item: a spinner turns
   * beside the text. Where `api.features` includes "launch-status-busy": an
   * older prifly refuses the whole item.
   */
  busy?: boolean;
};

/**
 * What a launcher offers, as a board: the columns, and the items in them.
 * An extension that answers with a plain array has no columns, and the window
 * draws a list — which is what a launcher still being set up should give.
 */
export type LaunchBoard = {
  columns: LaunchColumn[];
  items: LaunchChoice[];
  /** Things to do to the launcher itself: "Switch board…", "Log out". */
  actions?: LaunchChoice[];
  /**
   * The order of the cards in a column is the reader's to set: a card can be
   * dropped between two others, and `move` is told where. Where `api.features`
   * includes "launch-order": an older prifly may refuse the field.
   */
  ordered?: boolean;
};

/**
 * Where in its column a card was dropped: the keys of the cards directly below
 * (`before`) and above (`after`) it, among those the board shows — a filter
 * may hide others. Null where there is none; both null in an empty column.
 */
export type LaunchPlace = { before: string | null; after: string | null };

/** A file on an item: a picture to look at, or something to fetch elsewhere. */
export type LaunchItemFile = {
  /** This extension's own name for it, so two files called image.png are two. */
  id?: string;
  name: string;
  url?: string;
  /** The picture itself, as a `data:` URI, when it could be fetched. */
  data?: string;
  at?: string;
};

/** One thing somebody said on an item, oldest first. Markdown. */
export type LaunchItemNote = { by: string; at?: string; text: string };

/**
 * One item, read whole.
 *
 * The prose is Markdown; what is not prose — where it sits, who is on it,
 * what is attached, what has been said — is kept apart, so the window can lay
 * a ticket out as a ticket rather than as a page of text.
 */
export type LaunchItem = {
  title: string;
  url?: string;
  /** The column it sits in now, by id, and what that column is called. */
  column?: string;
  columnName?: string;
  labels?: { colour: LabelColour; name: string }[];
  people?: string[];
  due?: string;
  dueLate?: boolean;
  /** The description. */
  markdown: string;
  /** Checklists, as `- [x]` task lists under their own headings. */
  checklists?: string;
  files?: LaunchItemFile[];
  notes?: LaunchItemNote[];
};

/**
 * What a chosen thing becomes: the New session form, filled in — or, with an
 * empty prompt, nothing at all. An empty one leaves the chooser open, says
 * `message` and lists again, which is how a row can log the reader in or
 * choose which board to show instead of starting a session.
 */
export type Launch = {
  /** The session's first prompt — everything it needs to start. */
  prompt: string;
  /** Where to work; left out, the reader chooses as usual. */
  cwd?: string;
  /** A suggested name for the session and its worktree. */
  name?: string;
  /** A line for the chooser, whether or not a session follows. */
  message?: string;
  /**
   * Pictures for the session's opening message — the screenshots on the card,
   * carried into the first turn rather than left as paths to open. png, jpeg,
   * gif or webp, base64, at most twenty.
   */
  images?: { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string }[];
};

/** A session the host knows, for an extension to match its things against. */
export type ExtensionSession = {
  id: string;
  title: string;
  cwd: string;
  state: string;
  /**
   * The session's own status lists: what is done, what is next, what is
   * blocked, and what is blocked on the reader. Absent when it has no brief.
   * Where `api.features` includes "session-facts".
   */
  brief?: { done: string[]; next: string[]; blocked: string[]; blockedOnYou: string[] };
  /** True while it asks the reader something. "session-facts". */
  asksYou?: boolean;
  /** When a snooze on it ends, as an ISO time; absent when it is not snoozed. "session-facts". */
  snoozedUntil?: string;
  /** True when the reader archived the session; absent otherwise. "session-facts". */
  archived?: boolean;
  /** The branch its checkout is on; absent when prifly knows none. "session-facts". */
  branch?: string;
};

/** How much model an ask needs; this extension asks for "balanced". */
export type LlmTier = "fast" | "balanced" | "strong";

export type LlmRequest = {
  tier: LlmTier;
  system: string;
  prompt: string;
  /** JSON Schema the answer must follow: `text` is then that JSON. */
  schema?: Record<string, unknown>;
  maxTokens?: number;
};

/** The model's text, or why there is none (`reason` is a sentence for a person). */
export type LlmAnswer =
  | { ok: true; text: string; model: string; backend: "claude" | "codex" | "provider" }
  | { ok: false; code: "no-model" | "not-allowed" | "capped" | "failed"; reason: string };

/** `api.llm`: ask a model without holding a key. Where `api.features` includes "llm-ask". */
export type ExtensionLlmApi = { ask(request: LlmRequest): Promise<LlmAnswer> };

/** A setting's value: a box, a number, a line of text, or the options ticked. */
export type SettingValue = boolean | number | string | string[];

/** Every declared setting's value, by field id, defaults filled in. */
export type SettingValues = Readonly<Record<string, SettingValue>>;

/** What an extension tool's call is given besides its arguments. */
export type ExtensionToolContext = {
  /** The full id of the session that called the tool. */
  session: string;
  /** Aborted when the session or the call goes away. */
  signal: AbortSignal;
  /**
   * The calling session's scratchpad folder, made if it is missing. Reading it
   * throws when prifly has no transcript to find the folder from. Where
   * `api.features` includes "tool-scratchpad"; absent on an older prifly.
   */
  readonly scratchpad?: string;
};

/** An MCP tool served to every session as `mcp__prifly__<name>`. */
export type ExtensionTool = {
  /** `^[a-z][a-z0-9_]{0,47}$`. */
  name: string;
  description: string;
  /** A JSON Schema object for the arguments. */
  inputSchema: Record<string, unknown>;
  /** The text the tool returns; a throw is returned as a tool error. */
  call(args: Record<string, unknown>, ctx: ExtensionToolContext): Promise<string>;
};

/** A picture on a confirm card: its bytes, its type, and the name a screen reader says. */
export type ConfirmImage = { bytes: Uint8Array; mimeType: string; name?: string };

/** What `api.confirm` shows: a card over the calling session, Confirm or Cancel. */
export type ConfirmSpec = {
  /** What the write is, in a few words: "Create a Trello card". */
  title: string;
  /** What will happen, in a line or two, shown large. */
  summary: string;
  /** The human part (a description), plain text under the summary; "" or left out draws no box. */
  content?: string;
  /** Markdown drawn formatted in place of `content`; an older prifly ignores it and shows `content`. */
  markdown?: string;
  /** Pictures the write sends, drawn above the content; an older prifly ignores them. */
  images?: ConfirmImage[];
  /** The technical part, folded under a "Details" toggle. */
  details: string;
};

/** What the extension asks the vault to keep: a login token, confirmed by the reader. */
export type VaultFileRequest = { token: string; label?: string; host?: string; why: string };

export type VaultFileResult =
  | { outcome: "accepted"; level: 1 | 2 | 4 }
  | { outcome: "declined" }
  | { outcome: "timed out" }
  | { outcome: "refused"; message: string };

/**
 * The entries of the manifest's `vault` list. `read` is null for a missing
 * entry or one above level 1. `file` and `forget` are there where
 * `api.features` includes "vault-file".
 */
export type ExtensionVaultApi = {
  read(name: string): Promise<string | null>;
  file?(name: string, request: VaultFileRequest): Promise<VaultFileResult>;
  forget?(name: string): Promise<boolean>;
};

/**
 * `api.secrets` (prifly's `secrets.ts`): a small sealed store for what only
 * this extension may read. Where `api.features` includes "secrets".
 */
export type ExtensionSecretsApi = {
  get(key: string): Promise<string | null>;
  /** Stores `value` under `key`; null deletes the key. */
  set(key: string, value: string | null): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
};

/** `api.state` (prifly's `state.ts`): documents and logs kept in prifly's database. */
export type ExtensionStateApi = {
  get<T = unknown>(name: string): Promise<NoInfer<T> | undefined>;
  set(name: string, value: unknown): Promise<void>;
  /** Read-modify-write; writes to a name run one at a time, in call order. */
  update<T>(name: string, fn: (current: T | undefined) => T | Promise<T>): Promise<T>;
  delete(name: string): Promise<boolean>;
  list(): Promise<string[]>;
  /** Store `make`'s value once, unless the document exists; undefined from `make` stores nothing. */
  importOnce<T>(
    name: string,
    make: () => T | undefined | Promise<T | undefined>,
  ): Promise<T | undefined>;
  append(name: string, entry: unknown): Promise<number>;
  read<T = unknown>(
    name: string,
    options?: ExtensionLogRead,
  ): Promise<ExtensionLogEntry<NoInfer<T>>[]>;
};

export type ExtensionLogRead = { after?: number; since?: number; limit?: number };

export type ExtensionLogEntry<T = unknown> = { seq: number; at: number; entry: T };

export type ExtensionApi = {
  /**
   * What the extension keeps for itself, in prifly's database: it moves with
   * prifly's data. Where `api.features` includes "state".
   */
  state?: ExtensionStateApi;
  /** The vault entries this extension's manifest names. Absent on a prifly without a vault. */
  vault?: ExtensionVaultApi;
  /** Ask a model through what the reader has set up. Where `api.features` includes "llm-ask". */
  llm?: ExtensionLlmApi;
  /**
   * What `choices` answers for the launcher has changed: a window that has it
   * open asks again. Where `api.features` includes "launch-status".
   */
  launchChanged?(launchId: string): void;
  /** The extension's own secrets. Where `api.features` includes "secrets". */
  secrets?: ExtensionSecretsApi;
  /**
   * The values of the manifest's `settings`, defaults filled in, current at
   * each read. Where `api.features` includes "settings".
   */
  settings?: SettingValues;
  /** Called after the reader changes a setting, with every value. Where `api.features` includes "settings". */
  onSettings?: (handler: (values: SettingValues) => void) => void;
  /**
   * Ask the reader before a write: true only on Confirm. Where
   * `api.features` includes "confirm"; absent on an older prifly.
   */
  confirm?(spec: ConfirmSpec): Promise<boolean>;
  /** MCP tools this extension serves to every session. Absent on an older prifly. */
  tools?: { register(tools: ExtensionTool[]): void };
  /**
   * Sends `text` into the session as a <prifly-notice> (prifly's, not the
   * reader's); resumes it first if it ended. Absent on an older prifly.
   */
  prompt?(sessionId: string, text: string): Promise<{ delivered: boolean }>;
  /**
   * Replace everything this extension shows. `bySession` is keyed by a
   * session id or any unique start of one (a label has room for 8 characters);
   * items for an id no session has, and `unclaimed`, go to the status bar.
   */
  show(bySession: Record<string, Decoration[]>, unclaimed: Decoration[]): void;
  /**
   * Carry out an action the reader chose from an item's right-click menu.
   * What it returns is shown to them ("Destroyed lc-box1"); what it throws is
   * shown as the failure. One handler per extension; a second call replaces it.
   */
  onAction(
    handler: (key: string, action: string, picked?: ActionPicked) => Promise<string> | string,
  ): void;
  /**
   * What this prifly accepts beyond the first version, by name, e.g.
   * "session-lookup". Absent on a prifly that predates the list.
   */
  features?: readonly string[];
  /** The sessions in the sidebar now: running, and the last hours of history. An older one is looked up with `session`. */
  sessions(): ExtensionSession[];
  /**
   * Shows the session in the window that was clicked, as a click on its
   * sidebar row would. Only inside a handler for the reader's click; throws
   * elsewhere. Where `api.features` includes "open-session".
   */
  openSession?(sessionId: string): void;
  /** One session by its full id, however old: the sidebar's, else the history index's as "ended"; null when unknown. Offered when `features` has "session-lookup". */
  session?(id: string): ExtensionSession | null;
  /** A line in the host's log, under `ext.<id>.<event>`. */
  log(event: string, fields?: Record<string, string | number | boolean | null>): void;
  /** The extension's own folder: where it keeps its config. */
  folder: string;
  /**
   * The folders its programs are in, first on the PATH of every session
   * prifly runs: its manifest's `bin`, and the `bin` of the `.venv` prifly
   * builds from its `pyproject.toml` and `uv.lock` (prifly brings uv and the
   * Python; the extension ships neither).
   */
  paths: readonly string[];
};

export type ExtensionModule = {
  activate: (api: ExtensionApi) => (() => void) | undefined | Promise<(() => void) | undefined>;
  /**
   * What the launcher `launchId` offers now, narrowed by what the reader has
   * typed. Called on every keystroke's worth of typing, so answer from what is
   * already in hand rather than asking the network each time.
   */
  choices?: (
    launchId: string,
    query: string,
  ) => LaunchChoice[] | LaunchBoard | Promise<LaunchChoice[] | LaunchBoard>;
  /** One item, written out: its text, its conversation, its pictures. */
  open?: (launchId: string, key: string) => LaunchItem | Promise<LaunchItem>;
  /** An item dragged into another column, by that column's `id`. */
  move?: (launchId: string, key: string, column: string) => void | Promise<void>;
  /**
   * The chosen one, as a session would start from it, with what was typed into
   * its row. `again` is true when the reader asked for it from a session that
   * was already started from this item — another one, on purpose. A prifly
   * from before 2026-09-29 passes no `how` at all.
   */
  launch?: (
    launchId: string,
    key: string,
    input: string,
    how?: { again: boolean },
  ) => Launch | Promise<Launch>;
  /**
   * The session that launch became, once it is running — where a card learns
   * which session is its. Only for a launch the reader went through with.
   */
  launched?: (launchId: string, key: string, sessionId: string) => void | Promise<void>;
  /** An item from a chip's menu, by the decoration's `key`; what it returns is said to the reader. */
  action?: (
    key: string,
    actionId: string,
    picked?: ActionPicked,
  ) => string | undefined | Promise<string | undefined>;
};
