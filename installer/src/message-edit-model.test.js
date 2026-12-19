import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import { buildHookPayload, HOOK_PAYLOAD_REV, isInjectCurrent } from './patch-inject.js';
import { EDIT_MODEL_MODE_HELPER, isMessageEditModelPatched, patchMessageEditModel } from './message-edit-model.js';

// Reduced from Cursor 3.28.7: the legacy path only receives an agent handle in agent-host mode.
const EDIT_FIXTURE = `
const moduleName = "PromptEditInput.react.js";
function PromptEdit({initialText, modelConfigService, composerId, agentReference}) {
  const handle = agentReference?.composerDataHandle;
  return {
    getModel: () => handle?.data.modelConfig ?? modelConfigService.getModelConfig("composer"),
    selectModel: config => handle
      ? modelConfigService.setModelConfigForComposer(handle, config)
      : modelConfigService.setModelConfig("composer", config),
  };
}
function HumanRow(runtime) {
  return PromptEdit({
    agentReference: runtime.agentReference,
    composerId: runtime.inputs.composerDataHandle().data.composerId,
    initialText: "edited message",
    modelConfigService: runtime.editServices.modelConfigService,
    onSubmit: runtime.submit,
  });
}
function submitEdited({agentReference, handle, services}) {
  const selected = agentReference ? handle.data.modelConfig : services.modelConfigService.getModelConfig("composer");
  return {model: selected.selectedModels?.[0]?.modelId ?? selected.modelName, maxMode: selected.maxMode};
}
globalThis.editApi = {HumanRow, submitEdited};
`;

function createSession(source = EDIT_FIXTURE, byokOn = true) {
  const globalConfig = { modelName: 'first-model', maxMode: false };
  const selectedConfig = {
    modelName: 'session-model',
    maxMode: true,
    selectedModels: [{ modelId: 'session-model', parameters: [{ id: 'effort', value: 'high' }] }],
  };
  const handle = { data: { composerId: 'current-chat', modelConfig: selectedConfig } };
  const modelConfigService = {
    getModelConfig: () => globalConfig,
    setModelConfig: (_feature, config) => Object.assign(globalConfig, config),
    setModelConfigForComposer: (target, config) => { target.data.modelConfig = config; },
  };
  const context = { [EDIT_MODEL_MODE_HELPER]: () => byokOn };
  runInNewContext(source, context);
  const runtime = {
    agentReference: undefined,
    inputs: { composerDataHandle: () => handle },
    editServices: { modelConfigService },
    submit() {},
  };
  return { api: context.editApi, handle, modelConfigService, runtime, globalConfig, selectedConfig };
}

test('reproduces the legacy edit picker and submit falling back to the global model', () => {
  const session = createSession();
  assert.equal(session.api.HumanRow(session.runtime).getModel().modelName, 'first-model');
  assert.equal(session.api.submitEdited({ handle: session.handle, services: session.runtime.editServices }).model, 'first-model');
});

test('keeps the conversation model, parameters, and max mode when editing and resubmitting', () => {
  const patched = patchMessageEditModel(EDIT_FIXTURE, 'fixture');
  const session = createSession(patched.source);
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.selectedConfig);
  const submitted = session.api.submitEdited({ handle: session.handle, services: session.runtime.editServices });
  assert.equal(submitted.model, 'session-model');
  assert.equal(submitted.maxMode, true);
  assert.equal(patched.changed, true);
  assert.equal(isMessageEditModelPatched(patched.source), true);
});

test('model changes in the edit picker update the same conversation used for submission', () => {
  const session = createSession(patchMessageEditModel(EDIT_FIXTURE, 'fixture').source);
  const nextConfig = { modelName: 'changed-model', maxMode: false };
  session.api.HumanRow(session.runtime).selectModel(nextConfig);
  assert.equal(session.handle.data.modelConfig, nextConfig);
  assert.equal(session.globalConfig.modelName, 'first-model');
  assert.equal(session.api.submitEdited({ handle: session.handle, services: session.runtime.editServices }).model, 'changed-model');
});

test('reads each conversation handle independently', () => {
  const session = createSession(patchMessageEditModel(EDIT_FIXTURE, 'fixture').source);
  const otherConfig = { modelName: 'other-chat-model', maxMode: false };
  const otherRuntime = {
    ...session.runtime,
    inputs: { composerDataHandle: () => ({ data: { composerId: 'other-chat', modelConfig: otherConfig } }) },
  };
  assert.equal(session.api.HumanRow(otherRuntime).getModel(), otherConfig);
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.selectedConfig);
});

test('preserves the original behavior with BYOK disabled', () => {
  const session = createSession(patchMessageEditModel(EDIT_FIXTURE, 'fixture').source, false);
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.globalConfig);
  assert.equal(session.api.submitEdited({ handle: session.handle, services: session.runtime.editServices }).model, 'first-model');
});

test('preserves an existing agent reference and falls back when the session has no saved model', () => {
  const session = createSession(patchMessageEditModel(EDIT_FIXTURE, 'fixture').source);
  session.runtime.agentReference = { composerDataHandle: session.handle };
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.selectedConfig);
  session.runtime.agentReference = undefined;
  session.handle.data.modelConfig = undefined;
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.globalConfig);
  assert.equal(session.api.submitEdited({ handle: session.handle, services: session.runtime.editServices }).model, 'first-model');
});

test('matches renamed minified variables and remains idempotent', () => {
  const minified = transformSync(EDIT_FIXTURE, { minify: true, format: 'iife', target: 'es2022' }).code;
  const patched = patchMessageEditModel(minified, 'minified fixture');
  const session = createSession(patched.source);
  assert.equal(session.api.HumanRow(session.runtime).getModel(), session.selectedConfig);
  assert.deepEqual(patchMessageEditModel(patched.source, 'minified fixture'), { source: patched.source, changed: false });
});

test('skips older clients and rejects changed or partially patched editor shapes', () => {
  const oldSource = 'function oldEditor() { return "unchanged"; }';
  assert.deepEqual(patchMessageEditModel(oldSource, 'old fixture'), { source: oldSource, changed: false });
  assert.throws(() => patchMessageEditModel(EDIT_FIXTURE.replace('agentReference?.composerDataHandle', 'agentReference?.changedHandle'), 'changed fixture'), /prompt edit component/);
  assert.throws(() => patchMessageEditModel(`/*__byokEditModelHandle*/${EDIT_FIXTURE}`, 'partial fixture'), /partial/);
});

test('the renderer payload provides the BYOK switch and requires all edit patch markers', () => {
  const payload = buildHookPayload(true, 'desktop');
  assert.ok(payload.includes(`globalThis.${EDIT_MODEL_MODE_HELPER}=__byokModeOn;`));
  const hook = `/* CURSOR-BYOK-HOOK-START */${HOOK_PAYLOAD_REV};typeof globalThis.__byokWrapTransport==="function"?globalThis.__byokWrapTransport(`;
  assert.equal(isInjectCurrent(hook + EDIT_FIXTURE), false);
  assert.equal(isInjectCurrent(hook + patchMessageEditModel(EDIT_FIXTURE, 'fixture').source), true);
});
