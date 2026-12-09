import { useEffect, useId, useRef, useState } from 'react';

export default function FilenameWarningDialog({ message, onClose }) {
  const titleId = useId(), descriptionId = useId(), buttonRef = useRef(null), timer = useRef(null);
  const [closing, setClosing] = useState(false);
  const closeRef = useRef(false), callback = useRef(onClose); callback.current = onClose;
  function close() {
    if (closeRef.current) return;
    closeRef.current = true; setClosing(true);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    timer.current = setTimeout(() => callback.current(), reduced ? 0 : 120);
  }
  useEffect(() => {
    buttonRef.current?.focus({ preventScroll: true });
    const key = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); }
      else if (event.key === 'Tab') {
        event.preventDefault(); event.stopImmediatePropagation(); buttonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', key, true);
    return () => { clearTimeout(timer.current); document.removeEventListener('keydown', key, true); };
  }, []);
  return <div className={`vs-scrim vs-filename-warning${closing ? ' is-closing' : ''}`}>
    <section className="vs-modal" role="alertdialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}>
      <header className="vs-modal-head"><h3 className="vs-modal-title" id={titleId}>Check the filename</h3></header>
      <div className="vs-modal-body"><p id={descriptionId}>{message} The previous name has been restored.</p></div>
      <footer className="vs-modal-foot"><button type="button" className="vs-btn vs-btn-primary" ref={buttonRef} onClick={close}>OK</button></footer>
    </section>
  </div>;
}
