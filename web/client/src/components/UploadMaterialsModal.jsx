import { useState, useRef, useEffect, useLayoutEffect, useId } from 'react';
import { useToast } from '../context/ToastContext';
import { moduleTerm } from '../utils/moduleLabel';
import { compareMaterialModules } from '../utils/materialOrder';
import { materialModuleError, materialUploadFinished, revealInvalidMaterial } from '../utils/materialUploadFeedback';
import { reducedQueueMotion } from '../utils/materialQueueMotion';
import { appendMaterialFiles, materialReadyRows, setMaterialReadyOrder, moveMaterialRow,
  validMaterialModule, materialUploadCounts, materialUploadProgress, MAX_MODULE_CHARS } from '../utils/materialUploadDraft';
import useFullWindowDrop from '../hooks/useFullWindowDrop';
import useMaterialQueueMotion from '../hooks/useMaterialQueueMotion';
import useMaterialReorder from '../hooks/useMaterialReorder';
import DropVeil from './DropVeil';
import InlineFilenameEditor from './InlineFilenameEditor';
import FilenameWarningDialog from './FilenameWarningDialog';
import { MATERIAL_MAX_BYTES, isBlockedFile, createMaterialBatchController } from '../services/materialUploadService';
import './UploadMaterialsModal.css';

