import { create } from 'zustand';
import { db } from './db';
import { apiUrl } from './apiUrl';
import { emit } from './events';
import { readInk, writeInk, removeInk, hasInk } from './inkStore';
import { elementKey } from './inkDelta';
import { toIso } from './time';
import i18n from '../i18n';

// Offline-first sync with the server (see backend/src/routes/sync.js).
//
// Every local change goes into Dexie immediately and into the outbox (one
// entry per page, holding only the fields that changed). sync() pushes the
// outbox, then pulls whatever changed on the server since the last pull.
// Conflicts are resolved on the server without losing anything: drawings
// merge stroke by stroke, documents keep the other version as a copy.

const CLIENT_ID_KEY = 'quarc_notes_client_id';

// Identifies this device to the server, so its own back-to-back saves are
// never mistaken for a conflict with another device.
export function getClientId() {
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return 'unknown-device';
  }
}

export const useSyncStatus = create(() => ({
  state: 'idle', // 'idle' | 'syncing' | 'offline' | 'error'
  pending: 0,
  lastSyncedAt: null,
}));

async function refreshPending() {
  useSyncStatus.setState({ pending: await db.outbox.count() });
}

// Server row (parsed JSON) -> Dexie row (JSON as strings).
export function fromServer(p) {
  return {
    id: p.id,
    parent_id: p.parent_id || null,
    title: p.title ?? 'Untitled',
    icon: p.icon ?? null,
    type: p.type || 'doc',
    content_json: JSON.stringify(p.content_json ?? []),
    canvas_settings: JSON.stringify(p.canvas_settings ?? {}),
    sort_order: p.sort_order ?? 0,
    is_deleted: p.is_deleted ? 1 : 0,
    is_favorite: p.is_favorite ? 1 : 0,
    created_at: toIso(p.created_at),
    updated_at: toIso(p.updated_at),
    server_updated_at: p.updated_at,
  };
}

let syncing = false;
let syncAgain = false;

// Stores the server's copy of a page (its drawing in its own table). Call
// inside a transaction on pages, ink and inkOps.
async function putServerPage(p) {
  await db.pages.put(fromServer(p));
  if ((p.type || 'doc') === 'canvas') await writeInk(p.id, JSON.stringify(p.ink_json ?? []));
  else await removeInk([p.id]);
}

// A server from before stroke-by-stroke saving ignores `ink_delta`; once seen,
// whole drawings are sent for a while (it may be updated any time).
let noDeltaSince = 0;
const deltaSupported = () => Date.now() - noDeltaSince > 3600 * 1000;

// The changed elements of a notebook, or null if they can't all be found
// (then the whole drawing is sent).
async function readDelta(pageId, ids) {
  const ops = await db.inkOps.bulkGet(ids.map((id) => [pageId, id]));
  if (ops.some((op) => !op)) return null;
  const elements = [];
  const files = {};
  for (const op of ops) {
    if (op.file) files[op.file.id] = op.file;
    else elements.push({ el: op.el, after: op.after });
  }
  return { elements, files };
}

async function getCursor() {
  const row = await db.meta.get('sync_cursor_v2');
  return row?.value || '';
}

