import { BLOCK_FIELDS, fieldLimit } from "../../src/hero.js";

/** One line of text on a page: its title, or the heading of one keyed block. */
export interface Target {
  field: "title" | "layout";
  blockKey?: string;
  blockType?: string;
  blockField?: string;
}

export interface PageText {
  id: string;
  label: string;
  text: string;
  limit: number;
  target: Target;
}

type Fields = Record<string, unknown>;
type StoredBlock = Record<string, unknown> & { _key: string; _type: keyof typeof BLOCK_FIELDS };

const TITLE_LIMIT = 160;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;

function supportedBlocks(layout: unknown): StoredBlock[] {
  if (!Array.isArray(layout)) return [];
  return layout.filter((block): block is StoredBlock =>
    typeof block?._key === "string" && KEY.test(block._key) && block._version === 1 &&
    Object.hasOwn(BLOCK_FIELDS, block._type) &&
    // A repeated key cannot name one block, so neither copy is editable here.
    layout.filter(other => other?._key === block._key).length === 1);
}

/** The lines Canvas can share with the Visual Board or patch from an approved board proposal, in page order. */
export function pageText(fields: Fields): PageText[] {
  const found: PageText[] = [];
  if (typeof fields.title === "string") {
    found.push({ id: "title", label: "Page title", text: fields.title, limit: TITLE_LIMIT, target: { field: "title" } });
  }
  for (const block of supportedBlocks(fields.layout)) {
    const blockField = BLOCK_FIELDS[block._type].defaultField;
    const text = block[blockField];
    if (typeof text !== "string") continue;
    const name = block._type.replaceAll("_", " ");
    found.push({
      id: `layout:${block._key}`,
      label: `${name.charAt(0).toUpperCase()}${name.slice(1)} ${blockField}`,
      text,
      limit: fieldLimit(block._type, blockField) ?? TITLE_LIMIT,
      target: { field: "layout", blockKey: block._key, blockType: block._type, blockField },
    });
  }
  return found;
}

export function findText(fields: Fields, target: Target): PageText | undefined {
  return pageText(fields).find(line =>
    line.target.field === target.field && line.target.blockKey === target.blockKey &&
    line.target.blockType === target.blockType && line.target.blockField === target.blockField);
}

/** The whole field value with one line replaced. Everything else is the editor's current form. */
export function replaceText(fields: Fields, target: Target, text: string): unknown {
  if (target.field === "title") return text;
  return (fields.layout as StoredBlock[]).map(block =>
    block._key === target.blockKey ? { ...block, [target.blockField as string]: text } : block);
}

export function cleanText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(text) ? text : undefined;
}
