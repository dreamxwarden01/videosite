import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { classifyFileDrop } from './fileDrop.js';

const f = name => ({ name, size: 12, type: '', lastModified: 1 });
const item = (file, entry) => ({ kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => entry });

test('mixed drops preserve ordinary files in order and skip directories without traversing them', async () => {
  const a = f('A.pdf'), b = f('B.pdf');
  const result = await classifyFileDrop({ items: [item(a, { isFile: true }),
    item(f('folder'), { isDirectory: true, createReader: () => assert.fail('must never traverse') }), item(b, { isFile: true })] });
  assert.deepEqual(result, { files: [a, b], folders: 1, unknown: 0 });
});
test('file size and MIME do not substitute for directory identity', async () => {
  const empty = { ...f('empty.txt'), size: 0 };
  assert.deepEqual(await classifyFileDrop({ items: [item(empty, { isFile: true })] }), { files: [empty], folders: 0, unknown: 0 });
  assert.deepEqual(await classifyFileDrop({ files: [empty] }), { files: [], folders: 0, unknown: 1 });
});
test('all handle getters run synchronously and resolution order does not reorder files', async () => {
  let first, second, calls = 0, readable = true;
  const a = f('A.pdf'), b = f('B.pdf');
  const data = { items: [a, b].map((file, i) => ({ kind: 'file', getAsFile: () => file,
    getAsFileSystemHandle() { assert.equal(readable, true); calls++; return new Promise(resolve => { if (i) second = resolve; else first = resolve; }); } })) };
  const result = classifyFileDrop(data); readable = false;
  assert.equal(calls, 2); second({ kind: 'file' }); first({ kind: 'file' });
  assert.deepEqual(await result, { files: [a, b], folders: 0, unknown: 0 });
});
test('unclassifiable or failed handles fall back to picker guidance, never guessed files', async () => {
  const result = await classifyFileDrop({ items: [item(f('unknown'), null),
    { kind: 'file', getAsFile: () => f('failed'), getAsFileSystemHandle: () => Promise.reject(Error('unreadable')) },
    { kind: 'string', getAsFile: () => assert.fail('not a file') }] });
  assert.deepEqual(result, { files: [], folders: 0, unknown: 2 });
});
test('classification can be abandoned on unmount and a hung handle is bounded', async () => {
  const hanging = { items: [{ kind: 'file', getAsFile: () => f('A.pdf'), getAsFileSystemHandle: () => new Promise(() => {}) }] };
  const ctrl = new AbortController(), pending = classifyFileDrop(hanging, { signal: ctrl.signal }); ctrl.abort();
  assert.equal((await pending).unknown, 1);
  assert.equal((await classifyFileDrop(hanging, { timeoutMs: 5 })).unknown, 1);
});

function hookFixture(props) {
  const refs = [], states = [], listeners = new Map(); let ri = 0, si = 0, cleanup, enabled;
  const source = fs.readFileSync(new URL('../hooks/useFullWindowDrop.js', import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '').replace('export default function useFullWindowDrop', 'function useFullWindowDrop')
    + '\nmodule.exports=useFullWindowDrop;';
  const module = { exports: {} };
  const useRef = value => refs[ri++] || (refs[ri - 1] = { current: value });
  const useState = value => { const i = si++; if (!(i in states)) states[i] = value; return [states[i], next => { states[i] = next; }]; };
  const useEffect = (fn, deps) => { if (enabled !== deps[0]) { cleanup?.(); enabled = deps[0]; cleanup = fn(); } };
  vm.runInNewContext(source, { module, useRef, useState, useEffect, classifyFileDrop, AbortController,
    window: { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener: type => listeners.delete(type) } });
  let input = props;
  const render = next => { input = { ...input, ...next }; ri = si = 0; return module.exports(input); };
  render({});
  return { render, close: () => cleanup?.(), drop(dataTransfer) {
    let prevented = false;
    listeners.get('drop')?.({ dataTransfer: { types: ['Files'], ...dataTransfer }, preventDefault() { prevented = true; } });
    return prevented;
  } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
test('existing single-video drop behavior is unchanged unless inspection is opted in', () => {
  const a = f('A.mp4'), b = f('B.mp4'), calls = [];
  const hook = hookFixture({ enabled: true, multiple: false, onFiles: files => calls.push(files) });
  assert.equal(hook.drop({ files: [a, b], items: [{ getAsEntry() { assert.fail('default must not inspect'); } }] }), true);
  assert.equal(calls.length, 1); assert.equal(calls[0].length, 1); assert.equal(calls[0][0], a); hook.close();
});
test('a drop inspected before upload starts cannot add files after the UI becomes locked', async () => {
  let resolve; const added = [], refused = [];
  const hook = hookFixture({ enabled: true, multiple: true, inspectDirectories: true, onFiles: files => added.push(files), onRefused: () => refused.push(true) });
  hook.drop({ items: [{ kind: 'file', getAsFile: () => f('A.pdf'), getAsFileSystemHandle: () => new Promise(done => { resolve = done; }) }] });
  hook.render({ refuse: true }); resolve({ kind: 'file' }); await flush();
  assert.equal(added.length, 0); assert.equal(refused.length, 1); hook.close();
});
test('unmount prevents late classified drops and removes window interception', async () => {
  const added = [];
  const hook = hookFixture({ enabled: true, multiple: true, inspectDirectories: true, onFiles: files => added.push(files) });
  hook.drop({ items: [{ kind: 'file', getAsFile: () => f('A.pdf'), getAsFileSystemHandle: () => new Promise(() => {}) }] });
  hook.close(); await flush();
  assert.equal(added.length, 0); assert.equal(hook.drop({ files: [f('B.pdf')] }), false);
});
