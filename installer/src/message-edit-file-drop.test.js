import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { HOOK_PAYLOAD_REV, isInjectCurrent } from './patch-inject.js';
import { hasMessageEditFileDrop, isMessageEditFileDropPatched, patchMessageEditFileDrop } from './message-edit-file-drop.js';
import { isMessageEditModelPatched, patchMessageEditModel } from './message-edit-model.js';

// Reduced from Cursor 3.28.7: PromptInput's capture gate ignores workbench resource formats.
const EDIT_FIXTURE = `
function PromptInput(props) {
  return {
    ...props,
    onDropCapture(event) {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      const images = Array.from(event.dataTransfer.files).filter(file => file.type.startsWith("image/"));
      if (images.length > 0) props.onImageDrop(images, "drop");
      props.onDrop(event);
    },
  };
}
function PromptEdit({initialText, initialRichText, composerId, workbench, onSubmit}) {
  const handleDrop = event => workbench.onFileDrop(event);
  return {
    className: workbench.recording ? "prompt-edit-input prompt-edit-input-voice-recording" : "prompt-edit-input",
    ref: null,
    children: PromptInput({onDrop: handleDrop, onImageDrop: workbench.onImageDrop, onSubmit}),
  };
}
globalThis.createEdit = PromptEdit;
`;

function createEvent(types, files = []) {
  return {
    dataTransfer: { types, files, dropEffect: 'none' },
    nativeEvent: { resource: 'file:///workspace/example.js', selection: { startLineNumber: 12 } },
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
  };
}

function createEditor(source, recording = false) {
  const context = {};
  runInNewContext(source, context);
  const drops = [];
  const imageDrops = [];
  const onSubmit = () => {};
  const root = context.createEdit({
    initialText: 'existing text',
    initialRichText: { type: 'doc', content: [] },
    composerId: 'current-chat',
    workbench: {
      recording,
      onFileDrop: event => drops.push(event),
      onImageDrop: (files, source) => imageDrops.push({ files, source }),
    },
    onSubmit,
  });
  return { root, drops, imageDrops, onSubmit };
}

function dispatchDrop(root, event) {
  root.onDropCapture?.(event);
  if (!event.propagationStopped) root.children.onDropCapture(event);
  return !event.defaultPrevented;
}

test('reproduces editor file drags falling through to text insertion', () => {
  const editor = createEditor(EDIT_FIXTURE);
  assert.equal(dispatchDrop(editor.root, createEvent(['codeeditors', 'text/plain'])), true);
  assert.equal(editor.drops.length, 0);
});

