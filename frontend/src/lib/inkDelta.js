// Saving a notebook stroke by stroke instead of whole: which elements
// changed, and how changes are laid back onto the stored drawing. Pure (no
// database), so it is tested in Node. The server has the same rules in
// backend/src/services/content.js (applyInkDelta).

export const emptyInk = () => ({ elements: [], appState: { viewBackgroundColor: 'transparent' }, files: {} });

// Excalidraw bumps version/versionNonce on every change to an element.
export const elementKey = (el) => `${el.version}:${el.versionNonce}`;

export function rememberElements(elements, saved = new Map()) {
  for (const el of elements) saved.set(el.id, elementKey(el));
  return saved;
}

// The elements of `all` (in scene order) that are new or changed since they
// were last remembered in `saved`. `after` is the element just below, which
// places new ones (null: at the very bottom, where highlighter goes).
export function changedElements(all, saved) {
  const out = [];
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if (saved.get(el.id) !== elementKey(el)) out.push({ el, after: i ? all[i - 1].id : null });
  }
  return out;
}

// The stored drawing plus the changes saved since. `ops` are the newest local
// state of their elements ({ id, el, after }) or added image files
// ({ id, file }), so they replace whatever the base has.
export function applyInkOps(ink, ops) {
  const elements = (ink?.elements || []).slice();
  const at = new Map(elements.map((el, i) => [el.id, i]));
  const fresh = new Map(); // after -> new elements that go right above it
  const files = { ...(ink?.files || {}) };
  for (const op of ops) {
    if (op.file) {
      files[op.file.id] = op.file;
      continue;
    }
    const i = at.get(op.el.id);
    if (i !== undefined) {
      elements[i] = op.el;
      continue;
    }
    const after = op.after ?? null;
    if (!fresh.has(after)) fresh.set(after, []);
    fresh.get(after).push(op.el);
  }

  const out = [];
  // Iterative: consecutive new strokes form a chain thousands long.
  const emit = (first) => {
    const stack = [first];
    while (stack.length) {
      const el = stack.pop();
      out.push(el);
      const above = fresh.get(el.id);
      if (above) {
        fresh.delete(el.id);
        for (let k = above.length - 1; k >= 0; k--) stack.push(above[k]);
      }
    }
  };
  if (fresh.size) {
    const bottom = fresh.get(null);
    if (bottom) {
      fresh.delete(null);
      bottom.forEach(emit);
    }
    elements.forEach(emit);
    while (fresh.size) {
      const [after, list] = fresh.entries().next().value; // predecessor unknown: on top
      fresh.delete(after);
      list.forEach(emit);
    }
  }
  return { ...(ink || emptyInk()), elements: fresh.size || out.length ? out : elements, files };
}