function Icon({ name, width = 1.8 }) {
  const paths = {
    close: <path d="m18 6-12 12M6 6l12 12" />,
    upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5M12 3v12" /></>,
    file: <><path d="M14 3v4a1 1 0 0 0 1 1h4M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2zM9 13h6M9 17h4" /></>,
    plus: <path d="M12 5v14M5 12h14" />,
    check: <path d="m5 12 4 4L19 6" />,
    retry: <><path d="M21 12a9 9 0 1 1-3-6.7" /><path d="M21 4v5h-5" /></>,
    alert: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 17h.01" /></>,
    lock: <><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></>,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
const Grip = () => <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">{[4, 8, 12].flatMap(y => [6, 10].map(x => <circle key={`${x}:${y}`} cx={x} cy={y} r="1" />))}</svg>;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
function fileSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB']; let index = 0, value = bytes;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${value < 10 && index ? value.toFixed(1) : Math.round(value)} ${units[index]}`;
}
function FileIcon({ filename }) {
  const ext = filename.split('.').pop()?.toUpperCase();
  const type = { PDF: 'pdf', DOC: 'doc', DOCX: 'doc', ZIP: 'zip', CSV: 'csv' }[ext] || 'gen';
  return <span className={`vs-cv-fico fico-${type}`}><Icon name="file" width={1.6} /></span>;
}
const ROW_STATUSES = new Set(['queued', 'preparing', 'uploading', 'finishing', 'checking', 'done', 'error', 'cancelled']);
const PHASES = new Set(['stage', 'preparing', 'upload', 'cancelling', 'settled', 'success']);
const INITIAL_BATCH = { busy: false, reservationPending: false, uncertain: false, prepared: false, canClose: true };

export default function UploadMaterialsModal({ courseId, moduleLabel, onClose, onUploaded }) {
  const { showToast } = useToast();
  const term = moduleTerm(moduleLabel), titleId = useId(), dragHelpId = useId(), bulkId = useId();
  const modalRef = useRef(null), bodyRef = useRef(null), barRef = useRef(null), inputRef = useRef(null);
  const controllerRef = useRef(null), idRef = useRef(0), runRef = useRef(0), mountedRef = useRef(true), closingRef = useRef(false);
  const announcementTimer = useRef(null), initialCourse = useRef(String(courseId));
  const [rows, setRows] = useState([]), rowsRef = useRef(rows); rowsRef.current = rows;
  const [phase, setPhase] = useState('stage'), phaseRef = useRef(phase); phaseRef.current = phase;
  const [batch, setBatch] = useState(INITIAL_BATCH), batchRef = useRef(batch); batchRef.current = batch;
  const [bulkModule, setBulkModule] = useState('');
  const [attemptedModuleIds, setAttemptedModuleIds] = useState(() => new Set());
  const [notice, setNotice] = useState(null);
  const [filenameWarning, setFilenameWarning] = useState(null), filenameWarningRef = useRef(null);
  const [announcement, setAnnouncement] = useState('');
  const ready = materialReadyRows(rows), skipped = rows.filter(row => row.blocked), counts = materialUploadCounts(rows);
  const stage = phase === 'stage', busy = !!batch.busy, uncertain = !!batch.uncertain;
  const canClose = batch.canClose !== false && !busy;
  const motion = useMaterialQueueMotion({ bodyRef, barRef, rows, phase });
  const reorder = useMaterialReorder({ bodyRef, phase, motion, onOrder: commitDragOrder, announce });

  function announce(text) {
    clearTimeout(announcementTimer.current);
    setAnnouncement('');
    announcementTimer.current = setTimeout(() => {
      if (mountedRef.current && !closingRef.current) setAnnouncement(text);
    }, 30);
  }
  function replaceRows(next) { rowsRef.current = next; setRows(next); }
  function changeDraft(next, kind, focus, ensureVisible = false) {
    if (phaseRef.current !== 'stage' || next === rowsRef.current) return;
    reorder.cancel(); motion.capture(kind);
    if (focus) motion.focusAfter(focus, ensureVisible);
    replaceRows(next);
  }
  function commitDragOrder(ids, id, top) {
    if (phaseRef.current !== 'stage') return;
    const next = setMaterialReadyOrder(rowsRef.current, ids);
    motion.stop(); motion.releaseAfter(id, top); motion.focusAfter(`h:${id}`);
    replaceRows(next);
    const row = next.find(value => value.id === id);
    if (row) announce(`${row.filename} moved to position ${ids.indexOf(id) + 1} of ${ids.length}.`);
  }
  function refuseFiles() {
    const text = 'Finish this batch before adding more files.';
    setNotice({ kind: 'warn', text }); announce(text);
  }
  function addFiles(files, details = {}) {
    if (closingRef.current || filenameWarningRef.current) return;
    if (phaseRef.current !== 'stage') { refuseFiles(); return; }
    const result = appendMaterialFiles(rowsRef.current, files, { moduleNumber: bulkModule,
      maxBytes: MATERIAL_MAX_BYTES, isBlocked: isBlockedFile, makeId: () => `f${idRef.current++}` });
    if (result.overflow) {
      const text = `Up to 50 files per batch. You can add ${result.remaining} more. This selection wasn’t added.`;
      motion.stop(); setNotice({ kind: 'error', text }); announce(text); return;
    }
    const parts = [];
    if (details.folders) parts.push(`Skipped ${plural(details.folders, 'folder')} — open the folder and select its files.`);
    if (details.unknown) parts.push(`Couldn’t check ${plural(details.unknown, 'item')}. Use Add files instead.`);
    if (result.duplicates) parts.push(`${plural(result.duplicates, 'duplicate')} ignored.`);
    setNotice(parts.length ? { kind: details.folders || details.unknown ? 'warn' : 'info', text: parts.join(' ') } : null);
    changeDraft(result.rows, 'items', rowsRef.current.length === 0 && result.added ? 'add' : null);
    announce([result.added ? `Added ${plural(result.added, 'file')}.` : '', ...parts].filter(Boolean).join(' '));
  }
  const { dragActive, refusing, checkingFiles } = useFullWindowDrop({
    enabled: !filenameWarning, multiple: true, refuse: !stage, onFiles: addFiles, inspectDirectories: true, onRefused: refuseFiles,
  });
  const canUpload = stage && !checkingFiles && ready.length > 0;
  function removeRow(id) {
    if (phaseRef.current !== 'stage') return;
    const visible = [...materialReadyRows(rowsRef.current), ...rowsRef.current.filter(row => row.blocked)];
    const index = visible.findIndex(row => row.id === id), row = visible[index];
    if (!row) return;
    const rest = visible.filter(value => value.id !== id), nextFocus = rest[index] || rest[index - 1];
    changeDraft(rowsRef.current.filter(value => value.id !== id), 'items', nextFocus ? `x:${nextFocus.id}` : 'picker');
    announce(`Removed ${row.filename}.`);
  }
  function clearSkipped() {
    changeDraft(materialReadyRows(rowsRef.current), 'items', ready.length ? 'add' : 'picker');
    announce('Cleared skipped files.');
  }
  function setFilename(id, filename) {
    if (phaseRef.current !== 'stage' || filenameWarningRef.current) return;
    reorder.cancel();
    replaceRows(rowsRef.current.map(row => row.id === id ? { ...row, filename } : row));
  }
  function warnFilename(message, input) {
    const warning = { message, input };
    filenameWarningRef.current = warning; setFilenameWarning(warning);
  }
  function closeFilenameWarning() {
    const input = filenameWarningRef.current?.input;
    filenameWarningRef.current = null; setFilenameWarning(null);
    requestAnimationFrame(() => { if (input?.isConnected) input.focus({ preventScroll: true }); });
  }
  function setModule(id, value) {
    if (phaseRef.current !== 'stage') return;
    reorder.cancel();
    replaceRows(rowsRef.current.map(row => row.id === id ? { ...row, moduleNumber: value } : row));
  }
  function applyBulk(value) {
    if (phaseRef.current !== 'stage') return;
    reorder.cancel(); setBulkModule(value);
    replaceRows(rowsRef.current.map(row => row.blocked ? row : { ...row, moduleNumber: value }));
  }
  function moveKey(event, id) {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || phaseRef.current !== 'stage') return;
    event.preventDefault();
    const list = materialReadyRows(rowsRef.current), from = list.findIndex(row => row.id === id);
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : from + (event.key === 'ArrowUp' ? -1 : 1);
    const next = moveMaterialRow(rowsRef.current, id, target);
    if (next === rowsRef.current) return;
    changeDraft(next, 'sort', `h:${id}`, true);
    announce(`${list[from].filename} moved to position ${materialReadyRows(next).findIndex(row => row.id === id) + 1} of ${list.length}.`);
  }
  function sortRows(kind) {
    if (phaseRef.current !== 'stage') return;
    const sorted = materialReadyRows(rowsRef.current).map((row, index) => ({ row, index })).sort((a, b) =>
      (kind === 'name' ? a.row.filename.localeCompare(b.row.filename, undefined, { numeric: true, sensitivity: 'base' })
        : compareMaterialModules(a.row.moduleNumber, b.row.moduleNumber)) || a.index - b.index);
    changeDraft(setMaterialReadyOrder(rowsRef.current, sorted.map(value => value.row.id)), 'sort');
    announce(kind === 'name' ? 'Sorted by file name, A to Z.' : `Grouped by ${term.toLowerCase()} number. Order within each is kept.`);
  }

  function actionFailure() {
    if (!mountedRef.current || closingRef.current) return;
    const next = { ...batchRef.current, busy: false, uncertain: true, canClose: true };
    batchRef.current = next; setBatch(next); phaseRef.current = 'settled'; setPhase('settled');
    setNotice({ kind: 'warn', text: 'Couldn’t confirm the update. Check status or close and refresh the list.' });
  }
  function invoke(name, ...args) {
    try { Promise.resolve(controllerRef.current?.[name](...args)).catch(actionFailure); }
    catch { actionFailure(); }
  }
  function startUpload() {
    if (!canUpload || phaseRef.current !== 'stage' || filenameWarningRef.current) return;
    const draft = materialReadyRows(rowsRef.current);
    if (draft.some(row => !validMaterialModule(row.moduleNumber))) {
      reorder.cancel(); motion.stop();
      setAttemptedModuleIds(new Set(draft.map(row => row.id)));
      return;
    }
    reorder.cancel(); motion.stop(); setNotice(null);
    controllerRef.current?.dispose();
    const run = ++runRef.current;
    const items = materialReadyRows(rowsRef.current).map((row, index) => ({ id: row.id, file: row.file, filename: row.filename,
      moduleNumber: row.moduleNumber.trim(), index }));
    phaseRef.current = 'preparing'; setPhase('preparing');
    const starting = { ...INITIAL_BATCH, busy: true, canClose: false };
    batchRef.current = starting; setBatch(starting);
    motion.focusAfter('status');
    try {
      controllerRef.current = createMaterialBatchController(courseId, items, {
        onUpdate(id, patch) {
          if (!mountedRef.current || closingRef.current || runRef.current !== run) return;
          if (!patch || typeof patch !== 'object') return;
          const safe = {};
          if (ROW_STATUSES.has(patch.status)) safe.status = patch.status;
          if (typeof patch.pct === 'number' && Number.isFinite(patch.pct)) safe.pct = Math.max(0, Math.min(100, patch.pct));
          for (const key of ['error', 'materialId', 'canRetry']) if (Object.hasOwn(patch, key)) safe[key] = patch[key];
          replaceRows(rowsRef.current.map(row => row.id === id ? { ...row, ...safe } : row));
        },
        onBatch(next) {
          if (!mountedRef.current || closingRef.current || runRef.current !== run) return;
          const state = { ...batchRef.current, ...next };
          batchRef.current = state; setBatch(state);
          // Retry eligibility also depends on other rows and batch-level checks.
          // Refresh it from the aggregate snapshot when that boundary changes.
          if (Array.isArray(next.items)) {
            const eligibility = new Map(next.items.map(item => [item.id, !!item.canRetry]));
            let changed = false;
            const refreshed = rowsRef.current.map(row => {
              if (!eligibility.has(row.id) || row.canRetry === eligibility.get(row.id)) return row;
              changed = true; return { ...row, canRetry: eligibility.get(row.id) };
            });
            if (changed) replaceRows(refreshed);
          }
          if (PHASES.has(next.phase)) { phaseRef.current = next.phase; setPhase(next.phase); }
          if (next.phase === 'stage' && next.canEditDraft && next.error) setNotice({ kind: 'error', text: next.error });
        },
      });
      invoke('start');
    } catch { actionFailure(); }
  }
  function retryRows(status, id = null) {
    const eligible = rowsRef.current.filter(row => row.status === status && row.canRetry && (!id || row.id === id));
    for (const row of eligible) invoke('retry', row.id);
  }
  function handleClose() {
    if (filenameWarningRef.current || closingRef.current || batchRef.current.busy || batchRef.current.canClose === false || reorder.isDragging()) return;
    closingRef.current = true;
    const refresh = batchRef.current.prepared || batchRef.current.uncertain || rowsRef.current.some(row => row.status === 'done');
    controllerRef.current?.dispose();
    if (counts.done && !uncertain) showToast(`${plural(counts.done, 'material')} uploaded.`, counts.done === counts.total ? 'success' : undefined);
    if (refresh) onUploaded(); else onClose();
  }

  const latestClose = useRef(handleClose); latestClose.current = handleClose;
  const finished = materialUploadFinished(phase, batch, counts);
  useLayoutEffect(() => {
    if (phaseRef.current === 'stage') revealInvalidMaterial(bodyRef.current, { reducedMotion: reducedQueueMotion() });
  }, [attemptedModuleIds]);
  useLayoutEffect(() => {
    // Full-success confirmation is paused while the feedback design is revised.
    // Close before paint; partial, failed and uncertain batches remain open.
    if (finished) latestClose.current();
  }, [finished]);
  useEffect(() => {
    mountedRef.current = true;
    closingRef.current = false;
    const previous = document.activeElement;
    const frame = requestAnimationFrame(() => modalRef.current?.querySelector('[data-material-focus="picker"]')?.focus());
    const keys = event => {
      if (event.defaultPrevented || filenameWarningRef.current) return;
      if (event.key === 'Escape') { event.preventDefault(); latestClose.current(); return; }
      if (event.key !== 'Tab' || !modalRef.current) return;
      const nodes = [...modalRef.current.querySelectorAll('button:not(:disabled),input:not(:disabled):not([type="hidden"]),[tabindex="0"]')]
        .filter(node => !node.hidden && !node.closest('[inert],[aria-hidden="true"]') && node.getClientRects().length);
      if (!nodes.length) { event.preventDefault(); modalRef.current.focus(); return; }
      const first = nodes[0], last = nodes[nodes.length - 1], active = document.activeElement;
      if (!modalRef.current.contains(active) || (!event.shiftKey && active === last) || (event.shiftKey && active === first)) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', keys);
    return () => {
      mountedRef.current = false; closingRef.current = true; ++runRef.current;
      cancelAnimationFrame(frame); clearTimeout(announcementTimer.current);
      window.removeEventListener('keydown', keys); controllerRef.current?.dispose();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  useLayoutEffect(() => {
    if (String(courseId) !== initialCourse.current) {
      controllerRef.current?.dispose(); closingRef.current = true; onClose();
    }
  }, [courseId, onClose]);
  useEffect(() => {
    if (!busy && !uncertain) return undefined;
    const leaving = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', leaving);
    return () => window.removeEventListener('beforeunload', leaving);
  }, [busy, uncertain]);

  const missingModules = ready.filter(row => materialModuleError(row, attemptedModuleIds, validMaterialModule)).length;
  const progress = materialUploadProgress(rows);
  const statusText = phase === 'preparing' ? 'Preparing upload…' : phase === 'cancelling' ? 'Stopping…'
    : phase === 'success' ? `All ${counts.total} uploaded` : `${counts.done} of ${counts.total} uploaded`;
  const effectiveNotice = uncertain ? { kind: 'warn', text: 'Some uploads couldn’t be confirmed. Check their status or close and refresh the list.' }
    : notice || (batch.error ? { kind: 'error', text: batch.error } : batch.notice ? { kind: 'info', text: batch.notice } : null);
  const dismissNotice = () => {
    if (phaseRef.current === 'stage' && notice?.text === batchRef.current.error) {
      const next = { ...batchRef.current, error: null }; batchRef.current = next; setBatch(next);
    }
    setNotice(null);
  };
  const openPicker = () => { if (phaseRef.current === 'stage' && !checkingFiles) inputRef.current?.click(); };
  const isRetryable = row => !uncertain && row.canRetry && ((row.status === 'error' && ['upload', 'settled'].includes(phase))
    || (row.status === 'cancelled' && !busy));

  function stageRow(row, index) {
    const invalid = materialModuleError(row, attemptedModuleIds, validMaterialModule);
    return <li key={row.id} data-material-id={row.id} className="vs-fl-row materials-row is-stage">
      <button type="button" className="materials-grip" data-material-focus={`h:${row.id}`} aria-label={`Reorder ${row.filename}, position ${index + 1} of ${ready.length}`}
        aria-describedby={dragHelpId} onPointerDown={event => reorder.begin(event, row.id)} onKeyDown={event => moveKey(event, row.id)} title="Drag to reorder, or use arrow keys"><Grip /></button>
      <FileIcon filename={row.filename} />
      <div className="vs-fl-mn"><InlineFilenameEditor filename={row.filename} focusKey={`n:${row.id}`} onSave={filename => setFilename(row.id, filename)} onInvalid={warnFilename} /><p className="vs-fl-s">{fileSize(row.file.size)}</p></div>
      <div className="materials-controls"><div className="vs-fl-mod"><input type="text" className={`vs-input${invalid ? ' materials-input-error' : ''}`} value={row.moduleNumber} aria-invalid={invalid || undefined}
        onChange={event => setModule(row.id, event.target.value)} maxLength={MAX_MODULE_CHARS} placeholder="#" autoComplete="off" aria-label={`${term} number for ${row.filename}`} data-material-focus={`m:${row.id}`} /></div></div>
      <button type="button" className="vs-fl-x" onClick={() => removeRow(row.id)} aria-label={`Remove ${row.filename}`} data-material-focus={`x:${row.id}`}><Icon name="close" /></button>
    </li>;
  }
  function uploadRow(row, index) {
    const failed = row.status === 'error', cancelled = row.status === 'cancelled';
    const labels = { queued: 'Queued', preparing: 'Starting…', uploading: `${Math.floor(row.pct || 0)}%`, finishing: 'Finishing…', checking: 'Checking…', done: 'Uploaded', error: 'Failed', cancelled: 'Cancelled' };
    return <li key={row.id} data-material-id={row.id} className={`vs-fl-row materials-row is-locked${failed ? ' is-error' : ''}`} tabIndex={-1} data-material-focus={`li:${row.id}`}>
      <span className="materials-position" aria-hidden="true">{index + 1}</span><FileIcon filename={row.filename} />
      <div className="vs-fl-mn"><p className="vs-fl-t" title={row.filename}><span className="materials-sr">{index + 1}. </span>{row.filename}</p>
        <div className="materials-sub">{failed ? <p className="vs-fl-s err" title={row.error || 'Upload failed.'}>{row.error || 'Upload failed.'}</p>
          : cancelled ? <p className="vs-fl-s">Cancelled — not uploaded</p>
            : <div className="vs-progress"><div className={`vs-progress-fill${row.status === 'done' ? ' done' : row.status === 'checking' ? ' materials-pending' : ''}`} style={{ width: `${row.status === 'done' ? 100 : row.pct || 0}%` }} /></div>}</div>
      </div>
      <span className="materials-module-tag" title={`${term} ${row.moduleNumber}`}>{term} {row.moduleNumber}</span>
      <span className={`materials-status${row.status === 'done' ? ' is-ok' : ''}`}>
        {isRetryable(row) ? <button type="button" className="materials-retry" onClick={() => retryRows(row.status, row.id)} aria-label={`Retry ${row.filename}`}><Icon name="retry" />Retry</button>
          : <>{row.status === 'done' && <Icon name="check" width={2.4} />}{labels[row.status] || 'Queued'}</>}
      </span>
    </li>;
  }

  // Keep the success-rendering branches below for a future feedback redesign.
  // This guard and the layout-effect close currently bypass that confirmation.
  if (finished) return null;

  return <div className="vs-scrim vs-material-upload">
    <DropVeil active={dragActive} refusing={refusing}
      title={refusing ? busy ? 'Upload in progress' : 'Finish this batch first' : rows.length ? 'Drop to add more files' : 'Drop the files anywhere'}
      hint={refusing ? 'Retry or choose Done before adding more files.' : 'Files only — folders are skipped. Up to 100 MB each.'} />
    <section className="vs-modal vs-modal-wide" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={modalRef} inert={!!filenameWarning}
      onClickCapture={event => { if (filenameWarningRef.current) { event.preventDefault(); event.stopPropagation(); } }}>
      <header className="vs-modal-head"><h3 className="vs-modal-title" id={titleId}>Upload materials</h3><div className="materials-head-actions">
        <button type="button" className="vs-btn vs-btn-sm" hidden={!stage || !rows.length} onClick={openPicker} disabled={checkingFiles} data-material-focus="add"><Icon name="plus" />Add files</button>
        <button type="button" className="vs-modal-x" onClick={handleClose} disabled={!canClose} aria-label="Close upload window"><Icon name="close" /></button>
      </div></header>
      <div className="materials-bar" ref={barRef} hidden={stage && !rows.length}>
        {stage ? <><div className="materials-bar-line"><div className="materials-bulk"><label className="vs-label" htmlFor={bulkId}>{term} for all</label>
          <input id={bulkId} type="text" className="vs-input" value={bulkModule} onChange={event => applyBulk(event.target.value)} maxLength={MAX_MODULE_CHARS} autoComplete="off" /></div>
          <div className="materials-sort">Sort: <button type="button" onClick={() => sortRows('name')}>A–Z</button><button type="button" onClick={() => sortRows('module')}>By {term.toLowerCase()}</button></div></div>
          <p className="materials-scope">Order applies within each {term.toLowerCase()} — {term.toLowerCase()}s still list by number.</p>
          <p className="materials-sr" id={dragHelpId}>Drag the handle, or use Up and Down to move a file. Home and End move it to the first or last position.</p></>
          : <><div className="materials-progress-line"><span role="status" tabIndex={-1} data-material-focus="status">{statusText}</span><span><Icon name="lock" />Order locked</span></div>
            <div className="vs-progress" role="progressbar" aria-label="Overall progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}><div className={`vs-progress-fill${phase === 'success' ? ' done' : ''}`} style={{ width: `${progress}%` }} /></div></>}
      </div>
      <div className="vs-modal-body" ref={bodyRef}>
        {effectiveNotice && <div className={`materials-notice ${effectiveNotice.kind}`} role={effectiveNotice.kind === 'error' ? 'alert' : undefined}><Icon name="alert" /><p>{effectiveNotice.text}</p>
          {notice && !uncertain && <button type="button" className="vs-fl-x" onClick={dismissNotice} aria-label="Dismiss message"><Icon name="close" /></button>}</div>}
        {stage && !rows.length ? <button type="button" className="vs-dropzone materials-dropzone" data-material-empty data-material-focus="picker" onClick={openPicker} disabled={checkingFiles}>
          <span className="vs-dropzone-ico"><Icon name="upload" width={1.6} /></span><span className="vs-dropzone-t">Drop files here</span>
          <span className="vs-dropzone-h">or click to browse — up to 100 MB each, 50 per batch. Folders aren’t supported.</span></button>
          : stage ? <>{ready.length > 0 && <ul className="vs-filelist materials-list" data-material-group="ready" aria-label="Files to upload, in order">{ready.map(stageRow)}</ul>}
            {skipped.length > 0 && <section className="materials-skipped" data-material-group="skipped" aria-label="Files that won’t be uploaded"><div className="materials-skipped-head"><span>Won’t be uploaded ({skipped.length})</span><button type="button" onClick={clearSkipped}>Clear</button></div>
              <ul className="vs-filelist">{skipped.map(row => <li key={row.id} data-material-id={row.id} className="vs-fl-row bad"><FileIcon filename={row.filename} /><div className="vs-fl-mn"><p className="vs-fl-t" title={row.filename}>{row.filename}</p><p className="vs-fl-s err">{row.blocked}</p></div><button type="button" className="vs-fl-x" onClick={() => removeRow(row.id)} aria-label={`Remove ${row.filename}`} data-material-focus={`x:${row.id}`}><Icon name="close" /></button></li>)}</ul></section>}</>
            : <ul className="vs-filelist materials-list" aria-label="Upload progress, in saved order">{ready.map(uploadRow)}</ul>}
      </div>
      <footer className="vs-modal-foot">
        {stage ? <><span className={`vs-modal-note${missingModules ? ' materials-note-error' : ''}`} role={missingModules ? 'alert' : undefined}>{checkingFiles ? 'Checking dropped items…' : missingModules ? `${plural(missingModules, 'file')} ${missingModules === 1 ? 'needs' : 'need'} a valid ${term.toLowerCase()} number` : [ready.length ? plural(ready.length, 'file') : '', skipped.length ? `${skipped.length} skipped` : ''].filter(Boolean).join(' · ')}</span><button type="button" className="vs-btn" onClick={handleClose}>Cancel</button>{rows.length > 0 && <button type="button" className="vs-btn vs-btn-primary" onClick={startUpload} disabled={!canUpload}>Upload {plural(ready.length, 'file')}</button>}</>
          : busy ? <><span className="vs-modal-note">{phase === 'cancelling' ? 'Stopping — files already saved are kept' : phase === 'preparing' ? 'Preparing…' : `${counts.done} of ${counts.total} uploaded`}</span><button type="button" className="vs-btn" onClick={() => invoke('cancel')} disabled={phase === 'cancelling'}>{phase === 'cancelling' ? 'Cancelling…' : 'Cancel remaining'}</button><button type="button" className="vs-btn vs-btn-primary" disabled>Uploading…</button></>
            : <><span className="vs-modal-note">{phase === 'success' ? `All ${counts.total} uploaded` : [`${counts.done} uploaded`, counts.error ? `${counts.error} failed` : '', counts.cancelled ? `${counts.cancelled} cancelled` : '', counts.checking ? `${counts.checking} awaiting confirmation` : ''].filter(Boolean).join(' · ')}</span>
              {uncertain && <button type="button" className="vs-btn" onClick={() => invoke('check')}>Check status</button>}
              {rows.some(row => row.status === 'error' && row.canRetry) && <button type="button" className="vs-btn" onClick={() => retryRows('error')}>Retry failed ({rows.filter(row => row.status === 'error' && row.canRetry).length})</button>}
              {rows.some(row => row.status === 'cancelled' && row.canRetry) && <button type="button" className="vs-btn" onClick={() => retryRows('cancelled')}>Retry cancelled ({rows.filter(row => row.status === 'cancelled' && row.canRetry).length})</button>}
              <button type="button" className="vs-btn vs-btn-primary" onClick={handleClose} disabled={!canClose}>{uncertain ? 'Close' : 'Done'}</button></>}
      </footer>
      <span className="materials-sr" aria-live="polite" aria-atomic="true">{announcement}</span>
    </section>
    {filenameWarning && <FilenameWarningDialog message={filenameWarning.message} onClose={closeFilenameWarning} />}
    <input type="file" ref={inputRef} multiple hidden onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }} />
  </div>;
}