for (const format of ['CodeEditors', 'codeeditors', 'ResourceURLs', 'resourceurls', 'CodeFiles', 'codefiles']) {
  test(`routes ${format} to the native file handler and prevents path text insertion`, () => {
    const editor = createEditor(patchMessageEditFileDrop(EDIT_FIXTURE, 'fixture').source);
    const event = createEvent([format, 'text/plain']);
    editor.root.onDragOverCapture(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(event.dataTransfer.dropEffect, 'copy');

    const drop = createEvent([format, 'text/plain']);
    assert.equal(dispatchDrop(editor.root, drop), false);
    assert.deepEqual(editor.drops, [drop]);
    assert.equal(editor.drops[0].nativeEvent, drop.nativeEvent);
    assert.equal(editor.imageDrops.length, 0);
    assert.equal(editor.root.children.onSubmit, editor.onSubmit);
  });
}

test('keeps OS file and image drops on PromptInput, including mixed resource formats', () => {
  for (const types of [['Files'], ['Files', 'codeeditors']]) {
    const editor = createEditor(patchMessageEditFileDrop(EDIT_FIXTURE, 'fixture').source);
    const files = [{ name: 'image.png', type: 'image/png' }];
    const event = createEvent(types, files);
    editor.root.onDragOverCapture(event);
    assert.equal(event.defaultPrevented, false);
    assert.equal(dispatchDrop(editor.root, event), false);
    assert.deepEqual(editor.drops, [event]);
    assert.equal(editor.imageDrops.length, 1);
    assert.equal(editor.imageDrops[0].files[0], files[0]);
    assert.equal(editor.imageDrops[0].source, 'drop');
  }
});

test('leaves text drags and unsupported types to the editor', () => {
  for (const types of [['text/plain'], ['text/uri-list'], ['application/vnd.code.symbols']]) {
    const editor = createEditor(patchMessageEditFileDrop(EDIT_FIXTURE, 'fixture').source);
    const event = createEvent(types);
    editor.root.onDragOverCapture(event);
    assert.equal(event.defaultPrevented, false);
    assert.equal(dispatchDrop(editor.root, event), true);
    assert.equal(editor.drops.length, 0);
  }
});

test('matches minified variable names and recording mode and applies only once', () => {
  const minified = transformSync(EDIT_FIXTURE, { minify: true, target: 'es2022' }).code;
  const patched = patchMessageEditFileDrop(minified, 'minified fixture');
  const editor = createEditor(patched.source, true);
  assert.equal(dispatchDrop(editor.root, createEvent(['resourceurls'])), false);
  assert.equal(editor.drops.length, 1);
  assert.deepEqual(patchMessageEditFileDrop(patched.source, 'fixture'), { source: patched.source, changed: false });
});

test('skips older clients and rejects ambiguous or changed capture targets', () => {
  const oldSource = 'function oldEditor() { return "unchanged"; }';
  assert.deepEqual(patchMessageEditFileDrop(oldSource, 'old fixture'), { source: oldSource, changed: false });
  assert.throws(() => patchMessageEditFileDrop(EDIT_FIXTURE + EDIT_FIXTURE, 'duplicate fixture'), /prompt edit root/);
  assert.throws(() => patchMessageEditFileDrop(EDIT_FIXTURE.replace('ref: null', 'onDropCapture: workbench.onFileDrop'), 'changed fixture'), /already has capture handlers/);
  assert.throws(() => patchMessageEditFileDrop(EDIT_FIXTURE.replace('onDrop: handleDrop,', ''), 'changed fixture'), /file drop handler/);
});

test('hook status requires the edit drop patch when the component exists', () => {
  const hook = `/* CURSOR-BYOK-HOOK-START */${HOOK_PAYLOAD_REV};typeof globalThis.__byokWrapTransport==="function"?globalThis.__byokWrapTransport(`;
  assert.equal(isInjectCurrent(hook + EDIT_FIXTURE), false);
  assert.equal(isInjectCurrent(hook + patchMessageEditFileDrop(EDIT_FIXTURE, 'fixture').source), true);
  assert.equal(isInjectCurrent(hook), true);
});

test('combines both history edit patches on installed desktop and glass bundles', { skip: !process.env.CCURSOR_CURSOR_ROOT }, () => {
  for (const label of ['desktop', 'glass']) {
    const source = readFileSync(join(process.env.CCURSOR_CURSOR_ROOT, 'out', 'vs', 'workbench', `workbench.${label}.main.js`), 'utf8');
    assert.equal(hasMessageEditFileDrop(source), true, label);
    const patched = patchMessageEditFileDrop(patchMessageEditModel(source, label).source, label);
    assert.equal(patched.changed, !isMessageEditFileDropPatched(source), label);
    assert.equal(isMessageEditFileDropPatched(patched.source), true, label);
    assert.equal(isMessageEditModelPatched(patched.source), true, label);
    assert.deepEqual(patchMessageEditFileDrop(patched.source, label), { source: patched.source, changed: false });
    assert.deepEqual(patchMessageEditModel(patched.source, label), { source: patched.source, changed: false });
    const reversed = patchMessageEditModel(patchMessageEditFileDrop(source, label).source, label);
    assert.equal(reversed.source, patched.source, label);
  }
});
