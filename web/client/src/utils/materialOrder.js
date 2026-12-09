// Batch creation time determines recency; item_index preserves submitted order
// even when files finish or retry in a different order. IDs are decimal strings
// so BIGINT values never pass through a lossy Number conversion.
function decimalId(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0)) return null;
  const str = String(value ?? '');
  return /^[1-9][0-9]*$/.test(str) ? str : null;
}
function compareDecimal(a, b) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}
export function compareMaterialModules(a, b, direction = 'asc') {
  const an = parseInt(a, 10), bn = parseInt(b, 10);
  const am = Number.isNaN(an), bm = Number.isNaN(bn);
  if (am || bm) return am === bm ? 0 : am ? 1 : -1;
  return (an - bn) * (direction === 'desc' ? -1 : 1);
}
function batch(row) {
  const id = decimalId(row.batch_id);
  return id && Number.isInteger(row.item_index) && row.item_index >= 0 && row.item_index < 50 ? id : null;
}
function time(value) {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}
export function sortMaterials(materials, { field = 'default', dir = 'asc' } = {}) {
  if (!Array.isArray(materials)) return materials;
  const direction = dir === 'desc' ? -1 : 1;
  const byModule = (a, b) => compareMaterialModules(a.module_number, b.module_number, dir);
  // A batch is one date group. Older responses can omit batch_created_at; use
  // one shared fallback for that group so slow completions cannot split it or
  // make the comparator non-transitive when another batch sits between them.
  const batchTimes = new Map();
  for (const row of materials) {
    const id = batch(row);
    if (!id) continue;
    const stamp = time(row.batch_created_at), fallback = time(row.created_at);
    const current = batchTimes.get(id);
    if (!current) batchTimes.set(id, { stamp, fallback });
    else {
      if (stamp) current.stamp = current.stamp ? Math.min(current.stamp, stamp) : stamp;
      if (fallback) current.fallback = current.fallback ? Math.min(current.fallback, fallback) : fallback;
    }
  }
  const dateOf = row => {
    const group = batchTimes.get(batch(row));
    return group ? group.stamp || group.fallback : time(row.created_at);
  };
  const byId = (a, b) => {
    const ai = decimalId(a.material_id), bi = decimalId(b.material_id);
    return ai && bi ? compareDecimal(ai, bi) * direction : 0;
  };
  const byDate = (a, b) => {
    const date = (dateOf(a) - dateOf(b)) * direction;
    if (date) return date;
    const ab = batch(a), bb = batch(b);
    if (ab && bb) return compareDecimal(ab, bb) * direction || a.item_index - b.item_index || byId(a, b);
    // Keep groups contiguous at an exact timestamp tie. Legacy rows still
    // interleave with batches by date instead of being globally sent last.
    if (ab || bb) return (ab ? 1 : -1) * direction;
    return byId(a, b);
  };
  const byName = (a, b) => String(a.filename || '').localeCompare(String(b.filename || '')) * direction;
  return materials.slice().sort((a, b) => {
    if (field === 'name') return byName(a, b) || byModule(a, b) || byDate(a, b);
    if (field === 'date') return byDate(a, b) || byModule(a, b);
    return byModule(a, b) || byDate(a, b);
  });
}
