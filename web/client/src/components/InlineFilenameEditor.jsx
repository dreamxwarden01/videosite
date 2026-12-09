import { useRef, useState, useEffect } from 'react';
import { filenameStemEnd, finishFilenameEdit } from '../utils/filenameEditor';
import './InlineFilenameEditor.css';

// Editing metadata never replaces the File or changes its bytes. The caller owns
// persistence and can synchronously block another action when validation fails.
export default function InlineFilenameEditor({ filename, onSave, onInvalid, focusKey }) {
  const [draft, setDraft] = useState(null);
  const before = useRef(null), composing = useRef(false), selecting = useRef(false);
  const inputRef = useRef(null), compositionEndTimer = useRef(null);
  function begin(event) {
    if (before.current !== null) return;
    before.current = filename;
    setDraft(filename);
    event.currentTarget.setSelectionRange(0, filenameStemEnd(filename));
  }
  function finish(input) {
    if (before.current === null) return true;
    const result = finishFilenameEdit(before.current, input.value);
    before.current = null;
    setDraft(null);
    if (result.issue) onInvalid(result.issue.message, input);
    else if (result.changed) onSave(result.filename);
    return !result.issue;
  }
  useEffect(() => {
    // A drag handle may prevent the native focus change. Commit before its
    // pointer handler (and before Upload/Sort) rather than relying only on blur.
    const outside = event => {
      const input = inputRef.current;
      if (before.current === null || !input || input.contains(event.target)) return;
      const allowed = finish(input);
      input.blur();
      if (!allowed) { event.preventDefault(); event.stopImmediatePropagation(); }
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  });
  useEffect(() => () => clearTimeout(compositionEndTimer.current), []);
  function keyDown(event) {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) {
      // Leave candidate confirmation/cancellation to the IME, but never let an
      // Escape reach the upload modal's close handler.
      if (event.key === 'Escape' || event.key === 'Enter') event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation();
      before.current = null; setDraft(null); event.currentTarget.blur();
    } else if (event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation(); event.currentTarget.blur();
    }
  }
  return <input ref={inputRef} type="text" className="vs-inline-filename" value={draft ?? filename}
    aria-label={`Rename ${filename}`} title={filename} data-material-focus={focusKey}
    autoComplete="off" spellCheck={false}
    onFocus={begin} onBlur={event => { if (document.hasFocus()) finish(event.currentTarget); }} onChange={event => setDraft(event.target.value)} onKeyDown={keyDown}
    onCompositionStart={() => { clearTimeout(compositionEndTimer.current); composing.current = true; }}
    onCompositionEnd={() => {
      // Safari may dispatch the candidate-confirming Enter after compositionend.
      compositionEndTimer.current = setTimeout(() => { composing.current = false; }, 0);
    }}
    onPointerDown={() => { selecting.current = before.current === null; }}
    onClick={event => {
      // The first pointer click normally collapses the selection made on focus.
      // Restore it only for entry; later clicks keep ordinary caret behavior.
      if (selecting.current) event.currentTarget.setSelectionRange(0, filenameStemEnd(event.currentTarget.value));
      selecting.current = false;
    }} />;
}
