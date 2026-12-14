/** Shared Agent WebSocket bypass guard for both legacy and Agent Host bundles. */
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

export const AGENT_WS_GATE_MARKER = '__byokAgentWebSocketGateDisabled';
export const AGENT_WS_ORIGINS_MARKER = '__byokAgentWebSocketOriginsDisabled';

// Compatibility with the first Agent Host-only implementation already deployed.
const OLD_GATE_MARKER = '__byokAgentHostWebSocketGateDisabled';
const OLD_ORIGINS_MARKER = '__byokAgentHostWebSocketOriginsDisabled';
const DISABLED_WS_GATE = '__byok_disabled_nal_websocket_client';

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

const propKeyName = prop => (prop?.key?.type === 'Identifier' ? prop.key.name : (prop?.key?.type === 'Literal' ? prop.key.value : null));

/**
 * Cursor 3.32–3.33 的内联 Statsig 门控注册表为每个 gate 附加了冗余的 `name` 字段:
 *   `nal_websocket_client:{name:"nal_websocket_client",client:!0,default:!1}`
 * 识别并忽略此类元数据定义对象里的 `name` 字面量, 只保留真正的传输层引用点
 * (如 3.26 的 `const On="nal_websocket_client"`、3.27+ 的 `featureGate:"nal_websocket_client"`、
 * 以及 daemon.cjs 的 `AGENT_WEBSOCKET_FEATURE_GATE="nal_websocket_client"`), 同时仍保持 fail-closed。
 */
function isStatsigGateDefinitionName(node, ancestors) {
  const parent = ancestors[ancestors.length - 2];
  if (!parent || parent.type !== 'Property' || parent.computed || parent.value !== node) return false;
  if (propKeyName(parent) !== 'name') return false;
  const obj = ancestors[ancestors.length - 3];
  if (!obj || obj.type !== 'ObjectExpression') return false;
  const keys = new Set(obj.properties.filter(p => p.type === 'Property' && !p.computed).map(propKeyName));
  if (!keys.has('default')) return false;
  const outer = ancestors[ancestors.length - 4];
  return keys.has('client') || (outer?.type === 'Property' && !outer.computed && propKeyName(outer) === 'nal_websocket_client');
}

function websocketAstInfo(source, label) {
  const ast = parseBundle(source, label);
  const gateLiterals = [];
  const acceptedOriginArrays = [];

  walk.ancestor(ast, {
    Literal(node, _state, ancestors) {
      if (node.value !== 'nal_websocket_client') return;
      if (isStatsigGateDefinitionName(node, ancestors)) return;
      gateLiterals.push(node);
    },
    ArrayExpression(node) {
      const values = node.elements
        .filter(Boolean)
        .map(element => element.type === 'Literal' ? element.value : undefined);
      if (values.includes('https://api.playground.cursor.sh') && values.includes('https://api2.cursor.sh')) {
        acceptedOriginArrays.push(node);
      }
    },
  });

  return { gateLiterals, acceptedOriginArrays };
}

function hasGateMarker(source) {
  return source.includes(AGENT_WS_GATE_MARKER) || source.includes(OLD_GATE_MARKER);
}

function hasOriginsMarker(source) {
  return source.includes(AGENT_WS_ORIGINS_MARKER) || source.includes(OLD_ORIGINS_MARKER);
}

export function hasAgentWebSocketStack(source) {
  // Export name + protocol path is independent of feature-gate rollout values.
  // A renamed gate therefore fails closed instead of being mistaken for no WS.
  return source.includes('/agent/v1/run')
    && source.includes('createAgentRunWebSocketSelection');
}

export function isAgentWebSocketDisabled(source, label = 'Agent network bundle') {
  if (!hasAgentWebSocketStack(source)) return true;
  if (!hasGateMarker(source) || !hasOriginsMarker(source)) return false;
  const info = websocketAstInfo(source, label);
  return info.gateLiterals.length === 0 && info.acceptedOriginArrays.length === 0;
}

/** Disable both the Statsig gate lookup and accepted-origin resolver. */
export function disableAgentWebSocket(source, label = 'Agent network bundle') {
  if (!hasAgentWebSocketStack(source)) return { source, changed: false, required: false };
  if (isAgentWebSocketDisabled(source, label)) return { source, changed: false, required: true };

  const info = websocketAstInfo(source, label);
  const edits = [];

  if (!hasGateMarker(source)) {
    if (info.gateLiterals.length !== 1) {
      throw new Error(`${label}: expected one nal_websocket_client gate literal, found ${info.gateLiterals.length}`);
    }
    const gate = info.gateLiterals[0];
    edits.push({
      start: gate.start,
      end: gate.end,
      text: `${JSON.stringify(DISABLED_WS_GATE)}/*${AGENT_WS_GATE_MARKER}*/`,
    });
  }

  if (!hasOriginsMarker(source)) {
    if (info.acceptedOriginArrays.length !== 1) {
      throw new Error(`${label}: expected one Agent WebSocket accepted-origin set, found ${info.acceptedOriginArrays.length}`);
    }
    const origins = info.acceptedOriginArrays[0];
    edits.push({
      start: origins.start + 1,
      end: origins.end - 1,
      text: `/*${AGENT_WS_ORIGINS_MARKER}*/`,
    });
  }

  edits.sort((a, b) => b.start - a.start);
  let patched = source;
  for (const edit of edits) patched = patched.slice(0, edit.start) + edit.text + patched.slice(edit.end);
  parseBundle(patched, `${label} (patched)`);
  if (!isAgentWebSocketDisabled(patched, label)) throw new Error(`${label}: WebSocket disable verification failed`);
  return { source: patched, changed: edits.length > 0, required: true };
}
