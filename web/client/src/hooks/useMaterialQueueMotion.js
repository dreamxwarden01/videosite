import { useEffect, useLayoutEffect, useRef } from 'react';
import { animateMaterialQueue, captureMaterialQueue, createQueueMotion, reducedQueueMotion } from '../utils/materialQueueMotion';

export default function useMaterialQueueMotion({ bodyRef, barRef, rows, phase }) {
  const motion = useRef(null);
  if (!motion.current) motion.current = createQueueMotion();
  const pending = useRef(null);
  const focus = useRef(null);
  const release = useRef(null);
  const stop = () => { pending.current = null; release.current = null; motion.current.stop(); };
  const capture = (kind) => {
    stop();
    if (phase === 'stage' && bodyRef.current && !reducedQueueMotion()) {
      pending.current = { kind, layout: captureMaterialQueue(bodyRef.current, barRef.current) };
    }
  };
  const restoreFocus = () => {
    const desired = focus.current;
    focus.current = null;
    if (!desired || !bodyRef.current) return;
    const dialog = bodyRef.current.closest('[role="dialog"]');
    const node = dialog?.querySelector(`[data-material-focus="${CSS.escape(desired.key)}"]`);
    if (!node || node.disabled || node.closest('[inert]')) return;
    node.focus({ preventScroll: true });
    if (desired.ensureVisible) motion.current.settled().then(() => {
      if (node.isConnected && document.activeElement === node) node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  };
  const settleRelease = (id, visualTop) => {
    const node = bodyRef.current?.querySelector(`[data-material-id="${CSS.escape(id)}"]`);
    if (!node) return;
    const delta = visualTop - node.getBoundingClientRect().top;
    if (!delta || reducedQueueMotion()) return;
    node.style.zIndex = '3';
    motion.current.animate(node, [{ transform: `translateY(${delta}px)` }, { transform: 'translateY(0)' }], 120,
      () => { if (!node.classList.contains('is-dragging')) node.style.zIndex = ''; });
  };

  useLayoutEffect(() => {
    const before = pending.current;
    pending.current = null;
    if (before && phase === 'stage' && bodyRef.current) {
      animateMaterialQueue(before.layout, before.kind, bodyRef.current, barRef.current, motion.current);
    }
    const dropped = release.current;
    release.current = null;
    if (dropped && phase === 'stage') settleRelease(dropped.id, dropped.top);
    restoreFocus();
  }, [rows, phase]);

  useEffect(() => {
    const body = bodyRef.current;
    let width = body?.getBoundingClientRect().width;
    const observer = typeof ResizeObserver === 'function' && body ? new ResizeObserver(() => {
      const next = body.getBoundingClientRect().width;
      if (width !== next) { width = next; stop(); }
    }) : null;
    if (observer && body) observer.observe(body);
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => { if (preference.matches) stop(); };
    preference.addEventListener?.('change', changed);
    return () => { observer?.disconnect(); preference.removeEventListener?.('change', changed); stop(); };
  }, []);

  return {
    capture, stop, animate: (...args) => motion.current.animate(...args), stopNode: node => motion.current.stop(node),
    focusAfter: (key, ensureVisible = false) => { focus.current = { key, ensureVisible }; },
    releaseAfter: (id, top) => { release.current = { id, top }; }, settleRelease,
    restoreFocus,
  };
}
