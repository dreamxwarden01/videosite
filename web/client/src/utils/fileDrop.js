// Inspect directory identity before flattening to File objects. Never traverse
// a directory, and never mistake an empty/unknown-MIME file for a directory.
export function classifyFileDrop(dataTransfer, { signal, timeoutMs = 2000 } = {}) {
  const items = Array.from(dataTransfer?.items || []).filter(item => item.kind === 'file');
  if (!items.length) return Promise.resolve({ files: [], folders: 0, unknown: dataTransfer?.files?.length || 0 });
  const pending = items.map(item => {
    let file = null;
    try { file = item.getAsFile?.() || null; } catch { /* Unreadable entry. */ }
    const asFile = () => file && typeof file.name === 'string' && typeof file.size === 'number'
      ? { file } : { unknown: true };
    try {
      const getEntry = item.getAsEntry || item.webkitGetAsEntry;
      if (typeof getEntry === 'function') {
        const entry = getEntry.call(item);
        if (entry?.isDirectory) return Promise.resolve({ folder: true });
        if (entry?.isFile) return Promise.resolve(asFile());
      }
    } catch { /* The modern handle API may still be usable. */ }
    if (typeof item.getAsFileSystemHandle !== 'function') return Promise.resolve({ unknown: true });
    // Invoke every handle getter now, in the drop event's readable turn. Await
    // them later; Promise.all retains the browser-provided item order.
    let result;
    try { result = item.getAsFileSystemHandle(); }
    catch { return Promise.resolve({ unknown: true }); }
    return new Promise(resolve => {
      let settled = false;
      let timer;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(value);
      };
      const abort = () => finish({ unknown: true });
      Promise.resolve(result).then(handle => {
        if (handle?.kind === 'directory') finish({ folder: true });
        else if (handle?.kind === 'file') finish(asFile());
        else finish({ unknown: true });
      }, abort);
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, timeoutMs);
    });
  });
  return Promise.all(pending).then(values => ({
    files: values.flatMap(value => value.file ? [value.file] : []),
    folders: values.filter(value => value.folder).length,
    unknown: values.filter(value => value.unknown).length,
  }));
}
