import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  AGENT_WS_GATE_MARKER,
  AGENT_WS_ORIGINS_MARKER,
  disableAgentWebSocket,
  isAgentWebSocketDisabled,
} from './agent-websocket-guard.js';

const stack = 'const path="/agent/v1/run"; function createAgentRunWebSocketSelection() {}';
const origins = 'const origins=["https://api.playground.cursor.sh","https://api2.cursor.sh"];';
const lookup = 'const transport=Object.freeze({featureGate:"nal_websocket_client"});';
const definition = 'const gates={nal_websocket_client:{name:"nal_websocket_client",client:true,default:false}};';

function verify(source) {
  const result = disableAgentWebSocket(source, 'fixture');
  assert.equal(result.changed, true);
  assert.equal(result.required, true);
  assert.ok(result.source.includes(AGENT_WS_GATE_MARKER));
  assert.ok(result.source.includes(AGENT_WS_ORIGINS_MARKER));
  assert.equal(isAgentWebSocketDisabled(result.source), true);
  const repeated = disableAgentWebSocket(result.source);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.source, result.source);
  return result.source;
}

test('patches the legacy single gate lookup', () => {
  verify(stack + origins + 'const enabled=statsig.get("nal_websocket_client");');
});

test('patches the transport gate and preserves the Cursor 3.33 registry', () => {
  const patched = verify(stack + origins + lookup + definition);
  assert.ok(patched.includes(definition));
  assert.ok(!patched.includes(lookup));
});

test('accepts quoted registry property names', () => {
  const quoted = 'const gates={"nal_websocket_client":{"name":"nal_websocket_client","client":true,"default":false}};';
  assert.ok(verify(stack + origins + lookup + quoted).includes(quoted));
});

test('accepts minified boolean values in the registry', () => {
  const minified = definition.replace('client:true,default:false', 'client:!0,default:!1');
  assert.ok(verify(stack + origins + lookup + minified).includes(minified));
});

test('rejects ambiguous transport lookups', () => {
  assert.throws(() => disableAgentWebSocket(stack + origins + lookup + definition
    + 'const other="nal_websocket_client";'), /gate literal, found 2/);
});

test('requires a lookup in addition to the registry definition', () => {
  assert.throws(() => disableAgentWebSocket(stack + origins + definition), /gate literal, found 0/);
});

test('does not ignore a different registry shape', () => {
  const unknown = definition.replace('client:true', 'client:false');
  assert.throws(() => disableAgentWebSocket(stack + origins + lookup + unknown), /gate literal, found 2/);
});

test('does not accept marker comments while a live lookup remains', () => {
  const partial = stack + lookup + `/*${AGENT_WS_GATE_MARKER} ${AGENT_WS_ORIGINS_MARKER}*/`;
  assert.equal(isAgentWebSocketDisabled(partial), false);
  assert.throws(() => disableAgentWebSocket(partial), /verification failed/);
});

test('rejects ambiguous accepted-origin sets', () => {
  assert.throws(() => disableAgentWebSocket(stack + origins + lookup
    + 'const second=["https://api.playground.cursor.sh","https://api2.cursor.sh"];'), /accepted-origin set, found 2/);
});

test('leaves bundles without the Agent WebSocket stack unchanged', () => {
  const result = disableAgentWebSocket(definition);
  assert.deepEqual(result, { source: definition, changed: false, required: false });
});

for (const file of process.env.CCURSOR_TEST_BUNDLES?.split('\n').filter(Boolean) ?? []) {
  test(`patches the installed bundle in memory: ${file}`, () => {
    const source = readFileSync(file, 'utf8');
    const patched = verify(source);
    assert.ok(patched.includes('name:"nal_websocket_client",client:!0,default:!1'));
  });
}
