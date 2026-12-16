// Run: npm test (from frontend/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { changedElements, rememberElements, applyInkOps } from '../src/lib/inkDelta.js';

// The server applies the same changes (backend/src/services/content.js).
const { applyInkDelta } = createRequire(import.meta.url)('../../backend/src/services/content.js');

const el = (id, version = 1, extra = {}) => ({ id, version, versionNonce: version * 3, isDeleted: false, updated: Date.now(), ...extra });
const ids = (ink) => ink.elements.map((e) => e.id);

// What a save records, and what the device (ops keyed by element) and the server make of it.
function save(scene, saved) {
  const changes = changedElements(scene, saved);
  rememberElements(changes.map((c) => c.el), saved);
  return changes;
}
const asOps = (changes) => changes.map(({ el: e, after }) => ({ id: e.id, el: e, after }));

test('only new and changed elements are saved', () => {
  const scene = [el('a'), el('b'), el('c')];
  const saved = rememberElements(scene);
  assert.deepEqual(changedElements(scene, saved), []);
  const next = [scene[0], el('b', 2, { isDeleted: true }), scene[2], el('d')];
  assert.deepEqual(save(next, saved).map((c) => [c.el.id, c.after]), [['b', 'a'], ['d', 'c']]);
  assert.deepEqual(changedElements(next, saved), [], 'remembered');
});

test('the device and the server rebuild the same drawing, in the same order', () => {
  const base = { elements: [el('a'), el('b'), el('c')], files: {} };
  const saved = rememberElements(base.elements);
  // highlighter at the bottom, ink on top, an erase, something in the middle
  const scene = [el('hl'), base.elements[0], el('mid'), el('b', 2, { isDeleted: true }), base.elements[2], el('t1'), el('t2'), el('t3')];
  const changes = save(scene, saved);
  const order = ['hl', 'a', 'mid', 'b', 'c', 't1', 't2', 't3'];
  // ops come back from the database in key order, not drawing order
  const local = applyInkOps(base, asOps(changes).sort((x, y) => x.id.localeCompare(y.id)));
  assert.deepEqual(ids(local), order);
  assert.equal(local.elements[3].isDeleted, true);
  assert.deepEqual(ids(applyInkDelta(base, { elements: changes })), order);
});

test('several saves in a row add up, and repeating them changes nothing', () => {
  const base = { elements: [], files: {} };
  const saved = new Map();
  const ops = new Map();
  let scene = [];
  for (let i = 0; i < 50; i++) {
    scene = [...scene, el(`s${i}`)];
    if (i % 7 === 0) scene[0] = el('s0', i + 2);
    for (const op of asOps(save(scene, saved))) ops.set(op.id, { ...op, after: ops.get(op.id)?.after ?? op.after });
  }
  const local = applyInkOps(base, [...ops.values()]);
  assert.deepEqual(ids(local), ids({ elements: scene }));
  assert.deepEqual(applyInkOps(local, [...ops.values()]), local, 'idempotent');
});

test('a very long chain of new strokes is fine; added images are kept', () => {
  const many = Array.from({ length: 30000 }, (_, i) => ({ id: `n${i}`, el: el(`n${i}`), after: i ? `n${i - 1}` : null }));
  const out = applyInkOps({ elements: [], files: {} }, [...many.reverse(), { id: 'file:f', file: { id: 'f', dataURL: 'data:,' } }]);
  assert.equal(out.elements.length, 30000);
  assert.deepEqual([out.elements[0].id, out.elements[29999].id], ['n0', 'n29999']);
  assert.ok(out.files.f);
});