async function pushOutbox() {
  const pending = await db.outbox.orderBy('queued_at').toArray();
  if (!pending.length) return;

  const sentRevs = new Map(pending.map((e) => [e.id, e.rev]));
  const sentDelta = new Map(); // page id -> Map(element id -> version sent)
  const mutations = [];
  for (const e of pending) {
    const m = { id: e.id, base_updated_at: e.base_updated_at, fields: { ...(e.fields || {}) } };
    if (e.deleted !== undefined) m.deleted = e.deleted;
    if (e.purge) m.purge = true;
    if (e.ink && !e.purge) {
      const delta = e.ink !== 'full' && deltaSupported() ? await readDelta(e.id, e.ink) : null;
      if (delta) {
        m.fields.ink_delta = delta;
        sentDelta.set(e.id, new Map([...delta.elements.map(({ el }) => [el.id, elementKey(el)]), ...Object.keys(delta.files).map((f) => [`file:${f}`, ''])]));
      } else m.fields.ink_json = await readInk(e.id);
    }
    mutations.push(m);
  }

  const res = await fetch(apiUrl('/api/sync/push'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ client_id: getClientId(), conflict_label: i18n.t('sync.conflictCopy'), mutations }),
  });
  if (!res.ok) throw new Error(`push failed: ${res.status}`);
  const { results } = await res.json();

  const changed = [];
  const conflicts = [];
  await db.transaction('rw', db.outbox, db.pages, db.ink, db.inkOps, async () => {
    for (const r of results) {
      const entry = await db.outbox.get(r.id);
      // Edited again while this push was in flight: keep the newer entry.
      const modifiedSince = !!entry && entry.rev !== sentRevs.get(r.id);

      if (r.status === 'error') {
        // Permanent (forbidden / invalid): retrying would block the queue.
        console.warn('Sync dropped a change the server rejected', r);
        if (!modifiedSince) await db.outbox.delete(r.id);
        continue;
      }
      // The changed strokes weren't applied (an older server, or it needs the
      // whole drawing): keep the change and send everything next time.
      if (r.status === 'need_full' || (r.status === 'ok' && sentDelta.has(r.id) && !r.ink_applied && !r.purged)) {
        if (r.status === 'ok') noDeltaSince = Date.now();
        await db.outbox.update(r.id, { ink: 'full' });
        syncAgain = true;
        continue;
      }
      if (r.status !== 'ok' && r.status !== 'gone') continue;

      if (!modifiedSince) await db.outbox.delete(r.id);
      if (r.status === 'gone' || r.purged) {
        if (!modifiedSince) {
          await db.pages.delete(r.id);
          await removeInk([r.id]);
        }
        changed.push(r.id);
        continue;
      }
      if (r.conflict_copy_id) conflicts.push(r.conflict_copy_id);

      if (modifiedSince) {
        // Written on meanwhile: keep only what the server doesn't have yet.
        const sent = sentDelta.get(r.id);
        if (sent && Array.isArray(entry.ink)) {
          const now = await db.inkOps.bulkGet(entry.ink.map((i) => [r.id, i]));
          const ink = entry.ink.filter((i, k) => !sent.has(i) || (now[k]?.el ? elementKey(now[k].el) !== sent.get(i) : false));
          await db.outbox.update(r.id, { ink });
        }
        // A merge result isn't in the newer entry yet: leave its base alone
        // so the server merges again rather than taking it as a follow-up.
        if (!r.merged) await db.outbox.update(r.id, { base_updated_at: r.updated_at });
        continue;
      }
      if (r.page) {
        const row = fromServer(r.page);
        const local = await db.pages.get(r.id);
        await putServerPage(r.page);
        // (A notebook's copy is only sent back when it differs: merged, or restored.)
        if (!local || row.type === 'canvas' || local.content_json !== row.content_json || local.is_deleted !== row.is_deleted || local.parent_id !== row.parent_id) {
          changed.push(r.id);
        }
      } else {
        await db.pages.update(r.id, { server_updated_at: r.updated_at });
      }
    }
  });
  if (changed.length) emit('pages-changed', changed);
  if (conflicts.length) emit('conflict-copies', conflicts);
}

// A pulled page this device already has at this version (its own last save,
// or the page at the cursor's edge).
async function isCurrent(p) {
  const local = await db.pages.get(p.id);
  return !!local && local.server_updated_at === p.updated_at && (!p.ink_omitted || (await hasInk(p.id)));
}

