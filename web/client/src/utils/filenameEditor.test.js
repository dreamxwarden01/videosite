import test from 'node:test';
import assert from 'node:assert/strict';
import { filenameStemEnd, finishFilenameEdit } from './filenameEditor.js';

test('selects the basename using DOM offsets, including multi-dot and astral names', () => {
  for (const [name, stem] of [['notes.final.PDF', 'notes.final'], ['😀 notes.pdf', '😀 notes'], ['no-extension', 'no-extension'], ['.hidden', '.hidden']]) {
    assert.equal(name.slice(0, filenameStemEnd(name)), stem);
  }
});
test('empty or invalid edits restore the snapshot of this session, without mutating accepted names', () => {
  const first = finishFilenameEdit('disk.pdf', 'new.pdf');
  assert.equal(first.filename, 'new.pdf'); assert.equal(first.changed, true);
  for (const empty of ['', '   ']) assert.deepEqual(finishFilenameEdit(first.filename, empty), { filename: 'new.pdf', issue: null, changed: false });
  for (const bad of ['new', '../new.pdf', 'x.K', 'clip.MP4', 'bad\r\n.pdf', 'bad\ud800.pdf']) {
    const result = finishFilenameEdit(first.filename, bad);
    assert.equal(result.filename, 'new.pdf'); assert.ok(result.issue); assert.equal(result.changed, false);
  }
  assert.equal(finishFilenameEdit('disk.pdf', ' notes.pdf').filename, ' notes.pdf');
  assert.equal(finishFilenameEdit('disk.pdf', '😀'.repeat(251) + '.pdf').changed, true);
  assert.equal(finishFilenameEdit('disk.pdf', '😀'.repeat(252) + '.pdf').changed, false);
});

test('actual editor key handler contains IME Escape without cancelling the draft or outer dialog', async () => {
  const { readFile } = await import('node:fs/promises');
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../components/InlineFilenameEditor.jsx', import.meta.url), 'utf8');
  const body = source.match(/function keyDown\(event\) \{([\s\S]*?)\n  \}\n  return/)[1];
  for (const boundary of ['native', '229', 'safari-end']) {
    let stopped = 0, prevented = 0, blurred = 0, drafted = 0;
    const before = { current: 'notes.pdf' };
    const keyDown = runInNewContext(`(event) => {${body}}`, {
      composing: { current: boundary === 'safari-end' }, before,
      setDraft: () => drafted++,
    });
    keyDown({key:'Escape', nativeEvent:{isComposing:boundary === 'native'}, keyCode:boundary === '229' ? 229 : 27,
      stopPropagation:()=>stopped++, preventDefault:()=>prevented++, currentTarget:{blur:()=>blurred++}});
    assert.equal(stopped,1); assert.equal(prevented,0); assert.equal(blurred,0); assert.equal(drafted,0); assert.equal(before.current,'notes.pdf');
  }
});
