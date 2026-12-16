/**
 * Pictures in the Markdown of a confirm card.
 *
 * A comment shows a picture by its address on Trello, which Trello serves only
 * to a signed request, so on the card it was a broken image. The extension
 * fetches it with its own login and carries the bytes in the card's Markdown.
 * Only what the card shows is changed: the text written to Trello keeps its
 * addresses.
 *
 * Files still on disk (`trello_attach_file`) are read from there and drawn
 * above the card's text.
 */

import { embeds, inlineFiles } from "./card-face";
import type { ConfirmImage } from "./prifly-api";
import { type Creds, dataUrl, pictureOf } from "./trello";

/** The most one picture, and all of a card's together, may weigh. */
const PICTURE_LIMIT = 4_000_000;
const PICTURES_LIMIT = 16_000_000;
const MOST_PICTURES = 20;
/** How long the reader's card may wait for its pictures. */
const PATIENCE_MS = 10_000;

/** `markdown` with its Trello pictures made to draw; one that cannot be fetched becomes a link. */
export async function withPictures(markdown: string, auth: Creds): Promise<string> {
  const wanted = [...embeds(markdown)].slice(0, MOST_PICTURES);
  if (wanted.length === 0) return inlineFiles(markdown, new Map());
  const signal = AbortSignal.timeout(PATIENCE_MS);
  const fetched = await Promise.all(
    wanted.map(async ([id, url]) => {
      const picture = await pictureOf({ url, isUpload: true }, auth, PICTURE_LIMIT, signal).catch(() => null);
      return { id, data: picture === null ? "" : dataUrl(picture) };
    }),
  );
  const shown = new Map<string, string>();
  let carried = 0;
  for (const { id, data } of fetched) {
    if (data === "" || carried + data.length > PICTURES_LIMIT) continue;
    carried += data.length;
    shown.set(id, data);
  }
  return inlineFiles(markdown, shown);
}

/** The picture types a confirm card draws. */
const DRAWN = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/**
 * The pictures among `files`, in their order, for the card that asks about
 * them. A file that is no picture, is too heavy or cannot be read is left
 * out: the card still names it.
 */
export async function filePictures(files: readonly { path: string; name: string; bytes: number }[]): Promise<ConfirmImage[]> {
  const shown: ConfirmImage[] = [];
  let carried = 0;
  for (const file of files) {
    const source = Bun.file(file.path);
    if (!DRAWN.has(source.type) || file.bytes === 0 || file.bytes > PICTURE_LIMIT || carried + file.bytes > PICTURES_LIMIT) continue;
    const bytes = await source.bytes().catch(() => null);
    if (bytes === null) continue;
    carried += bytes.length;
    shown.push({ bytes, mimeType: source.type, name: file.name });
  }
  return shown;
}
