// Batch identity determines recency; item_index preserves the submitted order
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
export function sortMaterials(materials, { field = 'default', dir = 'asc' } = {}) {
  if (!Array.isArray(materials)) return materials;
  const direction = dir === 'desc' ? -1 : 1;
  const byModule = (a, b) => compareMaterialModules(a.module_number, b.module_number, dir);
  const byDate = (a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) * direction;
  const byId = (a, b) => {
    const ai = decimalId(a.material_id), bi = decimalId(b.material_id);
    return ai && bi ? compareDecimal(ai, bi) * direction : 0;
  };
  const byOrder = (a, b) => {
    const ab = batch(a), bb = batch(b);
    if (ab && bb) return compareDecimal(bb, ab) || a.item_index - b.item_index || byId(a, b);
    if (ab || bb) return ab ? -1 : 1;
    // Rows predating batch uploads retain the old time/id ordering.
    return byDate(a, b) || byId(a, b);
  };
  const byName = (a, b) => String(a.filename || '').localeCompare(String(b.filename || '')) * direction;
  return materials.slice().sort((a, b) => {
    if (field === 'name') return byName(a, b) || byModule(a, b) || byOrder(a, b);
    if (field === 'date') return byDate(a, b) || byModule(a, b) || byOrder(a, b);
    return byModule(a, b) || byOrder(a, b);
  });
}
