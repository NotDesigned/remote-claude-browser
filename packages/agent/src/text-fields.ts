/**
 * Where the text fields of the page in a picture are, for the viewer to lay its own there
 * (protocol/src/text-fields.ts). As scroll-areas.ts, the gateway runs it in its isolated world.
 */
import { textFields } from "@mirror/protocol";
import type { Box } from "@mirror/protocol";

export const readTextFields = (document: Document): Box[] =>
  textFields(document).map(({ box }) => box);
