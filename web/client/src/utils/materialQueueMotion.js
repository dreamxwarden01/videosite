const EASE = 'cubic-bezier(.2,.7,.3,1)';
export const reducedQueueMotion = () => typeof window === 'undefined'
  || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createQueueMotion(reduced = reducedQueueMotion) {
  const jobs = new Set();
  function animate(node, frames, duration, cleanup = () => {}) {
    if (reduced() || typeof node.animate !== 'function') { cleanup(); return; }
    const animation = node.animate(frames, { duration, easing: EASE, fill: 'both' });
    let settled = false;
    const job = { node, finished: animation.finished, finish() {
      if (settled) return;
      settled = true;
      animation.cancel();
      jobs.delete(job);
      cleanup();
    } };
    jobs.add(job);
    animation.finished.then(job.finish, job.finish);
  }
  function stop(node) {
    for (const job of [...jobs]) if (!node || job.node === node) job.finish();
  }
  return { animate, stop, settled: () => Promise.allSettled([...jobs].map(job => job.finished)) };
}

export function captureMaterialQueue(body, bar) {
  const groups = new Map();
  for (const node of body.querySelectorAll('[data-material-group]')) {
    groups.set(node.dataset.materialGroup, { clone: node.cloneNode(true), rows: [...node.querySelectorAll('[data-material-id]')]
      .map(row => ({ id: row.dataset.materialId, clone: row.cloneNode(true), rect: row.getBoundingClientRect() })) });
  }
  const empty = body.querySelector('[data-material-empty]');
  return { groups, empty: empty?.cloneNode(true), barVisible: !!bar && !bar.hidden, barClone: bar?.cloneNode(true) };
}

function inertClone(node) {
  node.inert = true;
  node.setAttribute('aria-hidden', 'true');
  node.style.pointerEvents = 'none';
  node.dataset.materialExiting = 'true';
  for (const element of [node, ...node.querySelectorAll('[id], [data-material-focus]')]) {
    element.removeAttribute('id'); element.removeAttribute('data-material-focus');
  }
  return node;
}

function boxFrames(node, leaving) {
  const css = getComputedStyle(node), height = node.getBoundingClientRect().height;
  const full = { height: `${height}px`, minHeight: '0px', paddingTop: css.paddingTop, paddingBottom: css.paddingBottom,
    marginTop: css.marginTop, marginBottom: css.marginBottom, borderTopWidth: css.borderTopWidth,
    borderBottomWidth: css.borderBottomWidth, opacity: 1, transform: 'translateY(0) scale(1)', overflow: 'hidden' };
  const zero = { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', marginTop: '0px',
    marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px', opacity: 0,
    transform: leaving ? 'translateY(-3px) scale(.96)' : 'translateY(-5px) scale(.985)', overflow: 'hidden' };
  return leaving ? [full, zero] : [zero, full];
}

export function animateMaterialQueue(before, kind, body, bar, motion) {
  const groups = new Map([...body.querySelectorAll('[data-material-group]')].map(node => [node.dataset.materialGroup, node]));
  if (kind === 'sort') {
    for (const [key, old] of before.groups) {
      const group = groups.get(key);
      if (!group) continue;
      const prior = new Map(old.rows.map(row => [row.id, row.rect]));
      for (const node of group.querySelectorAll('[data-material-id]')) {
        const first = prior.get(node.dataset.materialId), last = node.getBoundingClientRect();
        if (!first) continue;
        const x = first.left - last.left, y = first.top - last.top;
        if (x || y) motion.animate(node, [{ transform: `translate(${x}px, ${y}px)` }, { transform: 'translate(0, 0)' }], 180);
      }
    }
    return;
  }
  const enter = node => motion.animate(node, boxFrames(node, false), 180);
  const leave = node => { inertClone(node); motion.animate(node, boxFrames(node, true), 180, () => node.remove()); };
  for (const [key, old] of before.groups) {
    const group = groups.get(key);
    if (!group) {
      const anchor = key === 'ready' ? groups.get('skipped') : null;
      body.insertBefore(old.clone, anchor || body.querySelector('[data-material-empty]') || null);
      leave(old.clone);
      continue;
    }
    const list = key === 'ready' ? group : group.querySelector('ul');
    const current = new Map([...list.children].map(node => [node.dataset.materialId, node]));
    const oldIds = new Set(old.rows.map(row => row.id));
    for (let i = 0; i < old.rows.length; i++) {
      const row = old.rows[i];
      if (current.has(row.id)) continue;
      const after = old.rows.slice(i + 1).find(next => current.has(next.id));
      list.insertBefore(row.clone, after ? current.get(after.id) : null);
      leave(row.clone);
    }
    for (const [id, node] of current) if (!oldIds.has(id)) enter(node);
  }
  for (const [key, group] of groups) if (!before.groups.has(key)) enter(group);
  const empty = body.querySelector('[data-material-empty]');
  if (empty && !before.empty) enter(empty);
  if (before.empty && !empty) { body.insertBefore(before.empty, body.firstChild); leave(before.empty); }
  if (bar && !before.barVisible && !bar.hidden) enter(bar);
  if (bar && before.barVisible && bar.hidden && before.barClone) { bar.before(before.barClone); leave(before.barClone); }
}
