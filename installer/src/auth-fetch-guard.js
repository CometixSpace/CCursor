/**
 * Auth REST 通道守卫 (Cursor 3.36.19+, renderer: desktop + glass).
 *
 * 3.36.19 起 CursorAuthenticationService 新增 fetchAuthEndpoint(url, init), 把原本直调
 * 浏览器 fetch 的 /auth/* REST 端点 (含 BASE_REDIRECT 的 /auth/full_stripe_profile、
 * /auth/stripe_profile 以及 BYOK_REDIRECT 的 /auth/has_valid_payment_method、/auth/logout)
 * 改为调用 helper(this.requestService, url, init), 且传入:
 *   { preserveNetworkErrors: true, disableRendererFallback: true }
 * 请求经 IPC (sharedProcessService.getChannel("request")) 落到独立 Shared Process 发出,
 * 完全绕过了 patch-inject.js 挂在渲染进程上的 globalThis.fetch 拦截, 导致:
 *   - /auth/full_stripe_profile 穿透官方返回真实 "free" 会员状态
 *   - 标题栏重新显示 upgrade-pro-button
 *   - 模型选择器经 refreshMembership() 二次核验后重新锁死并显示 lock-locked 图标
 *
 * 改写: 在 fetchAuthEndpoint(url, init) 函数体开头注入白名单判断, 仅当 URL 命中当前生效的
 * 渲染层 REST 路由表 (_restPaths, 初始为 BASE_REDIRECT, 随 SSE event:routes 热更新) 时转调
 * 已被包装的 globalThis.fetch(url, init); 未命中的官方鉴权端点仍走原 requestService IPC 链路。
 *
 *   fetchAuthEndpoint(e,t){return fKv(this.requestService,e,t)}
 *   ⇒ fetchAuthEndpoint(e,t){if(/*__byokAuthFetchGuard*\/typeof globalThis.__byokShouldRedirectRest==="function"&&globalThis.__byokShouldRedirectRest(e))return globalThis.fetch(e,t);return fKv(this.requestService,e,t)}
 *
 * 定位策略:
 *   - 仅当 bundle 含 fetchAuthEndpoint 或 disableRendererFallback 时启用 (fail-closed:
 *     若未来版本改名但仍保留 disableRendererFallback, 会抛错提醒更新而非静默跳过)
 *   - 扫描类方法定义 fetchAuthEndpoint(p0,p1){...}, 用 acorn 完整解析该方法 AST 并校验
 *     2 个 Identifier 形参 + 方法体引用 this.requestService, 不依赖任何混淆变量名
 *   - 改写后对整个方法重新解析 AST 校验
 */
import * as acorn from 'acorn';

export const AUTH_FETCH_GUARD_MARKER = '__byokAuthFetchGuard';
export const AUTH_FETCH_CHECK_FN = '__byokShouldRedirectRest';
export const AUTH_SVC_CAPTURE_MARKER = '__byokAuthSvcCapture';
export const AUTH_SVC_GLOBAL = '__byokAuthSvc';
const METHOD_NAME = 'fetchAuthEndpoint';
const METHOD_NEEDLE = `${METHOD_NAME}(`;
const FALLBACK_FINGERPRINT = 'disableRendererFallback';
const AUTH_REFRESH_NEEDLE = 'this.refreshMembership=';

function skipString(source, i) {
  const quote = source[i];
  i++;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    if (quote === '`' && ch === '$' && source[i + 1] === '{') {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        const c = source[i];
        if (c === '{') depth++;
        else if (c === '}') depth--;
        else if (c === '"' || c === "'" || c === '`') { i = skipString(source, i); continue; }
        i++;
      }
      continue;
    }
    i++;
  }
  return i;
}

/** 从方法名起点提取完整的 `fetchAuthEndpoint(a,b){...}` 源码边界 */
function extractMethodBounds(source, startOffset) {
  let i = startOffset + METHOD_NAME.length;
  const len = source.length;
  while (i < len && /\s/.test(source[i])) i++;
  if (source[i] !== '(') return null;

  let parenDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') { parenDepth--; if (parenDepth === 0) { i++; break; } }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    i++;
  }
  if (parenDepth !== 0) return null;

  while (i < len && /\s/.test(source[i])) i++;
  if (source[i] !== '{') return null;

  const openBrace = i;
  let braceDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) return { start: startOffset, openBrace, end: i + 1 };
    }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    else if (ch === '/' && i + 1 < len) {
      if (source[i + 1] === '/') { while (i < len && source[i] !== '\n') i++; continue; }
      if (source[i + 1] === '*') { i += 2; while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2; continue; }
    }
    i++;
  }
  return null;
}

