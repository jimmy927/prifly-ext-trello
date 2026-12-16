/**
 * Pictures in the Markdown of a confirm card.
 *
 * A comment shows a picture by its address on Trello, which Trello serves only
 * to a signed request, so on the card it was a broken image. The extension
 * fetches it with its own login and carries the bytes in the card's Markdown.
 * Only what the card shows is changed: the text written to Trello keeps its
 * addresses.
 */

import { embeds, inlineFiles } from "./card-face";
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
