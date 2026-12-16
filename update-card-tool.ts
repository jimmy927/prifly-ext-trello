/**
 * `trello_update_card`: a session moves, comments on, edits the description of
 * or archives cards (one, or a batch of up to 50 on one confirm card). The
 * reader confirms first; the extension writes with its own login.
 */

import { withPictures } from "./confirm-pictures";
import type { ExtensionTool } from "./prifly-api";
import {
  addLabel,
  archiveCard,
  boardLabels,
  cardInfo,
  comment,
  createLabel,
  LABEL_COLORS,
  lists as listsOf,
  moveCardTo,
  normalizeCardId,
  positionIn,
  removeLabel,
  setDescription,
  setDue,
  type BoardLabel,
  type CardInfo,
  type TrelloList,
} from "./trello";
import { creds, type World } from "./world";

const NOT_LOGGED_IN =
  'Not logged in to Trello: the reader has to log in from "From a Trello card…" in prifly first.';
const CANCELLED = "Not done: you cancelled. Nothing was changed.";
const MOST_UPDATES = 50;

const text = (raw: unknown): string => (typeof raw === "string" ? raw.trim() : "");

const FIELDS = {
  card: { type: "string", description: "The card: a trello.com/c/ link, short id or long id." },
  column: { type: "string", description: "Move the card to this column (list) of its board, any case." },
  position: { type: "string", enum: ["top", "bottom"], description: 'Where in the column: "top" or "bottom". Default: "top" in a column named Done, else "bottom".' },
  comment: { type: "string", description: "A comment to post, in Markdown." },
  description_append: {
    type: "string",
    description: "Markdown appended to the existing description under a blank line; never replaces it.",
  },
  labels_add: {
    type: "array",
    items: { type: "string" },
    description:
      "Label names to put on the card, any case. A name the board does not have is created first (see label_color); one already on the card is left alone. Labels already on the card are kept.",
  },
  label_color: {
    type: "string",
    enum: LABEL_COLORS,
    description: "Colour for labels this call creates (default yellow); existing labels keep theirs.",
  },
  labels_remove: {
    type: "array",
    items: { type: "string" },
    description: "Label names to take off the card, any case; the board's label is never deleted. A name not on the card refuses the call.",
  },
  due: {
    type: ["string", "null"],
    description: 'Due date: YYYY-MM-DD (that day, set at 12:00 local) or an ISO date-time. null or "" clears it.',
  },
  archive: { type: "boolean", description: "Archive the card, after the other changes." },
};

type LabelAdd = { name: string; existing: BoardLabel | null; color: string };

type Planned = {
  label: string;
  info: CardInfo;
  from: string;
  list: TrelloList | null;
  position: "top" | "bottom";
  comment: string;
  append: string;
  archive: boolean;
  add: LabelAdd[];
  /** Names asked for that are on the card already: shown, never written. */
  already: string[];
  remove: BoardLabel[];
  /** undefined: leave the due date; null: clear it; else the new ISO date-time. */
  due: string | null | undefined;
};

const DAY = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });

/** A due date as the reader's calendar shows it: "Thu 17 Dec 2026", with the time unless it is noon. */
function showDue(iso: string | null | undefined): string {
  if (iso === null || iso === undefined) return "none";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const day = DAY.format(at).replace(",", "");
  const time = TIME.format(at);
  return time === "12:00" ? day : `${day} ${time}`;
}

/** An ISO date-time for Trello from YYYY-MM-DD (noon local, so that day shows) or a date-time; null when invalid. */
function parseDue(given: string): string | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(given);
  if (day !== null) {
    const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const at = new Date(year, month - 1, date, 12, 0, 0);
    return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === date ? at.toISOString() : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(given)) return null;
  const at = new Date(given);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** Trimmed, de-duplicated names; null when the value is not a list of strings. */
function names(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((e) => typeof e !== "string")) return null;
  const seen = new Set<string>();
  return (raw as string[]).map((e) => e.trim()).filter((e) => {
    if (e === "" || seen.has(e.toLowerCase())) return false;
    seen.add(e.toLowerCase());
    return true;
  });
}

