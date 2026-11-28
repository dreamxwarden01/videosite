export const MAX_MATERIAL_FILES = 50;
export const MAX_MODULE_CHARS = 20;

const keyOf = file => JSON.stringify([file.name, file.size, file.lastModified]);
const control = /[\x00-\x1f\x7f]/;

export function materialFileIssue(file, { maxBytes, isBlocked }) {
  if (!Number.isSafeInteger(file.size) || file.size <= 0) return 'Empty files aren’t supported.';
  if (file.size > maxBytes) return 'Over the 100 MB limit.';
  if (!file.name?.trim() || [...file.name].length > 255 || /[\x00-\x1f\x7f/\\]/.test(file.name)) return 'This filename isn’t supported.';
  const dot = file.name.lastIndexOf('.');
  const extension = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (dot < 1 || !/^\.[a-z0-9]{1,20}$/.test(extension)) return 'File must have a supported extension.';
  if (isBlocked(file.name)) return 'Videos belong in the Videos tab.';
  const contentType = file.type || 'application/octet-stream';
  if (contentType.length > 100 || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(contentType)) return 'This file type isn’t supported.';
  return null;
}

export function validMaterialModule(value) {
  return typeof value === 'string' && value.trim().length > 0
    && [...value].length <= MAX_MODULE_CHARS && !control.test(value);
}

// A rejected addition leaves both the draft and stable item IDs untouched.
export function appendMaterialFiles(rows, files, { moduleNumber = '', makeId, ...validation }) {
  const seen = new Set(rows.map(row => keyOf(row.file)));
  const additions = [];
  let duplicates = 0;
  for (const file of files) {
    const key = keyOf(file);
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    additions.push(file);
    if (rows.length + additions.length > MAX_MATERIAL_FILES) {
      return { rows, added: 0, duplicates, overflow: true, remaining: MAX_MATERIAL_FILES - rows.length };
    }
  }
  const created = additions.map(file => {
    const blocked = materialFileIssue(file, validation);
    return { id: makeId(), file, blocked, moduleNumber: blocked ? '' : moduleNumber,
      status: null, pct: 0, error: null, materialId: null, canRetry: false };
  });
  return { rows: created.length ? rows.concat(created) : rows, added: created.length, duplicates,
    overflow: false, remaining: MAX_MATERIAL_FILES - rows.length - created.length };
}

export function materialReadyRows(rows) { return rows.filter(row => !row.blocked); }

export function setMaterialReadyOrder(rows, ids) {
  const ready = materialReadyRows(rows);
  if (ids.length !== ready.length || new Set(ids).size !== ids.length) return rows;
  const byId = new Map(ready.map(row => [row.id, row]));
  if (ids.some(id => !byId.has(id))) return rows;
  return ids.map(id => byId.get(id)).concat(rows.filter(row => row.blocked));
}

export function moveMaterialRow(rows, id, to) {
  const ready = materialReadyRows(rows);
  const from = ready.findIndex(row => row.id === id);
  if (from < 0) return rows;
  const target = Math.max(0, Math.min(ready.length - 1, to));
  if (target === from) return rows;
  const ids = ready.map(row => row.id);
  ids.splice(target, 0, ids.splice(from, 1)[0]);
  return setMaterialReadyOrder(rows, ids);
}

export function materialUploadCounts(rows) {
  const ready = materialReadyRows(rows);
  const counts = { total: ready.length, done: 0, error: 0, cancelled: 0, active: 0, queued: 0, checking: 0 };
  for (const row of ready) {
    if (['done', 'error', 'cancelled', 'queued', 'checking'].includes(row.status)) counts[row.status]++;
    if (['preparing', 'uploading', 'finishing', 'checking'].includes(row.status)) counts.active++;
  }
  return counts;
}

export function materialUploadProgress(rows) {
  let total = 0, sent = 0;
  for (const row of materialReadyRows(rows)) {
    const size = Math.max(1, row.file.size);
    total += size;
    const pct = row.status === 'done' ? 100
      : ['uploading', 'finishing', 'checking'].includes(row.status) ? Math.max(0, Math.min(100, Number(row.pct) || 0)) : 0;
    sent += size * pct;
  }
  return total ? Math.round(sent / total) : 0;
}
