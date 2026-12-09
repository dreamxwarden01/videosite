// Shared by the upload draft and every server-side attachment write. Keep the
// display/download name separate from the immutable object key.
export const MATERIAL_FILENAME_MAX_CHARS = 255;
export const BLOCKED_MATERIAL_EXTENSIONS = Object.freeze(['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.webm', '.ts', '.m3u8']);
const blocked = new Set(BLOCKED_MATERIAL_EXTENSIONS);
const issue = (code, message) => ({ code, message });

export function materialFilenameIssue(value) {
  if (typeof value !== 'string' || !value.trim()) return issue('INVALID_FILENAME', 'Enter a filename.');
  if ([...value].length > MATERIAL_FILENAME_MAX_CHARS) return issue('INVALID_FILENAME', 'Use a filename of 255 characters or fewer.');
  // Lone surrogates cannot be encoded into a download URL or stored as UTF-8.
  if (/[\u0000-\u001f\u007f-\u009f/\\]/u.test(value) || /[\uD800-\uDFFF]/u.test(value)) {
    return issue('INVALID_FILENAME', 'Filenames cannot contain slashes or control characters.');
  }
  const dot = value.lastIndexOf('.');
  const extension = dot >= 0 ? value.slice(dot) : '';
  if (dot < 1 || !value.slice(0, dot).trim() || !/^\.[A-Za-z0-9]{1,20}$/.test(extension)) {
    return issue('INVALID_FILE_TYPE', 'Keep a filename and an extension of 1–20 letters or numbers.');
  }
  if (blocked.has(extension.toLowerCase())) return issue('INVALID_FILE_TYPE', 'Videos belong in the Videos tab.');
  return null;
}

export function assertMaterialFilename(value) {
  const error = materialFilenameIssue(value);
  if (error) throw Object.assign(new Error(error.message), { status: 400, code: error.code });
  return value;
}

// Old database rows predate validation. Never interpolate them verbatim into
// the quoted ASCII fallback; filename* carries the safe Unicode display name.
export function materialContentDisposition(value, inline = false) {
  const text = (typeof value === 'string' ? value : 'download').replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
    .replace(/[\u0000-\u001f\u007f-\u009f/\\]/gu, '_');
  const safe = text.trim() ? text : 'download';
  const fallback = safe.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
