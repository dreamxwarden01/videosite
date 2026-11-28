import { useEffect, useRef } from 'react';
import { reducedQueueMotion } from '../utils/materialQueueMotion';

// Preview order is DOM-only while the pointer is captured. Before React gets
// a new order, restore its original DOM order and release capture; React then
// performs the keyed commit itself. Other structural actions cancel this preview.
export default function useMaterialReorder({ bodyRef, phase, motion, onOrder, announce }) {
  const current = useRef(null);
  const latest = useRef({ bodyRef, phase, motion, onOrder, announce });
  latest.current = { bodyRef, phase, motion, onOrder, announce };

  const cleanup = () => {
    const drag = current.current;
    if (!drag) return null;
    current.current = null;
    window.removeEventListener('pointermove', drag.move);
    window.removeEventListener('pointerup', drag.end);
    window.removeEventListener('pointercancel', drag.cancel);
    window.removeEventListener('keydown', drag.key, true);
    drag.handle.removeEventListener('lostpointercapture', drag.cancel);
    cancelAnimationFrame(drag.raf);
    try { drag.handle.releasePointerCapture(drag.pid); } catch { /* Already released. */ }
    for (const node of drag.list.children) {
      latest.current.motion.stopNode(node);
      node.style.transform = ''; node.style.zIndex = '';
    }
    drag.row.classList.remove('is-dragging');
    drag.list.classList.remove('is-sorting');
    document.body.classList.remove('vs-materials-grabbing');
    if (drag.list.isConnected) {
      const nodes = new Map([...drag.list.children].map(node => [node.dataset.materialId, node]));
      for (const id of drag.original) { const node = nodes.get(id); if (node) drag.list.appendChild(node); }
    }
    return drag;
  };
  const cancel = (announceCancellation = false) => {
    const drag = cleanup();
    if (drag && announceCancellation) {
      drag.handle.focus({ preventScroll: true });
      drag.handle.scrollIntoView({ block: 'nearest' });
      latest.current.announce('Reorder cancelled.');
    }
  };

  const begin = (event, id) => {
    if (latest.current.phase !== 'stage' || current.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    latest.current.motion.stop();
    const handle = event.currentTarget, row = handle.closest('[data-material-id]');
    const list = row?.parentElement, body = latest.current.bodyRef.current;
    if (!row || !list || !body) return;
    handle.focus({ preventScroll: true });
    const rect = row.getBoundingClientRect();
    const drag = { id, row, list, body, handle, pid: event.pointerId, y: event.clientY,
      grab: event.clientY - rect.top, lastY: row.offsetTop, original: [...list.children].map(node => node.dataset.materialId), raf: 0 };
    const flip = (node, move) => {
      const before = node.getBoundingClientRect().top;
      latest.current.motion.stopNode(node);
      move();
      const delta = before - node.getBoundingClientRect().top;
      if (delta && !reducedQueueMotion()) latest.current.motion.animate(node,
        [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], 120);
    };
    const layout = () => {
      if (current.current !== drag) return;
      const bounds = list.getBoundingClientRect(), height = row.offsetHeight;
      let y = drag.y - drag.grab - bounds.top - list.clientTop;
      y = Math.max(0, Math.min(list.clientHeight - height, y));
      const direction = Math.sign(y - drag.lastY);
      drag.lastY = y;
      for (let guard = 0; guard < 200; guard++) {
        const next = row.nextElementSibling, prev = row.previousElementSibling;
        if (direction > 0 && next && y + height > next.offsetTop + next.offsetHeight * 0.5) {
          flip(next, () => list.insertBefore(next, row)); continue;
        }
        if (direction < 0 && prev && y < prev.offsetTop + prev.offsetHeight * 0.5) {
          flip(prev, () => list.insertBefore(prev, row.nextSibling)); continue;
        }
        break;
      }
      row.style.transform = `translateY(${y - row.offsetTop}px)`;
    };
    const scroll = () => {
      if (current.current !== drag) return;
      const bounds = body.getBoundingClientRect(), edge = 40;
      let delta = 0;
      if (drag.y < bounds.top + edge) delta = -Math.ceil((bounds.top + edge - drag.y) / 4);
      else if (drag.y > bounds.bottom - edge) delta = Math.ceil((drag.y - (bounds.bottom - edge)) / 4);
      if (delta) { body.scrollTop += delta; layout(); }
      drag.raf = requestAnimationFrame(scroll);
    };
    drag.move = next => { if (next.pointerId === drag.pid) { drag.y = next.clientY; layout(); } };
    drag.end = next => {
      if (next.pointerId !== drag.pid || current.current !== drag) return;
      const top = row.getBoundingClientRect().top;
      const order = [...list.children].map(node => node.dataset.materialId);
      const changed = order.join() !== drag.original.join();
      cleanup();
      if (changed) latest.current.onOrder(order, id, top);
      else latest.current.motion.settleRelease(id, top);
    };
    drag.cancel = next => { if (next.pointerId == null || next.pointerId === drag.pid) cancel(true); };
    drag.key = key => {
      if (key.key !== 'Escape') return;
      key.preventDefault(); key.stopPropagation(); cancel(true);
    };
    current.current = drag;
    try { handle.setPointerCapture(event.pointerId); } catch { /* Window listeners still track the pointer. */ }
    row.classList.add('is-dragging'); list.classList.add('is-sorting');
    document.body.classList.add('vs-materials-grabbing');
    window.addEventListener('pointermove', drag.move);
    window.addEventListener('pointerup', drag.end);
    window.addEventListener('pointercancel', drag.cancel);
    window.addEventListener('keydown', drag.key, true);
    handle.addEventListener('lostpointercapture', drag.cancel);
    drag.raf = requestAnimationFrame(scroll);
  };

  useEffect(() => () => cleanup(), []);
  useEffect(() => { if (phase !== 'stage') cancel(); }, [phase]);
  return { begin, cancel, isDragging: () => !!current.current };
}
