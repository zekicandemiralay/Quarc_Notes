// Where notebook drawings live on this device (see db.js): the whole drawing
// as one string (`ink`), plus one small record per element changed since
// (`inkOps`), so writing a few words stores a few strokes, not the notebook.
import { db } from './db';
import { applyInkOps, emptyInk } from './inkDelta';

export function parseInk(json) {
  if (!json) return emptyInk();
  try {
    return JSON.parse(json);
  } catch {
    return emptyInk();
  }
}

const opsOf = (pageId) => db.inkOps.where('pageId').equals(pageId);
const DELETED_RETENTION_MS = 14 * 24 * 3600 * 1000; // erased strokes are kept this long so offline devices sync the erase

// The drawing as it is on this device now.
export async function readInk(pageId) {
  const [row, ops] = await db.transaction('r', db.ink, db.inkOps, () => Promise.all([db.ink.get(pageId), opsOf(pageId).toArray()]));
  const base = row ? parseInk(row.json) : emptyInk();
  // A bare array is the pre-Excalidraw format, converted by the canvas on open.
  return ops.length && !Array.isArray(base) ? applyInkOps(base, ops) : base;
}

// Replaces the whole stored drawing (a server copy, a new page, a conversion).
// Call inside a transaction that includes db.ink and db.inkOps.
export async function writeInk(pageId, json) {
  await db.ink.put({ id: pageId, json });
  await opsOf(pageId).delete();
}

export async function removeInk(pageIds) {
  await db.ink.bulkDelete(pageIds);
  await db.inkOps.where('pageId').anyOf(pageIds).delete();
}

export const hasInk = async (pageId) => (await db.ink.where('id').equals(pageId).count()) > 0;

// Merges the changes into the stored drawing (when leaving a notebook), so
// they don't pile up. Rewriting a big drawing takes a moment on a tablet, so
// only once there are many: a few hundred records cost nothing to read back.
// Changes still waiting to be synced are kept as records.
export const FOLD_AT = 1500;

export async function foldInk(pageId) {
  if ((await opsOf(pageId).count()) < FOLD_AT) return;
  await db.transaction('rw', db.ink, db.inkOps, db.outbox, async () => {
    const ops = await opsOf(pageId).toArray();
    if (!ops.length) return;
    const row = await db.ink.get(pageId);
    const base = row ? parseInk(row.json) : emptyInk();
    if (Array.isArray(base)) return;
    const merged = applyInkOps(base, ops);
    const cutoff = Date.now() - DELETED_RETENTION_MS;
    merged.elements = merged.elements.filter((el) => !el.isDeleted || (el.updated || 0) > cutoff);
    await db.ink.put({ id: pageId, json: JSON.stringify(merged) });
    const entry = await db.outbox.get(pageId);
    const waiting = new Set(Array.isArray(entry?.ink) ? entry.ink : []);
    await db.inkOps.bulkDelete(ops.filter((o) => !waiting.has(o.id)).map((o) => [pageId, o.id]));
  });
}