function parseMethod(methodSource, label) {
  try {
    const ast = acorn.parse(`class _{${methodSource}}`, { ecmaVersion: 'latest', sourceType: 'script' });
    const cls = ast.body[0];
    const member = cls?.body?.body?.[0];
    if (!member || member.type !== 'MethodDefinition') return null;
    return member;
  }
  catch (error) {
    throw new Error(`${label}: ${METHOD_NAME} AST parse failed: ${error.message}`);
  }
}

/** 该 bundle 是否存在 3.36.19+ 的 Auth REST requestService 旁路 */
export function hasAuthFetchBypass(source) {
  return source.includes(METHOD_NEEDLE) || source.includes(FALLBACK_FINGERPRINT);
}

/** 是否已注入本守卫 */
export function isAuthFetchGuarded(source) {
  return source.includes(`/*${AUTH_FETCH_GUARD_MARKER}*/`)
    && source.includes(`globalThis.${AUTH_FETCH_CHECK_FN}`);
}

/**
 * 定位唯一的类方法定义 `fetchAuthEndpoint(urlParam, initParam){...}`。
 * 找不到或多处命中 → 抛错 (fail closed)。
 * @returns {{ start: number, openBrace: number, bodyStart: number, end: number, urlParam: string, initParam: string }}
 */
export function locateAuthFetchMethod(source, label) {
  const candidates = [];
  let pos = source.indexOf(METHOD_NEEDLE);
  while (pos !== -1) {
    // 排除 `this.fetchAuthEndpoint(` / `foo.fetchAuthEndpoint(` 等调用点与标识符后缀
    const prev = pos > 0 ? source[pos - 1] : '';
    if (prev !== '.' && !/[\w$]/.test(prev)) {
      const bounds = extractMethodBounds(source, pos);
      if (bounds) {
        const methodSource = source.slice(bounds.start, bounds.end);
        // 仅接受使用 this.requestService 的认证服务方法
        if (methodSource.includes('this.requestService')) {
          const member = parseMethod(methodSource, label);
          const fn = member?.value;
          if (
            member?.key?.type === 'Identifier'
            && member.key.name === METHOD_NAME
            && fn?.type === 'FunctionExpression'
            && fn.params.length === 2
            && fn.params[0].type === 'Identifier'
            && fn.params[1].type === 'Identifier'
            && fn.body?.type === 'BlockStatement'
          ) {
            candidates.push({
              start: bounds.start,
              openBrace: bounds.openBrace,
              bodyStart: bounds.openBrace + 1,
              end: bounds.end,
              urlParam: fn.params[0].name,
              initParam: fn.params[1].name,
            });
          }
        }
      }
    }
    pos = source.indexOf(METHOD_NEEDLE, pos + METHOD_NEEDLE.length);
  }

  if (candidates.length === 0) {
    throw new Error(`${label}: ${METHOD_NAME}(url, init) definition not found (shape changed; installer needs update)`);
  }
  if (candidates.length > 1) {
    throw new Error(`${label}: multiple ${METHOD_NAME} definitions (${candidates.length}) (shape changed; installer needs update)`);
  }
  return candidates[0];
}

/**
 * 注入 Auth REST 守卫: 命中 _restPaths 白名单时走渲染进程 globalThis.fetch, 其余原样走 requestService。
 * @returns {{ source: string, changed: boolean, urlParam?: string, initParam?: string }}
 */
export function guardAuthFetch(source, label) {
  if (!hasAuthFetchBypass(source) || isAuthFetchGuarded(source)) return { source, changed: false };
  const target = locateAuthFetchMethod(source, label);
  const { start, bodyStart, end, urlParam, initParam } = target;
  const snippet = `if(/*${AUTH_FETCH_GUARD_MARKER}*/typeof globalThis.${AUTH_FETCH_CHECK_FN}==="function"&&globalThis.${AUTH_FETCH_CHECK_FN}(${urlParam}))return globalThis.fetch(${urlParam},${initParam});`;
  const out = source.slice(0, bodyStart) + snippet + source.slice(bodyStart);

  // 局部 AST 校验: 确认改写后的整个方法语法正确且首语句为预期的 IfStatement -> ReturnStatement
  const patchedMethod = out.slice(start, end + snippet.length);
  const member = parseMethod(patchedMethod, `${label} (auth fetch guarded)`);
  const firstStmt = member?.value?.body?.body?.[0];
  if (!firstStmt || firstStmt.type !== 'IfStatement' || firstStmt.consequent?.type !== 'ReturnStatement') {
    throw new Error(`${label}: auth fetch guard verification failed`);
  }
  return { source: out, changed: true, urlParam, initParam };
}