/**
 * The changes, a line each. `name` writes a column or label name; `texts`
 * false leaves out the comment and the description, which are Markdown of
 * their own.
 */
function describe(plan: Planned, name: (given: string) => string = (given) => given, texts = true): string[] {
  const lines: string[] = [];
  if (plan.list !== null) lines.push(`move: ${name(plan.from)} → ${name(plan.list.name)} (${plan.position})`);
  if (texts && plan.comment !== "") lines.push(`comment: ${plan.comment}`);
  if (texts && plan.append !== "") lines.push(`append to description: ${plan.append}`);
  for (const entry of plan.add) lines.push(`label: + ${name(entry.name)}${entry.existing === null ? ` (new, ${entry.color})` : ""}`);
  for (const label of plan.already) lines.push(`label: ${name(label)} (already on the card)`);
  for (const entry of plan.remove) lines.push(`label: − ${name(entry.name)}`);
  if (plan.due !== undefined) lines.push(`due: ${showDue(plan.info.due)} → ${showDue(plan.due)}`);
  if (plan.archive) lines.push("archive");
  return lines;
}

/** A card, column or label name as literal text inside Markdown. */
const plain = (name: string): string => name.replace(/[\\`*_[\]<>#~|&]/g, "\\$&");

/** The text whole, as a Markdown blockquote. */
const quote = (body: string): string =>
  body.split(/\r\n|\r|\n/).map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");

/** One card of the confirm card as Markdown; blank lines keep the blocks apart. */
function formatted(plan: Planned): string {
  const parts = [`**${plain(plan.info.name)}** (in ${plain(plan.from)})`];
  const short = describe(plan, plain, false);
  if (short.length > 0) parts.push(short.map((line) => `- ${line}`).join("\n"));
  if (plan.comment !== "") parts.push("Comment:", quote(plan.comment));
  if (plan.append !== "") parts.push("Added to the description:", quote(plan.append));
  return parts.join("\n\n");
}

async function run(
  plan: Planned,
  auth: Parameters<typeof archiveCard>[1],
  /** Labels this call made, by board and lower-case name, so a batch makes each once. */
  made: Map<string, BoardLabel>,
): Promise<string[]> {
  const done: string[] = [];
  const id = plan.info.id;
  if (plan.list !== null) {
    await moveCardTo(id, plan.list.id, plan.position, auth);
    done.push(`moved to ${plan.list.name}`);
  }
  if (plan.comment !== "") {
    await comment(id, plan.comment, auth);
    done.push("commented");
  }
  if (plan.append !== "") {
    const desc = plan.info.desc.trim() === "" ? plan.append : `${plan.info.desc}\n\n${plan.append}`;
    await setDescription(id, desc, auth);
    done.push("description appended");
  }
  for (const entry of plan.add) {
    const key = `${plan.info.idBoard}/${entry.name.toLowerCase()}`;
    const target = entry.existing ?? made.get(key) ?? (await createLabel(plan.info.idBoard, entry.name, entry.color, auth));
    if (entry.existing === null) made.set(key, target);
    await addLabel(id, target.id, auth);
    done.push(`label ${entry.name} added`);
  }
  for (const entry of plan.remove) {
    await removeLabel(id, entry.id, auth);
    done.push(`label ${entry.name} removed`);
  }
  if (plan.due !== undefined) {
    await setDue(id, plan.due, auth);
    done.push(plan.due === null ? "due date cleared" : `due ${showDue(plan.due)}`);
  }
  if (plan.archive) {
    await archiveCard(id, auth);
    done.push("archived");
  }
  return done;
}

export function updateCardTool(world: () => World | null): ExtensionTool {
  return {
    name: "trello_update_card",
    description:
      "Change a Trello card as the reader: move it to a column, comment, append to its description, add or remove labels (labels_add creates a label the board lacks, in label_color; labels_remove only takes it off the card), set or clear the due date, archive it. Give the fields for one card, or `updates` (up to 50 objects with the same fields) to change many on ONE confirm card. The reader sees each card's name, current column and changes, and nothing is written until they confirm. Every card and column is checked first and one invalid entry refuses the whole call, naming it. Answers with what was done per card; on a part-way failure, which updates were done and which were not.",
    inputSchema: {
      type: "object",
      properties: {
        ...FIELDS,
        updates: {
          type: "array",
          description: `Batch alternative to the single-card fields: up to ${MOST_UPDATES} objects, each with card and the same optional fields.`,
          items: { type: "object", properties: FIELDS, required: ["card"] },
        },
      },
    },
    async call(args) {
      const at = world();
      const auth = at === null ? null : creds(at);
      if (at === null || auth === null) return NOT_LOGGED_IN;
      const batch = Array.isArray(args["updates"]);
      const raws: Record<string, unknown>[] = batch
        ? (args["updates"] as unknown[]).filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
        : [args];
      if (batch && raws.length !== (args["updates"] as unknown[]).length) return "Not done: every entry of `updates` must be an object.";
      if (batch && text(args["card"]) !== "") return "Not done: give either `card` or `updates`, not both.";
      if (raws.length === 0) return "Not done: `updates` is empty.";
      if (raws.length > MOST_UPDATES) return `Not done: at most ${MOST_UPDATES} updates in one call.`;
      if (at.api.confirm === undefined) {
        return "Not done: this prifly cannot show a confirm card, and Trello is never changed without one. Update prifly.";
      }
      try {
        const columnsOf = new Map<string, TrelloList[]>();
        const labelsOf = new Map<string, BoardLabel[]>();
        const made = new Map<string, BoardLabel>();
        const plans: Planned[] = [];
        const seen = new Set<string>();
        for (const [index, raw] of raws.entries()) {
          const given = text(raw["card"]);
          const label = batch ? `update ${index + 1} (${given || "no card"})` : "the update";
          const id = normalizeCardId(given);
          if (id === "") return `Not done: ${label}: \`card\` is needed. Nothing was changed.`;
          const info = await cardInfo(id, auth).catch(() => null);
          if (info === null) return `Not done: ${label}: Trello does not know a card "${given}". Nothing was changed.`;
          if (seen.has(info.id)) return `Not done: ${label}: the card appears twice; combine its changes. Nothing was changed.`;
          seen.add(info.id);
          const column = text(raw["column"]);
          const comm = text(raw["comment"]);
          const append = text(raw["description_append"]);
          const archive = raw["archive"] === true;
          const adds = names(raw["labels_add"]);
          const removes = names(raw["labels_remove"]);
          if (adds === null || removes === null) return `Not done: ${label}: labels_add and labels_remove are lists of label names. Nothing was changed.`;
          const colorGiven = text(raw["label_color"]).toLowerCase();
          if (colorGiven !== "" && !LABEL_COLORS.includes(colorGiven)) {
            return `Not done: ${label}: label_color "${colorGiven}" is not a Trello colour (${LABEL_COLORS.join(", ")}). Nothing was changed.`;
          }
          const dueRaw = raw["due"];
          if (dueRaw !== undefined && dueRaw !== null && typeof dueRaw !== "string") {
            return `Not done: ${label}: due is a date string (YYYY-MM-DD or an ISO date-time), or null to clear it. Nothing was changed.`;
          }
          let due: string | null | undefined;
          if (dueRaw === null || (typeof dueRaw === "string" && dueRaw.trim() === "")) due = null;
          else if (typeof dueRaw === "string") {
            const parsed = parseDue(dueRaw.trim());
            if (parsed === null) return `Not done: ${label}: due "${dueRaw}" is not a valid date (YYYY-MM-DD or an ISO date-time). Nothing was changed.`;
            due = parsed;
          }
          if (column === "" && comm === "" && append === "" && !archive && adds.length === 0 && removes.length === 0 && due === undefined) {
            return `Not done: ${label}: no change given (column, comment, description_append, labels_add, labels_remove, due or archive). Nothing was changed.`;
          }
          let columns = columnsOf.get(info.idBoard);
          if (columns === undefined) {
            columns = await listsOf(info.idBoard, auth);
            columnsOf.set(info.idBoard, columns);
          }
          let list: TrelloList | null = null;
          if (column !== "") {
            const matches = columns.filter((entry) => entry.name.toLowerCase() === column.toLowerCase());
            if (matches.length !== 1 || matches[0] === undefined) {
              return `Not done: ${label}: ${matches.length === 0 ? `no column "${column}"` : `"${column}" matches ${matches.length} columns`} on the board of “${info.name}”. Valid columns: ${columns.map((entry) => entry.name).join(", ")}. Nothing was changed.`;
            }
            list = matches[0];
          }
          const add: LabelAdd[] = [];
          const already: string[] = [];
          const remove: BoardLabel[] = [];
          if (adds.length > 0 || removes.length > 0) {
            let onBoard = labelsOf.get(info.idBoard);
            if (onBoard === undefined) {
              onBoard = await boardLabels(info.idBoard, auth);
              labelsOf.set(info.idBoard, onBoard);
            }
            const onCard = info.labels ?? [];
            for (const name of adds) {
              const matches = onBoard.filter((entry) => entry.name.toLowerCase() === name.toLowerCase());
              if (matches.length > 1) {
                return `Not done: ${label}: "${name}" matches ${matches.length} labels on the board of “${info.name}”; name it uniquely first. Nothing was changed.`;
              }
              const found = matches[0] ?? null;
              if (found !== null && onCard.some((entry) => entry.id === found.id)) already.push(found.name);
              else add.push({ name: found?.name ?? name, existing: found, color: colorGiven || "yellow" });
            }
            for (const name of removes) {
              const found = onCard.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
              if (found === undefined) {
                return `Not done: ${label}: “${info.name}” has no label "${name}". Labels on it: ${onCard.map((entry) => entry.name).filter((n) => n !== "").join(", ") || "none"}. Nothing was changed.`;
              }
              if (adds.some((n) => n.toLowerCase() === name.toLowerCase())) {
                return `Not done: ${label}: "${name}" is both added and removed. Nothing was changed.`;
              }
              remove.push(found);
            }
          }
          plans.push({
            label,
            info,
            from: columns.find((entry) => entry.id === info.idList)?.name ?? "(unknown column)",
            list,
            position: positionIn(list?.name ?? "", raw["position"]),
            comment: comm,
            append,
            archive,
            add,
            already,
            remove,
            due,
          });
        }
        const blocks = plans.map((plan) => [`“${plan.info.name}” (in ${plan.from})`, ...describe(plan).map((l) => `  ${l}`)].join("\n"));
        const only = plans[0];
        const summary =
          plans.length === 1 && only !== undefined
            ? `Change “${only.info.name}”: ${describe(only).map((l) => l.split(":")[0]).join(", ")}`
            : `Change ${plans.length} cards`;
        const confirmed = await at.api.confirm({
          title: plans.length === 1 ? "Change a Trello card" : "Change Trello cards",
          summary,
          content: blocks.join("\n\n"),
          markdown: await withPictures(plans.map(formatted).join("\n\n---\n\n"), auth),
          details: plans.map((plan) => `${plan.info.name} (${plan.info.id}) ${plan.info.url}`).join("\n"),
        });
        if (!confirmed) return CANCELLED;
        const report: string[] = [];
        for (const [index, plan] of plans.entries()) {
          const done: string[] = [];
          try {
            done.push(...(await run(plan, auth, made)));
          } catch (caught) {
            const message = caught instanceof Error ? caught.message : String(caught);
            const notDone = plans.slice(index + 1).map((p) => `“${p.info.name}”`);
            return [
              `Stopped at ${plan.label} “${plan.info.name}” after: ${done.join(", ") || "nothing"}. ${message}`,
              report.length > 0 ? `Done:\n${report.join("\n")}` : "Done: nothing before it.",
              notDone.length > 0 ? `Not done:\n${notDone.join("\n")}` : "",
            ].filter((l) => l !== "").join("\n");
          }
          report.push(`“${plan.info.name}”: ${done.join(", ")} — ${plan.info.url}`);
        }
        return `Updated ${plans.length} card${plans.length === 1 ? "" : "s"}:\n${report.join("\n")}`;
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        return `Not done: Trello could not answer: ${message}`;
      }
    },
  };
}
