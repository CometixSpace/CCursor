/**
 * Agent HTTP/1.1 动态传输守卫 (cursor-always-local / cursor-agent-host / agent-host-daemon).
 *
 * 根因:
 *   Node 侧进程 (daemon.cjs / agent-host main.js / always-local main.js) 的白名单路由
 *   (node-http11-router.js) 拦截 http/https.request, 无法拦截 node:http2。此前仅靠
 *   ServerConfigService 下发 Http2Config.FORCE_ALL_DISABLED 迫使其走 HTTP/1.1, 但存在两处盲区:
 *     1. daemon.cjs 冷启动竞态: AiConnectTransportHandler.getInitialValues() 读取
 *        getCachedServerConfigJson() 早于 DaemonServerConfig.fetchAndApply() 返回,
 *        且 fetchAndApply 拿到 FORCE_ALL_DISABLED 后因 agentBackendUrl 不变 (sameAgentCreds=true)
 *        不触发 onDidChangeCreds, 导致 transport 停留在 HTTP/2 长达 10 分钟 (600s 定时器)。
 *     2. BYOK OFF → ON 热切换: 三个进程缓存着官方的 http2Config, 同样最长 10 分钟不重建 transport,
 *        期间携带 BYOK 模型 ID 的 AgentService/Run 走 HTTP/2 直达官方 → "AI Model Not Found"。
 *
 * 改写 (全部 AST 定位, fail-closed):
 *   1. 包裹 createTransports* 中 isHttp2Disabled 初始化表达式:
 *        (__byokRpcRouted("/agent.v1.AgentService/RunSSE") || (<原表达式>))
 *   2. 在 setupEventListeners() 末尾注册 globalThis.__byokOnRoutesChange(...) 订阅:
 *        routes.json 切换 BYOK ON/OFF 时立即调用 this.setup("protocol_settings") 重建 transport
 *        (BYOK ON 毫秒级切 HTTP/1.1, BYOK OFF 毫秒级恢复原生 HTTP/2), 且加入 this.disposables 防泄漏。
 *   3. (3.22.12+ 存在时) 在 resolveHttp1Reason() 开头同步返回 "server_force_all", 保持探测/遥测口径一致。
 */
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

export const HTTP1_GUARD_MARKER = '__byokHttp1Guard';
export const HTTP1_WATCH_MARKER = '__byokHttp1Watch';
export const HTTP1_REASON_MARKER = '__byokHttp1ReasonGuard';
const ROUTED_PATH = '/agent.v1.AgentService/RunSSE';

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function subtreeHasMemberProp(node, propName) {
  let found = false;
  walk.simple(node, {
    MemberExpression(m) {
      if (!m.computed && m.property?.type === 'Identifier' && m.property.name === propName) found = true;
    },
  });
  return found;
}

function subtreeHasThisProp(node, propName) {
  let found = false;
  walk.simple(node, {
    MemberExpression(m) {
      if (m.object?.type === 'ThisExpression' && !m.computed && m.property?.type === 'Identifier' && m.property.name === propName) {
        found = true;
      }
    },
  });
  return found;
}

/** 该 bundle 是否包含 AiConnectTransportHandler 的 HTTP/2 判定与监听逻辑 */
export function hasAgentHttp1Target(source) {
  return source.includes('lastServerHttp2DisabledValue')
    && source.includes('FORCE_ALL_DISABLED')
    && source.includes('FORCE_BIDI_DISABLED');
}