async function pullFromServer() {
  const since = await getCursor();
  const res = await fetch(apiUrl(`/api/sync/pull?v=2&lean=1&since=${encodeURIComponent(since)}`), { credentials: 'include' });
  if (!res.ok) throw new Error(`pull failed: ${res.status}`);
  const { pages, serverTime, deleted = [] } = await res.json();

  // What came complete is stored at once, so a new device lists its pages
  // right away.
  const changed = [];
  await db.transaction('rw', db.pages, db.outbox, db.meta, db.ink, db.inkOps, async () => {
    for (const p of pages) {
      // Local changes still queued: keep them. The push answers with the
      // server's version if this copy was out of date.
      if (p.ink_omitted || (await db.outbox.get(p.id)) || (await isCurrent(p))) continue;
      await putServerPage(p);
      changed.push(p.id);
    }
    for (const id of deleted) {
      if (await db.outbox.get(id)) continue;
      if (await db.pages.get(id)) {
        await db.pages.delete(id);
        await removeInk([id]);
        changed.push(id);
      }
    }
  });
  if (changed.length) emit('pages-changed', changed);

  // Big drawings come without their ink: fetch those changed elsewhere, one at
  // a time, and keep each as it arrives. A first sync can be many megabytes,
  // and a phone stops it whenever the app is left: it must go on from where it
  // was, not start over (and only one drawing is held in memory).
  let failed = null;
  for (const p of pages) {
    if (!p.ink_omitted || (await db.outbox.get(p.id)) || (await isCurrent(p))) continue;
    try {
      const full = await fetch(apiUrl(`/api/pages/${p.id}`), { credentials: 'include' });
      if (full.status === 404) continue; // deleted forever just now
      if (!full.ok) throw new Error(`pull failed: ${full.status}`);
      const page = await full.json();
      let stored = false;
      await db.transaction('rw', db.pages, db.outbox, db.ink, db.inkOps, async () => {
        if (await db.outbox.get(p.id)) return; // edited here meanwhile
        await putServerPage(page);
        stored = true;
      });
      if (stored) emit('pages-changed', [p.id]);
    } catch (err) {
      failed = err; // the others can still come
    }
  }
  if (failed) throw failed; // keep the cursor: the missing ones are asked for again
  await db.meta.put({ key: 'sync_cursor_v2', value: serverTime });
}

export async function sync() {
  if (syncing) {
    syncAgain = true;
    return;
  }
  if (!navigator.onLine) {
    useSyncStatus.setState({ state: 'offline' });
    await refreshPending();
    return;
  }
  syncing = true;
  useSyncStatus.setState({ state: 'syncing' });
  try {
    do {
      syncAgain = false;
      await pushOutbox();
      await pullFromServer();
    } while (syncAgain);
    useSyncStatus.setState({ state: 'idle', lastSyncedAt: new Date().toISOString() });
  } catch {
    // Offline or server unreachable — retried on the next trigger.
    useSyncStatus.setState({ state: navigator.onLine ? 'error' : 'offline' });
  } finally {
    syncing = false;
    await refreshPending();
  }
}

// Debounced trigger for local edits: typing doesn't fire a request per key.
let soonTimer = null;
export function syncSoon(delay = 1500) {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(sync, delay);
  refreshPending();
}

export function startSyncLoop() {
  sync();
  const onOnline = () => sync();
  const onOffline = () => useSyncStatus.setState({ state: 'offline' });
  const onVisible = () => {
    if (document.visibilityState === 'visible') sync();
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  document.addEventListener('visibilitychange', onVisible);
  const interval = setInterval(sync, 20000);
  return () => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    document.removeEventListener('visibilitychange', onVisible);
    clearInterval(interval);
  };
}

// Wipes the local cache (used on logout / account switch, so the next
// account never sees the previous one's notes).
export async function clearLocalData() {
  await db.transaction('rw', db.pages, db.outbox, db.meta, db.ink, db.inkOps, async () => {
    await db.ink.clear();
    await db.inkOps.clear();
    await db.pages.clear();
    await db.outbox.clear();
    await db.meta.clear();
  });
  await refreshPending();
  emit('pages-changed', []);
}
