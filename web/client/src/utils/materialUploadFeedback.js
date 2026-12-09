// Newly added rows stay neutral until an upload attempt includes them. Keep
// validation keyed to item identity so reordering cannot move an error to a
// different file, and adding more files does not validate them prematurely.
export function materialModuleError(row, attemptedIds, validModule) {
  return attemptedIds.has(row.id) && !validModule(row.moduleNumber);
}

export function materialUploadFinished(phase, batch, counts) {
  return phase === 'success' && !batch.busy && !batch.uncertain && batch.canClose !== false
    && counts.total > 0 && counts.done === counts.total;
}

// Scroll this dialog only, and leave its position alone when any invalid input
// is already visible. In particular, do not jump to the first row on every try.
export function revealInvalidMaterial(body, { reducedMotion = false } = {}) {
  if (!body) return false;
  const fields = [...body.querySelectorAll('input[aria-invalid="true"]')];
  if (!fields.length) return false;
  const bounds = body.getBoundingClientRect();
  const top = bounds.top + body.clientTop, bottom = top + body.clientHeight;
  const visible = field => {
    const rect = field.getBoundingClientRect();
    return rect.bottom > top && rect.top < bottom && rect.right > bounds.left && rect.left < bounds.right;
  };
  if (fields.some(visible)) return false;
  const row = fields[0].closest('[data-material-id]') || fields[0];
  const rect = row.getBoundingClientRect();
  const target = body.scrollTop + rect.top - top - Math.max(0, (body.clientHeight - rect.height) / 2);
  body.scrollTo({ top: Math.max(0, Math.min(target, body.scrollHeight - body.clientHeight)),
    behavior: reducedMotion ? 'auto' : 'smooth' });
  return true;
}