/** 该 bundle 是否含 CursorAuthenticationService 的 refreshMembership 赋值 */
export function hasAuthServiceRefresh(source) {
  return source.includes(AUTH_REFRESH_NEEDLE);
}

/** 是否已注入 CursorAuthenticationService 实例引用捕获 */
export function isAuthServiceCaptured(source) {
  return source.includes(`/*${AUTH_SVC_CAPTURE_MARKER}*/`)
    && source.includes(`globalThis.${AUTH_SVC_GLOBAL}=this`);
}

function parseExprAt(source, offset, label, preserveParens = false) {
  try {
    let node = acorn.parseExpressionAt(source, offset, { ecmaVersion: 'latest', sourceType: 'script', preserveParens });
    if (node.type === 'SequenceExpression') node = node.expressions[0];
    return node;
  }
  catch (error) {
    throw new Error(`${label}: ${AUTH_REFRESH_NEEDLE} AST parse failed at ${offset}: ${error.message}`);
  }
}

/**
 * 定位 CursorAuthenticationService 构造函数中唯一的 `this.refreshMembership = async (...) => {...}`。
 * 找不到或多处命中 → 抛错 (fail closed)。
 * @returns {{ start: number, end: number, rhsType: string }}
 */
export function locateAuthServiceCapture(source, label) {
  const candidates = [];
  let pos = source.indexOf(AUTH_REFRESH_NEEDLE);
  while (pos !== -1) {
    const prev = pos > 0 ? source[pos - 1] : '';
    if (prev !== '.' && !/[\w$]/.test(prev)) {
      const node = parseExprAt(source, pos, label);
      if (
        node?.type === 'AssignmentExpression'
        && node.operator === '='
        && node.left?.type === 'MemberExpression'
        && !node.left.computed
        && node.left.object?.type === 'ThisExpression'
        && node.left.property?.type === 'Identifier'
        && node.left.property.name === 'refreshMembership'
        && (node.right?.type === 'ArrowFunctionExpression' || node.right?.type === 'FunctionExpression')
      ) {
        candidates.push({ start: node.start, end: node.end, rhsType: node.right.type });
      }
    }
    pos = source.indexOf(AUTH_REFRESH_NEEDLE, pos + AUTH_REFRESH_NEEDLE.length);
  }

  if (candidates.length === 0) {
    throw new Error(`${label}: ${AUTH_REFRESH_NEEDLE} assignment not found (shape changed; installer needs update)`);
  }
  if (candidates.length > 1) {
    throw new Error(`${label}: multiple ${AUTH_REFRESH_NEEDLE} assignments (${candidates.length}) (shape changed; installer needs update)`);
  }
  return candidates[0];
}

/**
 * 在 CursorAuthenticationService 构造期泄漏实例引用到 globalThis.__byokAuthSvc,
 * 供渲染层 SSE /byok/events open 时立即重置轮询退避并调用 refreshMembership(),
 * 避免冷启动阶段 BYOK server 尚未监听导致的 120–156s 指数退避窗口。
 * @returns {{ source: string, changed: boolean }}
 */
export function captureAuthServiceRef(source, label) {
  if (!hasAuthServiceRefresh(source) || isAuthServiceCaptured(source)) return { source, changed: false };
  const target = locateAuthServiceCapture(source, label);
  const original = source.slice(target.start, target.end);
  const wrapped = `(/*${AUTH_SVC_CAPTURE_MARKER}*/globalThis.${AUTH_SVC_GLOBAL}=this,${original})`;
  const out = source.slice(0, target.start) + wrapped + source.slice(target.end);

  const verify = parseExprAt(out, target.start, `${label} (auth svc captured)`, true);
  const exprs = verify?.type === 'ParenthesizedExpression' && verify.expression?.type === 'SequenceExpression'
    ? verify.expression.expressions
    : null;
  if (
    verify?.end !== target.start + wrapped.length
    || !exprs
    || exprs.length !== 2
    || exprs[0].type !== 'AssignmentExpression'
    || exprs[1].type !== 'AssignmentExpression'
  ) {
    throw new Error(`${label}: auth service capture AST verification failed`);
  }
  return { source: out, changed: true };
}