function scanTargets(source, label) {
  const ast = parseBundle(source, label);
  const candidateClasses = [];

  walk.simple(ast, {
    ClassBody(classBody) {
      let listenerMethod = null;
      let reasonMethod = null;
      const http2Decls = [];

      for (const member of classBody.body) {
        if (member.type !== 'MethodDefinition' || member.computed || member.key?.type !== 'Identifier') continue;
        const name = member.key.name;
        if (name === 'setupEventListeners' && subtreeHasThisProp(member.value, 'lastServerHttp2DisabledValue')) {
          listenerMethod = member;
        }
        else if (name === 'resolveHttp1Reason' && subtreeHasThisProp(member.value, 'lastServerHttp2DisabledValue')) {
          reasonMethod = member;
        }
        else if (member.value?.body) {
          // 仅在类方法体内部查找 isHttp2Disabled 声明 (排除外层 webpack 模块表 / esbuild __esm 包装)
          walk.simple(member.value.body, {
            VariableDeclarator(decl) {
              if (!decl.init) return;
              if (
                subtreeHasThisProp(decl.init, 'lastServerHttp2DisabledValue')
                && subtreeHasMemberProp(decl.init, 'FORCE_ALL_DISABLED')
                && subtreeHasMemberProp(decl.init, 'FORCE_BIDI_DISABLED')
              ) {
                http2Decls.push(decl);
              }
            },
          });
        }
      }

      if (listenerMethod || http2Decls.length > 0) {
        candidateClasses.push({ listenerMethod, reasonMethod, http2Decls });
      }
    },
  });

  if (candidateClasses.length !== 1) {
    throw new Error(`${label}: expected 1 AiConnectTransportHandler class, found ${candidateClasses.length} (shape changed; installer needs update)`);
  }

  const target = candidateClasses[0];
  if (target.http2Decls.length !== 1) {
    throw new Error(`${label}: expected 1 isHttp2Disabled declarator, found ${target.http2Decls.length} (shape changed; installer needs update)`);
  }
  if (!target.listenerMethod) {
    throw new Error(`${label}: setupEventListeners method not found on AiConnectTransportHandler (shape changed; installer needs update)`);
  }

  const decl = target.http2Decls[0];
  const listenerMethod = target.listenerMethod;
  const reasonMethod = target.reasonMethod;

  const declSrc = source.slice(decl.init.start, decl.init.end);
  const listenerBody = listenerMethod.value?.body;
  if (!listenerBody || listenerBody.type !== 'BlockStatement') {
    throw new Error(`${label}: setupEventListeners has no BlockStatement body`);
  }
  const listenerSrc = source.slice(listenerBody.start, listenerBody.end);

  const reasonBody = reasonMethod?.value?.body ?? null;
  if (reasonMethod && (!reasonBody || reasonBody.type !== 'BlockStatement')) {
    throw new Error(`${label}: resolveHttp1Reason has no BlockStatement body`);
  }
  const reasonSrc = reasonBody ? source.slice(reasonBody.start, reasonBody.end) : '';

  return {
    decl,
    declGuarded: declSrc.includes(HTTP1_GUARD_MARKER) && declSrc.includes('__byokRpcRouted'),
    listenerBody,
    listenerGuarded: listenerSrc.includes(HTTP1_WATCH_MARKER) && listenerSrc.includes('__byokOnRoutesChange'),
    reasonBody,
    reasonGuarded: !reasonBody || (reasonSrc.includes(HTTP1_REASON_MARKER) && reasonSrc.includes('__byokRpcRouted')),
  };
}

export function isAgentHttp1Guarded(source, label = 'Agent network bundle') {
  if (!hasAgentHttp1Target(source)) return true;
  if (!source.includes(HTTP1_GUARD_MARKER) || !source.includes(HTTP1_WATCH_MARKER)) return false;
  const info = scanTargets(source, label);
  return info.declGuarded && info.listenerGuarded && info.reasonGuarded;
}

/**
 * 为 AiConnectTransportHandler 注入动态 HTTP/1.1 守卫与 routes.json 变更即时重建订阅。
 * @returns {{ source: string, changed: boolean, required: boolean }}
 */
export function guardAgentHttp1(source, label = 'Agent network bundle') {
  if (!hasAgentHttp1Target(source)) return { source, changed: false, required: false };
  const info = scanTargets(source, label);
  if (info.declGuarded && info.listenerGuarded && info.reasonGuarded) {
    return { source, changed: false, required: true };
  }

  const routedCheck = `(globalThis.__byokRpcRouted&&globalThis.__byokRpcRouted(${JSON.stringify(ROUTED_PATH)}))`;
  const edits = [];

  if (!info.declGuarded) {
    const origInit = source.slice(info.decl.init.start, info.decl.init.end);
    edits.push({
      start: info.decl.init.start,
      end: info.decl.init.end,
      text: `((globalThis.__byokRpcRouted/*${HTTP1_GUARD_MARKER}*/&&globalThis.__byokRpcRouted(${JSON.stringify(ROUTED_PATH)}))||(${origInit}))`,
    });
  }

  if (!info.listenerGuarded) {
    const watchStmt = `;/*${HTTP1_WATCH_MARKER}*/globalThis.__byokOnRoutesChange&&this.disposables.push(globalThis.__byokOnRoutesChange(()=>{this.cursorCreds!==void 0&&Promise.resolve(this.setup("protocol_settings")).catch(()=>{})}));`;
    edits.push({
      start: info.listenerBody.end - 1,
      end: info.listenerBody.end - 1,
      text: watchStmt,
    });
  }

  if (info.reasonBody && !info.reasonGuarded) {
    const reasonStmt = `/*${HTTP1_REASON_MARKER}*/if(${routedCheck})return"server_force_all";`;
    edits.push({
      start: info.reasonBody.start + 1,
      end: info.reasonBody.start + 1,
      text: reasonStmt,
    });
  }

  edits.sort((a, b) => b.start - a.start);
  let patched = source;
  for (const e of edits) {
    patched = patched.slice(0, e.start) + e.text + patched.slice(e.end);
  }

  parseBundle(patched, `${label} (http1 guarded)`);
  if (!isAgentHttp1Guarded(patched, label)) {
    throw new Error(`${label}: HTTP/1.1 guard verification failed`);
  }
  return { source: patched, changed: edits.length > 0, required: true };
}
