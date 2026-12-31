/**
 * Renderer Hook Injection — AST-based
 *
 * 从 patcher/src/inject.js 移植，与原版逻辑完全一致。
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as acorn from 'acorn';
import { createBackup } from './backup.js';
import { guardAgentHostTopology, hasAgentHostTopology, isAgentHostTopologyGuarded } from './agent-host-topology.js';
import {
  captureAuthServiceRef,
  guardAuthFetch,
  hasAuthFetchBypass,
  hasAuthServiceRefresh,
  isAuthFetchGuarded,
  isAuthServiceCaptured,
} from './auth-fetch-guard.js';
import { hasMessageEditFileDrop, isMessageEditFileDropPatched, patchMessageEditFileDrop } from './message-edit-file-drop.js';
import { updateChecksums } from './checksum.js';
import { loadRoutes } from './routes.js';
import { BASE_REDIRECT } from './defaults.js';
import { DEFAULT_REDIRECT } from './defaults.js';

const HOOK_MARKER = '__byokWrapTransport';
const HOOK_SOURCE_MARKER = 'CURSOR-BYOK-HOOK-START';
const HOOK_CALL_SITE = `typeof globalThis.${HOOK_MARKER}==="function"?globalThis.${HOOK_MARKER}(`;

/** Verify both the prepended payload and the active Connect transport call site. */
export function isInjectPatched(code) {
  return code.slice(0, 120000).includes(`/* ${HOOK_SOURCE_MARKER} */`)
    && code.includes(HOOK_CALL_SITE);
}

// hook payload 修订号: payload 行为变化时递增, 让已安装的旧 hook 被识别为「过期」(isInjectPatched 只看标记)
//   rev2: glass 窗口 renderer 层 ConnectRPC 路由 (rpc-routes 事件 + 本地 Connect unary / server-streaming)
//   rev3: 远端窗口 agent host 拓扑守卫 (__byokAgentHostTopology, PR #33; 见 agent-host-topology.js)
//   rev4: molten Agent Window (3.26.16+ gate molten_agents_window): 模型选择器搜索行改用结构锚点
//         [data-component="menu-filter-input"] input (molten 中文 placeholder 是「搜索模型」),
//         __byokRefreshModels 增加 __byokMoltenRefreshModels 分支 (molten 无 aiService.refreshDefaultModels)
//   rev5: Auth REST 通道守卫 (3.36.19+): CursorAuthenticationService.fetchAuthEndpoint 改走
//         requestService IPC + disableRendererFallback, 暴露 __byokShouldRedirectRest 配合
//         auth-fetch-guard 把命中 _restPaths 的 /auth/* 导回渲染进程 globalThis.fetch
//   rev6: Agent Window (Molten / Glass) 设置页挂载独立 Cursor++ Tab (同源 /byok/panel iframe + 主题同步)
//   rev7: 历史消息编辑框支持 Cursor 编辑器内拖入的文件引用 (见 message-edit-file-drop.js)
export const HOOK_PAYLOAD_REV = '__byokHookRev7';
export function isInjectCurrent(code) {
  return isInjectPatched(code) && code.slice(0, 200000).includes(HOOK_PAYLOAD_REV)
    && (!hasAgentHostTopology(code) || isAgentHostTopologyGuarded(code))
    && (!hasAuthFetchBypass(code) || isAuthFetchGuarded(code))
    && (!hasAuthServiceRefresh(code) || isAuthServiceCaptured(code))
    && (!hasMessageEditFileDrop(code) || isMessageEditFileDropPatched(code));
}
// ConnectRPC 客户端模块的 esbuild 注册键。
//
// 3.17.8 起构建把模块路径从完整路径缩短成纯文件名:
//   ≤3.16.29  "out-build/external/bufbuild/connect/callback-client.js"
//   ≥3.17.8   "callback-client.js"
// 同一次变更让 bundle 里的 "bufbuild" 从 106 处降到 3 处、"connectrpc" 归零 ——
// 是构建配置改了,不是换掉了 ConnectRPC 库(BiDiStreaming/ServerStreaming 数量不变)。
//
// 所以锚点只取文件名部分: 对新版精确命中,对旧版作为完整路径的后缀同样命中,
// 一份锚点覆盖两种形态。
const ANCHORS = [
  'callback-client.js',
  'promise-client.js',
];
const SCAN_WINDOW = 2000;

// ---- string scanning (与原版一致) ----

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

function extractFunction(source, startOffset) {
  let i = startOffset;
  const len = source.length;
  while (i < len && source[i] !== '(') i++;
  if (i >= len) return null;
  let parenDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') { parenDepth--; if (parenDepth === 0) { i++; break; } }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    i++;
  }
  while (i < len && source[i] !== '{') i++;
  if (i >= len) return null;
  let braceDepth = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '{') braceDepth++;
    else if (ch === '}') { braceDepth--; if (braceDepth === 0) return { start: startOffset, end: i + 1 }; }
    else if (ch === '"' || ch === "'" || ch === '`') { i = skipString(source, i); continue; }
    else if (ch === '/' && i + 1 < len) {
      if (source[i + 1] === '/') { while (i < len && source[i] !== '\n') i++; continue; }
      if (source[i + 1] === '*') { i += 2; while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2; continue; }
    }
    i++;
  }
  return null;
}

function findFunctionStarts(source, from, windowSize) {
  const results = [];
  const end = Math.min(from + windowSize, source.length);
  let i = from;
  while (i < end) {
    const idx = source.indexOf('function ', i);
    if (idx === -1 || idx >= end) break;
    if (idx > 0 && /[\w$]/.test(source[idx - 1])) { i = idx + 9; continue; }
    results.push(idx);
    i = idx + 9;
  }
  return results;
}

// ---- hook payload ----
//
// 注入到 workbench renderer 的 IIFE,职责:
//   1. wrap ConnectRPC transport (__byokWrapTransport) — 观察 + 发往 collector
//   2. REST 端点重定向到本地 BYOK server
//   3. __byokRefreshModels —— 主动触发模型列表刷新 (借用 captureAiServiceRef
//      在 workbench.js 里泄漏到 globalThis 的 aiService 引用)
//   4. setInterval 轮询本地 server /byok/refresh-signal,counter 变化时调
//      __byokRefreshModels(),实现 toggle BYOK Mode 后自动刷新模型选择器
//   5. (glass 窗口) renderer 层 ConnectRPC 路由 —— 命中 SSE rpc-routes 规则的 unary / server-streaming
//      RPC 直接以 Connect 协议 (binary) 发往本地 BYOK server, 不经 Cursor transport。
//      原因: Agent Window 实测整窗 ConnectRPC 未经扩展宿主 HTTP/1.1 路由 (Issue #34 / PR #38),
//      transport 包装层是所有 provider 实现都必经之处; IDE 窗口仍走原链路 (已验证可用), 不改动。
//      仅网络不可达时回落 Cursor transport; 服务端业务错误照常抛出。
//   6. glass 侧边栏 BYOK 按钮: 按当前显示状态发送目标值 (POST /byok/mode, 幂等),
//      旧版 server 返回 404 时回落 /byok/toggle —— 一次点击被重复处理时不再「关了又开」。
//   7. __byokAgentHostTopology —— 远端窗口 (Remote-SSH / WSL / Dev Container) 且 BYOK 开时,
//      把 Cursor 的 agent host 拓扑决定改为 legacy: 远端的 cursor-agent-host 够不到本机 BYOK server
//      (PR #33)。拓扑在窗口启动时只决定一次, 早于扩展激活与 SSE 连接, 因此 BYOK 状态取自
//      localStorage 里上次 rpc-routes 推送记下的值, 缺失时用安装时 routes.json 的状态。
//      本地窗口与 BYOK 关闭时返回 Cursor 原值, 不改变官方拓扑。

/**
 * @param {boolean} hasGlass  应用是否带独立 glass bundle
 * @param {string} label      注入目标: 'desktop' | 'glass' (glass 启用 renderer 层 RPC 路由)
 */
export function buildHookPayload(hasGlass, label) {
  const routes = loadRoutes();
  const BYOK_HOST = routes.server.host;
  const BYOK_PORT = routes.server.port;
  const COLLECTOR_HOST = routes.collector.host;
  const COLLECTOR_PORT = routes.collector.port;
  // REST redirect 初始列表仅含 BASE_REDIRECT (stripe profile stub),
  // 保证 Cursor 启动时 /auth/poll 等登录关键端点不被拦截。
  // 完整 BYOK 列表由 server 就绪后通过 SSE event:routes 推送。
  const restRedirects = BASE_REDIRECT.filter(r => r.startsWith('REST:')).map(r => r.slice(5));
  const restListJson = JSON.stringify(restRedirects);
  // 安装时的 BYOK 状态 (含 ConnectRPC 规则即为开): 仅作 localStorage 尚无记录时的拓扑决策兜底
  const installByokOn = routes.redirect.some(r => !r.startsWith('REST:'));

  // 主体: collector observation + transport wrap + REST 重定向
  // unary/stream 包装中, 在调原始 transport 之前向 headers 注入 x-client-wid,
  // 后续 server 端直接从请求头读取, 无需 clientKey 映射。
  const main = `(function(){if(globalThis.__byokReady)return;globalThis.__byokReady=true;var _hasGlass=${hasGlass ? 'true' : 'false'};var _q=globalThis.__byokQueue=[];var _collectorUrl="http://${COLLECTOR_HOST}:${COLLECTOR_PORT}";var _byokUrl="http://${BYOK_HOST}:${BYOK_PORT}";var _sending=false;var _down=false;var _restPaths=${restListJson};var _restSet=new Set(_restPaths);globalThis.__byokShouldRedirectRest=function(u){var s=typeof u==="string"?u:(typeof URL!=="undefined"&&u instanceof URL?u.href:(u&&typeof u.url==="string"?u.url:""));if(!s)return false;for(var i=0;i<_restPaths.length;i++)if(s.indexOf(_restPaths[i])!==-1)return true;return false};var _isGlassWindow=${label === 'glass' ? 'true' : 'false'};var _rpcRules=new Set();var __byokRev="${HOOK_PAYLOAD_REV}";var _byokModeKey="__byokModeLastKnown";var _byokTopology=null;function __byokModeOn(){try{var v=localStorage.getItem(_byokModeKey);if(v==="1")return true;if(v==="0")return false}catch(x){}return ${installByokOn ? 'true' : 'false'}}globalThis.__byokAgentHostTopology=function(enabled){if(!enabled)return enabled;var ra="";try{var cfg=globalThis.vscode&&globalThis.vscode.context&&globalThis.vscode.context.configuration();ra=cfg&&cfg.remoteAuthority||""}catch(x){}if(!ra)return enabled;var on=__byokModeOn();_byokTopology={remote:ra,byokOn:on};console.log("[BYOK] remote window ("+ra+"), BYOK "+(on?"ON: agent host topology \\u2192 legacy (remote agent host cannot reach the local BYOK server)":"OFF: agent host topology unchanged"));return on?false:enabled};function __byokRpcRouted(svc,mtd){return _isGlassWindow&&_rpcRules.size>0&&(_rpcRules.has(svc)||_rpcRules.has(svc+"/"+mtd))}var __byokCodes={canceled:1,unknown:2,invalid_argument:3,deadline_exceeded:4,not_found:5,already_exists:6,permission_denied:7,resource_exhausted:8,failed_precondition:9,aborted:10,out_of_range:11,unimplemented:12,internal:13,unavailable:14,data_loss:15,unauthenticated:16};function __byokConnectError(code,msg){var c=typeof code==="number"?code:(__byokCodes[code]||2);var err=new Error("[BYOK local] "+(code||"unknown")+": "+(msg||""));err.name="ConnectError";err.code=c;err.rawMessage=msg||"";err.metadata=new Headers();err.details=[];return err}function __byokHttpCode(st){return st===400?3:st===401?16:st===403?7:st===404?12:st===408?4:(st===429||st===502||st===503||st===504)?14:2}function __byokToMsg(type,a){return a&&typeof a.toBinary==="function"?a:new type(a||{})}async function __byokLocalFetch(e,r,i,o,s,body,streaming){var h=new Headers(s instanceof Headers?s:(s||{}));h.delete("content-length");h.delete("content-encoding");h.set("content-type",streaming?"application/connect+proto":"application/proto");h.set("connect-protocol-version","1");if(o)h.set("connect-timeout-ms",String(o));var sig=i;if(o&&typeof AbortSignal!=="undefined"&&AbortSignal.timeout){var ts=AbortSignal.timeout(o);sig=i&&AbortSignal.any?AbortSignal.any([i,ts]):(i||ts)}try{return await fetch(_byokUrl+"/"+e.typeName+"/"+r.name,{method:"POST",headers:h,body:body,signal:sig})}catch(x){if(sig&&sig.aborted)throw x;var ne=new Error("BYOK local RPC unreachable: "+(x&&x.message||x));ne.__byokNetwork=true;throw ne}}async function __byokLocalError(resp){var txt="";try{txt=await resp.text()}catch(x){}var j=null;try{j=JSON.parse(txt)}catch(x){}return __byokConnectError(j&&j.code||__byokHttpCode(resp.status),j&&j.message||txt||resp.statusText)}function __byokTrailers(hdrs){var t=new Headers();hdrs.forEach(function(v,k){if(k.indexOf("trailer-")===0)t.set(k.slice(8),v)});return t}async function __byokLocalUnary(e,r,i,o,s,a){var resp=await __byokLocalFetch(e,r,i,o,s,__byokToMsg(r.I,a).toBinary(),false);if(!resp.ok)throw await __byokLocalError(resp);var buf=new Uint8Array(await resp.arrayBuffer());return{stream:false,service:e,method:r,header:resp.headers,message:r.O.fromBinary(buf),trailer:__byokTrailers(resp.headers)}}async function __byokLocalServerStream(e,r,i,o,s,a){var first=null;for await(var m of a){first=m;break}var bin=__byokToMsg(r.I,first).toBinary();var env=new Uint8Array(5+bin.length);new DataView(env.buffer).setUint32(1,bin.length);env.set(bin,5);var resp=await __byokLocalFetch(e,r,i,o,s,env,true);if(!resp.ok)throw await __byokLocalError(resp);var trailer=new Headers();async function* iter(){var reader=resp.body.getReader();var buf=new Uint8Array(0);for(;;){while(buf.length>=5){var len=new DataView(buf.buffer,buf.byteOffset,buf.byteLength).getUint32(1);if(buf.length<5+len)break;var flags=buf[0];var data=buf.slice(5,5+len);buf=buf.slice(5+len);if(flags&2){var end={};try{end=JSON.parse(new TextDecoder().decode(data)||"{}")}catch(x){}if(end.metadata)for(var k in end.metadata)(end.metadata[k]||[]).forEach(function(v){trailer.append(k,v)});if(end.error)throw __byokConnectError(end.error.code,end.error.message);return}yield r.O.fromBinary(data)}var rd=await reader.read();if(rd.done){if(buf.length)throw __byokConnectError("data_loss","truncated BYOK stream");return}var nb=new Uint8Array(buf.length+rd.value.length);nb.set(buf);nb.set(rd.value,buf.length);buf=nb}}return{stream:true,service:e,method:r,header:resp.headers,message:iter(),trailer:trailer}}function __byokLog(e){if(_down)return;e._t=Date.now();_q.push(e);if(!_sending)_flush()}function _flush(){if(_down||!_q.length){_sending=false;return}_sending=true;var batch=_q.splice(0,50);fetch(_collectorUrl+"/hook",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(batch)}).then(function(){}).catch(function(){_down=true;_q.length=0;console.warn("[BYOK] Collector not reachable at "+_collectorUrl+", logging disabled for this session")}).finally(function(){if(!_down)setTimeout(_flush,100);else _sending=false})}function __byokMsgToJson(e){if(!e)return null;try{if(typeof e.toJson==="function")return e.toJson()}catch(x){}try{if(typeof e.toJsonString==="function")return JSON.parse(e.toJsonString())}catch(x){}return e}function __byokHeadersToObj(e){if(!e)return{};try{if(e instanceof Headers)return Object.fromEntries(e)}catch(x){}return typeof e==="object"?e:{}}function __byokCloneBody(r){if(!r.body)return Promise.resolve(null);try{return r.clone().text()}catch(e){return Promise.resolve(null)}}function __byokInjectWid(hdrs){var wid=typeof window!=="undefined"&&window.vscodeWindowId;if(typeof wid!=="number")return hdrs;var widStr=String(wid);try{if(hdrs&&typeof hdrs.set==="function"){hdrs.set("x-client-wid",widStr);return hdrs}if(hdrs&&typeof hdrs==="object"&&!Array.isArray(hdrs)){hdrs["x-client-wid"]=widStr;return hdrs}if(Array.isArray(hdrs)){hdrs.push(["x-client-wid",widStr]);return hdrs}}catch(e){}var h=new Headers();h.set("x-client-wid",widStr);return h}globalThis.__byokWrapTransport=function(t,n){return{unary:async function(e,r,i,o,s,a,c){s=__byokInjectWid(s);var u=Math.random().toString(36).slice(2,10),l=Date.now();__byokLog({type:"unary_req",id:u,svc:e.typeName,mtd:r.name,hdr:__byokHeadersToObj(s),msg:__byokMsgToJson(a)});if(__byokRpcRouted(e.typeName,r.name)){try{var ld=await __byokLocalUnary(e,r,i,o,s,a);__byokLog({type:"unary_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,msg:__byokMsgToJson(ld.message)});return ld}catch(lx){if(!(lx&&lx.__byokNetwork)){__byokLog({type:"unary_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,err:lx&&lx.message||String(lx),code:lx&&lx.code});throw lx}console.warn("[BYOK] "+lx.message+" \u2014 falling back to Cursor transport")}}try{var d=await t.unary(e,r,i,o,s,a,c);__byokLog({type:"unary_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,msg:__byokMsgToJson(d.message)});return d}catch(d){__byokLog({type:"unary_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,err:d?.message||String(d),code:d?.code});throw d}},stream:async function(e,r,i,o,s,a,c){s=__byokInjectWid(s);var u=Math.random().toString(36).slice(2,10),l=Date.now();__byokLog({type:"stream_req",id:u,svc:e.typeName,mtd:r.name,hdr:__byokHeadersToObj(s)});if(r.kind===1&&__byokRpcRouted(e.typeName,r.name)){try{var ls=await __byokLocalServerStream(e,r,i,o,s,a);__byokLog({type:"stream_res",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true});return ls}catch(lx){__byokLog({type:"stream_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,local:true,err:lx&&lx.message||String(lx),code:lx&&lx.code});if(lx&&lx.__byokNetwork)throw __byokConnectError("unavailable",lx.message);throw lx}}var f=(async function*(){var t=0;for await(var n of a){__byokLog({type:"stream_in",id:u,svc:e.typeName,mtd:r.name,idx:t++,msg:__byokMsgToJson(n)});yield n}})();try{var d=await t.stream(e,r,i,o,s,f,c),h=d.message;d.message=(async function*(){var t=0;for await(var n of h){__byokLog({type:"stream_out",id:u,svc:e.typeName,mtd:r.name,idx:t++,msg:__byokMsgToJson(n)});yield n}__byokLog({type:"stream_end",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,chunks:t})})();return d}catch(d){__byokLog({type:"stream_err",id:u,dur:Date.now()-l,svc:e.typeName,mtd:r.name,err:d?.message||String(d),code:d?.code});throw d}}}};if(_restPaths.length>0){var _origFetch=globalThis.fetch;globalThis.fetch=function(){var args=Array.prototype.slice.call(arguments);var urlArg=args[0];var u=typeof urlArg==="string"?urlArg:(typeof URL!=="undefined"&&urlArg instanceof URL?urlArg.href:(urlArg instanceof Request?urlArg.url:""));var init=args[1]||{};for(var i=0;i<_restPaths.length;i++){if(u.indexOf(_restPaths[i])!==-1){var id=Math.random().toString(36).slice(2,10);var ts=Date.now();var reqMethod=init.method||(urlArg instanceof Request?urlArg.method:"GET")||"GET";var reqHeaders=__byokHeadersToObj(urlArg instanceof Request?urlArg.headers:init.headers);var reqBody=urlArg instanceof Request&&urlArg.body?urlArg.body:(init.body||null);var path=_restPaths[i];var newUrl=_byokUrl+(u.match(/^https?:\\/\\/[^/]*/)?u.replace(/^https?:\\/\\/[^/]*/,""):"/");__byokLog({type:"rest_redirect",id:id,path:path,originalUrl:u,redirectUrl:newUrl,method:reqMethod,reqHeaders:reqHeaders,reqBody:reqBody});var newInit=Object.assign({},init);newInit.headers=__byokInjectWid(newInit.headers);var newArgs=[newUrl,newInit];for(var j=2;j<args.length;j++)newArgs.push(args[j]);return _origFetch.apply(globalThis,newArgs).then(function(resp){var r=resp.clone();__byokLog({type:"rest_response",id:id,path:path,status:r.status,resHeaders:__byokHeadersToObj(r.headers)});__byokCloneBody(r).then(function(text){if(text){__byokLog({type:"rest_body",id:id,path:path,body:text})}}).catch(function(){});return resp}).catch(function(err){__byokLog({type:"rest_error",id:id,path:path,error:err?.message||String(err)});throw err})}}if(u.indexOf(_byokUrl)===0){var nInit=Object.assign({},init);nInit.headers=__byokInjectWid(nInit.headers);var nArgs=[urlArg,nInit];for(var k=2;k<args.length;k++)nArgs.push(args[k]);return _origFetch.apply(globalThis,nArgs)}return _origFetch.apply(globalThis,arguments)}}`;

  // 模型列表刷新机制
  // __byokAiSvc 由 captureAiServiceRef 在 workbench.js 字符串重写时泄漏到 globalThis,
  // 启动期 chat panel 挂载/登录监听首次执行 refreshDefaultModels 时即赋值。
  // 兜底: aiService 引用未捕获时尝试 DOM 点击 [title="Refresh model list"] 按钮。
  //
  // 通知通道: EventSource 订阅 /byok/events, server 在 bumpRefreshSignal 时推送 "event: refresh",
  // 替代了早期的 3s 轮询 /byok/refresh-signal 方案。EventSource 会自动重连。
  // Model Picker "Refresh Models" 按钮注入
  //
  // 监听 .ui-model-picker__menu 出现 → 在 "Add Models" 同级位置注入 "Refresh Models" 选项。
  // 使用 ui-model-picker__user-action-item 类复用原生样式。
  // 点击触发 __byokRefreshModels() 刷新模型列表。
  // Editor Window / Agent Window 均生效。
  // 在模型选择器搜索框右侧注入 Refresh 按钮。
  // 搜索框结构: div.ui-palette-input-wrapper[cmdk-input-wrapper] > icon + input
  // 在 wrapper 末尾追加 button，flex 布局自动排右。
  // 使用 __icon-button 原生样式 (16px, transparent bg, cursor:pointer)。
  // molten Agent Window (3.34.23+/3.35.11): 模型选择器搜索行是
  // [data-component="menu-filter-input"] > [data-component="menu-filter-input-row"] > .ui-input-group > input,
  // placeholder 经 i18n 本地化 (zh-CN 为「搜索模型」), 旧 placeholder 选择器匹配不到, 优先用结构锚点。
  // 参数菜单里的筛选框在 [data-component="menu-type-to-filter"] 下 (disabled), 不在选择器内, 不会误插。
  const pickerRefresh = `(function(){if(!document.body)return;var _prObs=new MutationObserver(function(){var inp=document.querySelector('[data-component="menu-filter-input"] input')||document.querySelector('input[placeholder="Search models"]');if(!inp)return;var wrap=inp.closest(".ui-input-group");if(!wrap||wrap.querySelector("#byok-refresh-btn"))return;var btn=document.createElement("button");btn.type="button";btn.id="byok-refresh-btn";var _rDonor=_hasGlass?document.querySelector("button.ui-icon-button"):null;btn.className=_rDonor?_rDonor.className:"ui-icon-button";btn.dataset.variant="default";btn.dataset.size="sm";btn.setAttribute("aria-label","Refresh Models");btn.style.cssText="margin-right:4px;flex-shrink:0;cursor:pointer;";btn.textContent="\\u21BB";btn.addEventListener("click",function(ev){ev.stopPropagation();globalThis.__byokRefreshModels&&globalThis.__byokRefreshModels();console.log("[BYOK] manual refresh from picker")});wrap.appendChild(btn)});_prObs.observe(document.body,{childList:true,subtree:true})})();`;

  // Glass sidebar BYOK 状态指示器
  //
  // Agent Window (glass mode) 没有 VS Code 状态栏。
  // 通过 MutationObserver 等待 glass sidebar footer 渲染后注入。
  //
  // 3.7 (desktop bundle 内的 glass panel):
  //   glass-sidebar-footer-bar > ... + glass-sidebar-footer-actions-right
  //   注入到 actions-right 开头 (insertBefore firstChild)
  //   样式: ui-icon-button size=lg, 原始 flex 布局自动适配
  //
  // 3.8+ (独立 glass / molten bundle):
  //   [data-component="glass-sidebar-footer"] > [data-account-bar] > (accountTrigger, trailingDiv)
  //   其中 trailingDiv (display:flex; align-items:center; flex-shrink:0; gap:6px) 包含
  //   可选 update 按钮 + R5 portal <span> > D_.Trigger tooltip <span> > button.ui-icon-button。
  //   必须挂载到 trailingDiv 内作为 R5 <span> 的前一个同级兄弟 (脱离 Tooltip Trigger <span>),
  //   避免 hover BYOK 按钮时同时触发原生「自定义侧边栏 ⌥⌘F」Tooltip 两重响应。
  const glassStatus = `(function(){var _bEl=null,_bTip=null,_bSrv=false,_bMode=false;function _bTipText(){return(_bSrv?"Server online":"Server offline")+" \\u00B7 "+(_bMode?"BYOK ON":"BYOK OFF")}function _bCreate(){var e=document.createElement("button");e.type="button";e.id="byok-glass-status";e.setAttribute("data-sidebar-arrow-stop","");if(_hasGlass){e.style.cssText="display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;height:24px;padding:0 6px;margin:0;border:none;border-radius:var(--cursor-radius-base,6px);background:transparent;color:var(--cursor-text-secondary,inherit);font-family:inherit;font-size:11px;font-weight:500;line-height:1;gap:3px;white-space:nowrap;flex-shrink:0;cursor:pointer;user-select:none;transition:background-color 120ms ease,color 120ms ease;"}else{e.className="ui-icon-button";e.dataset.variant="default";e.dataset.size="lg";e.style.cssText="font-size:11px;gap:3px;width:auto;white-space:nowrap;"}e.addEventListener("click",function(ev){ev.stopPropagation();_bHideTip();var target=_bMode?0:1;fetch(_byokUrl+"/byok/mode",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({byokMode:target,source:"glass"})}).then(function(r){return r.status===404?fetch(_byokUrl+"/byok/toggle",{method:"POST"}):r}).then(function(r){return r.json()}).then(function(d){console.log("[BYOK] mode \\u2192",d.byokMode?"ON":"OFF",d.changed===false?"(unchanged)":"")}).catch(function(err){console.warn("[BYOK] mode change failed:",err&&err.message||err)})});e.addEventListener("mouseenter",function(){if(_hasGlass){e.style.background="var(--cursor-bg-hover,rgba(128,128,128,0.14))";e.style.color="var(--cursor-text-primary,inherit)"}_bShowTip()});e.addEventListener("mouseleave",function(){if(_hasGlass){e.style.background="transparent";e.style.color="var(--cursor-text-secondary,inherit)"}_bHideTip()});e.addEventListener("blur",function(){if(_hasGlass){e.style.background="transparent";e.style.color="var(--cursor-text-secondary,inherit)"}_bHideTip()});return e}function _bShowTip(){if(_bTip||!_bEl||!document.contains(_bEl))return;var t=document.createElement("div");t.className="ui-tooltip";t.setAttribute("role","tooltip");t.style.cssText="position:fixed;z-index:99999;pointer-events:none;box-sizing:border-box;width:max-content;max-width:320px;background:var(--cursor-bg-elevated);color:var(--cursor-text-primary);border:var(--ui-tooltip-border-width,1px) solid var(--cursor-stroke-primary);border-radius:var(--ui-tooltip-border-radius,var(--cursor-radius-lg));box-shadow:var(--ui-tooltip-box-shadow,var(--cursor-box-shadow-popup));padding:var(--ui-tooltip-padding-y,var(--cursor-spacing-1-5)) var(--ui-tooltip-padding-x,var(--cursor-spacing-2-5));font-size:var(--ui-tooltip-font-size,var(--cursor-font-size-base));line-height:var(--ui-tooltip-line-height,var(--cursor-line-height-base));letter-spacing:var(--ui-tooltip-letter-spacing,var(--cursor-letter-spacing-base));white-space:nowrap;";t.textContent=_bTipText();document.body.appendChild(t);var r=_bEl.getBoundingClientRect();var tw=t.offsetWidth,th=t.offsetHeight;var vw=(typeof window!=="undefined"&&window.innerWidth)||9999;var left=Math.round(Math.max(8,Math.min(vw-tw-8,r.left+r.width/2-tw/2)));var top=Math.round(Math.max(8,r.top-th-6));t.style.left=left+"px";t.style.top=top+"px";_bTip=t}function _bHideTip(){if(_bTip){_bTip.remove();_bTip=null}}function _bRender(){if(!_bEl)return;var icon=_bSrv?"\\u2713":"\\u2717";var glyph=_bMode?"\\u25C9":"\\u25CB";_bEl.textContent=icon+" BYOK "+glyph;_bEl.setAttribute("aria-label",_bTipText());if(_bTip)_bTip.textContent=_bTipText()}function _bInject(){if(_bEl&&document.contains(_bEl))return;_bHideTip();var existing=document.getElementById("byok-glass-status");if(existing){_bEl=existing;_bRender();return}var footer=document.querySelector('[data-component="glass-sidebar-footer"]');if(footer){var bar=footer.querySelector('[data-account-bar]');var gear=(bar||footer).querySelector("button.ui-icon-button");var trailing=bar&&bar.lastElementChild;if(bar&&trailing&&trailing!==bar.firstElementChild&&trailing.tagName==="DIV"){var slot=null;if(gear&&trailing.contains(gear)){slot=gear;while(slot.parentElement&&slot.parentElement!==trailing)slot=slot.parentElement}_bEl=_bCreate();_bRender();trailing.insertBefore(_bEl,slot||trailing.firstChild);return}if(gear){var host=gear.closest&&gear.closest("div");if(host&&footer.contains(host)){var ref=gear;while(ref.parentElement&&ref.parentElement!==host)ref=ref.parentElement;_bEl=_bCreate();_bRender();host.insertBefore(_bEl,ref);return}if(gear.parentElement){_bEl=_bCreate();_bRender();gear.parentElement.insertBefore(_bEl,gear);return}}}var trigger=document.querySelector(".glass-sidebar-footer-account-trigger");var endIcon=trigger&&trigger.querySelector(".ui-sidebar-menu-button-end");if(trigger&&endIcon){_bEl=_bCreate();_bRender();trigger.insertBefore(_bEl,endIcon);return}var actOld=document.querySelector(".glass-sidebar-footer-actions-right");if(actOld){_bEl=_bCreate();_bRender();actOld.insertBefore(_bEl,actOld.firstChild)}}if(document.body){var _bObs=new MutationObserver(function(){_bInject()});_bObs.observe(document.body,{childList:true,subtree:true});_bInject()}globalThis.__byokGlassStatus=function(srv,mode){if(srv!==void 0)_bSrv=srv;if(mode!==void 0)_bMode=mode;_bRender();globalThis.__byokSettingsStatus&&globalThis.__byokSettingsStatus(_bSrv,_bMode)}})();`;

  // Agent Window (Molten & legacy Glass) 设置页独立 Cursor++ Tab
  //
  // 通过非破坏性方式在设置侧栏末尾挂载 "Cursor++" 导航项, 点击时以 CSS 隐藏原生
  // [data-component="glass-settings-tab"] 并在 [data-component="glass-settings-panel"] 内
  // 展示同源 iframe (http://127.0.0.1:39831/byok/panel), 100% 复用 Editor 侧边栏 UI。
  // 全程仅用 createElement / createElementNS / textContent (零 innerHTML, 兼容 Trusted Types),
  // 不修改 React 管理的子节点索引或属性, 避免 React 19 协调异常。
  const settingsTab = `(function(){if(!_hasGlass||!document.body)return;var _sOpen=false,_sSrv=false,_sMode=false,_sTabAtOpen=null,_sFrame=null,_sNavBtn=null,_sDot=null,_sHost=null,_sContentH=0,_sScroller=null,_sVpRaf=0;var _SVG="http://www.w3.org/2000/svg";function _sEnsureStyle(){if(document.getElementById("byok-settings-style"))return;var st=document.createElement("style");st.id="byok-settings-style";st.textContent='[data-component="glass-settings-panel"][data-byok-open="1"]{display:flex!important;flex-direction:column!important;align-items:stretch!important;justify-content:flex-start!important;padding:0!important;}[data-component="glass-settings-panel"][data-byok-open="1"]>[data-component="glass-settings-tab"]{display:none!important;}[data-byok-nav-active="1"] [data-item-id] [aria-current="page"]{background:transparent!important;color:var(--cursor-text-secondary,inherit)!important;}#byok-settings-nav-btn{display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 8px;border:none;border-radius:var(--cursor-radius-base,6px);background:transparent;color:var(--cursor-text-secondary,inherit);font-family:inherit;font-size:13px;font-weight:500;line-height:1;cursor:pointer;text-align:left;user-select:none;transition:background-color 120ms ease,color 120ms ease;}#byok-settings-nav-btn:hover{background:var(--cursor-bg-hover,rgba(128,128,128,0.12));color:var(--cursor-text-primary,inherit);}#byok-settings-nav-btn[data-active="1"]{background:var(--cursor-bg-tertiary,var(--cursor-bg-hover,rgba(128,128,128,0.16)));color:var(--cursor-text-primary,inherit);}#byok-settings-host{display:none;width:100%;flex-direction:column;overflow:hidden;}[data-component="glass-settings-panel"][data-byok-open="1"]>#byok-settings-host{display:flex!important;}';document.head&&document.head.appendChild(st)}function _sMakeIcon(){var svg=document.createElementNS(_SVG,"svg");svg.setAttribute("width","14");svg.setAttribute("height","14");svg.setAttribute("viewBox","0 0 16 16");svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");svg.setAttribute("stroke-width","1.5");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");svg.style.flexShrink="0";var paths=["M3 4.5h10","M3 8h10","M3 11.5h10"];for(var i=0;i<paths.length;i++){var p=document.createElementNS(_SVG,"path");p.setAttribute("d",paths[i]);svg.appendChild(p)}var dots=[[6,4.5],[10.5,8],[7.5,11.5]];for(var j=0;j<dots.length;j++){var c=document.createElementNS(_SVG,"circle");c.setAttribute("cx",String(dots[j][0]));c.setAttribute("cy",String(dots[j][1]));c.setAttribute("r","1.6");c.setAttribute("fill","var(--cursor-bg-sidebar,var(--cursor-bg-primary,#181818))");svg.appendChild(c)}return svg}function _sPick(cs,names,fb){for(var i=0;i<names.length;i++){var v=cs.getPropertyValue(names[i]);if(v&&v.trim())return v.trim()}return fb||""}function _sReadTheme(){var cs=getComputedStyle(document.documentElement);var bcs=getComputedStyle(document.body);return{"--vscode-font-family":bcs.fontFamily||"-apple-system,BlinkMacSystemFont,sans-serif","--vscode-editor-font-family":_sPick(cs,["--cursor-font-mono","--vscode-editor-font-family"],"ui-monospace,SFMono-Regular,Menlo,monospace"),"--vscode-sideBar-background":_sPick(cs,["--cursor-bg-primary","--cursor-bg-editor"]),"--vscode-editor-background":_sPick(cs,["--cursor-bg-card","--cursor-bg-secondary","--cursor-bg-primary"]),"--vscode-editorWidget-background":_sPick(cs,["--cursor-bg-elevated","--cursor-bg-secondary"]),"--vscode-quickInput-background":_sPick(cs,["--cursor-bg-elevated","--cursor-bg-secondary"]),"--vscode-input-background":_sPick(cs,["--cursor-bg-input-field","--cursor-bg-input","--cursor-bg-tertiary"]),"--vscode-foreground":_sPick(cs,["--cursor-text-primary"]),"--vscode-input-foreground":_sPick(cs,["--cursor-text-primary"]),"--vscode-descriptionForeground":_sPick(cs,["--cursor-text-secondary","--cursor-text-tertiary"]),"--vscode-input-placeholderForeground":_sPick(cs,["--cursor-text-tertiary","--cursor-text-quaternary"]),"--vscode-list-hoverBackground":_sPick(cs,["--cursor-bg-hover"]),"--vscode-button-background":_sPick(cs,["--cursor-bg-accent-primary","--cursor-accent"]),"--vscode-button-hoverBackground":_sPick(cs,["--cursor-bg-accent-primary-hover","--cursor-bg-accent-hover"]),"--vscode-button-foreground":_sPick(cs,["--cursor-text-on-primary"],"#ffffff"),"--vscode-button-secondaryBackground":_sPick(cs,["--cursor-bg-secondary","--cursor-bg-tertiary"]),"--vscode-button-secondaryHoverBackground":_sPick(cs,["--cursor-bg-secondary-hover","--cursor-bg-hover"]),"--vscode-button-secondaryForeground":_sPick(cs,["--cursor-text-primary"]),"--vscode-focusBorder":_sPick(cs,["--cursor-accent","--cursor-bg-accent-primary"]),"--vscode-widget-border":_sPick(cs,["--cursor-stroke-primary","--cursor-stroke-secondary"]),"--vscode-input-border":_sPick(cs,["--cursor-stroke-primary","--cursor-stroke-secondary"]),"--vscode-errorForeground":_sPick(cs,["--cursor-text-red-primary","--cursor-bg-danger-primary"]),"--vscode-inputValidation-errorBackground":_sPick(cs,["--cursor-bg-danger-quaternary","--cursor-bg-danger-tertiary"]),"--vscode-inputValidation-warningBorder":_sPick(cs,["--cursor-warn","--cursor-text-warning-primary"]),"--vscode-testing-iconPassed":_sPick(cs,["--cursor-text-green-primary","--cursor-bg-success-primary"])}}function _sPushTheme(){if(!_sFrame||!_sFrame.contentWindow)return;try{_sFrame.contentWindow.postMessage({type:"byok-theme",vars:_sReadTheme()},_byokUrl)}catch(e){}}function _sFindScroller(el){var cur=el&&el.parentElement;while(cur&&cur!==document.body&&cur!==document.documentElement){var oy=getComputedStyle(cur).overflowY;if(oy==="auto"||oy==="scroll"||oy==="overlay")return cur;cur=cur.parentElement}return null}function _sBindScroller(panel){var sc=_sFindScroller(panel);if(sc===_sScroller)return;if(_sScroller&&_sScroller._byokOnScroll){_sScroller.removeEventListener("scroll",_sScroller._byokOnScroll);delete _sScroller._byokOnScroll}_sScroller=sc;if(sc){var fn=function(){_sScheduleViewport()};sc._byokOnScroll=fn;sc.addEventListener("scroll",fn,{passive:true})}}function _sApplyHeight(){if(!_sOpen||!_sHost)return;var sc=_sScroller;var vpH=sc?Math.floor(sc.getBoundingClientRect().height):Math.floor(window.innerHeight-48);var minH=Math.max(360,vpH-2);var targetH=_sContentH>0?Math.max(minH,_sContentH):minH;_sHost.style.minHeight=minH+"px";_sHost.style.height=targetH+"px"}function _sPushViewport(){if(!_sOpen||!_sHost||!_sFrame||!_sFrame.contentWindow)return;var sc=_sScroller;var scRect=sc?sc.getBoundingClientRect():{top:0,height:window.innerHeight};var hRect=_sHost.getBoundingClientRect();var top=Math.max(0,Math.round(scRect.top-hRect.top));var height=Math.max(240,Math.round(scRect.height));try{_sFrame.contentWindow.postMessage({type:"byok-viewport",top:top,height:height},_byokUrl)}catch(e){}}function _sScheduleViewport(){if(_sVpRaf)return;_sVpRaf=requestAnimationFrame(function(){_sVpRaf=0;_sPushViewport()})}function _sProbeHealth(){fetch(_byokUrl+"/health").then(function(r){return r.json()}).then(function(d){if(d&&d.ok&&!_sSrv){_sSrv=true;_sUpdateDot();if(_sOpen)_sRenderHostContent()}}).catch(function(){})}function _sUpdateDot(){if(!_sDot)return;_sDot.style.background=_sSrv?(_sMode?"var(--cursor-text-green-primary,#3fb950)":"var(--cursor-text-quaternary,#888)"):"var(--cursor-text-red-primary,#f48771)"}function _sRenderHostContent(){if(!_sHost)return;while(_sHost.firstChild)_sHost.removeChild(_sHost.firstChild);_sFrame=null;_sContentH=0;if(_sSrv){var f=document.createElement("iframe");f.id="byok-settings-frame";f.src=_byokUrl+"/byok/panel";f.setAttribute("scrolling","no");f.style.cssText="width:100%;height:100%;flex:1;border:none;background:transparent;display:block;overflow:hidden;";f.addEventListener("load",function(){_sPushTheme();_sApplyHeight();_sPushViewport()});_sHost.appendChild(f);_sFrame=f;_sApplyHeight();return}var box=document.createElement("div");box.style.cssText="max-width:460px;margin:48px auto;padding:20px 22px;border-radius:8px;border:1px solid var(--cursor-stroke-secondary,rgba(128,128,128,0.2));background:var(--cursor-bg-secondary,rgba(128,128,128,0.06));display:flex;flex-direction:column;gap:8px;";var h=document.createElement("div");h.textContent="Cursor++ BYOK Server Offline";h.style.cssText="font-size:14px;font-weight:600;color:var(--cursor-text-primary,inherit);";var p=document.createElement("div");p.textContent="Start the local BYOK server from an Editor Window ("+_byokUrl.replace(/^https?:\\/\\//,"")+") to manage providers and models here.";p.style.cssText="font-size:12px;line-height:1.5;color:var(--cursor-text-secondary,inherit);";var rb=document.createElement("button");rb.type="button";rb.textContent="Retry Connection";rb.style.cssText="align-self:flex-start;margin-top:4px;height:28px;padding:0 12px;border:none;border-radius:6px;background:var(--cursor-bg-accent-primary,#d97757);color:var(--cursor-text-on-primary,#fff);font-size:12px;font-weight:500;cursor:pointer;";rb.addEventListener("click",function(){_sProbeHealth()});box.appendChild(h);box.appendChild(p);box.appendChild(rb);_sHost.appendChild(box);_sApplyHeight()}function _sClose(){_sOpen=false;_sTabAtOpen=null;if(_sNavBtn)_sNavBtn.removeAttribute("data-active");var ng=document.querySelector('[data-byok-nav-active="1"]');if(ng)ng.removeAttribute("data-byok-nav-active");var panel=document.querySelector('[data-component="glass-settings-panel"]');if(panel)panel.removeAttribute("data-byok-open")}function _sOpenTab(){var panel=document.querySelector('[data-component="glass-settings-panel"]');if(!panel)return;_sEnsureStyle();_sOpen=true;_sTabAtOpen=panel.getAttribute("data-react-tab");_sBindScroller(panel);if(_sScroller)_sScroller.scrollTop=0;if(!_sHost||!panel.contains(_sHost)){var existing=panel.querySelector("#byok-settings-host");if(existing){_sHost=existing}else{_sHost=document.createElement("div");_sHost.id="byok-settings-host";panel.appendChild(_sHost)}}if(!_sSrv)_sProbeHealth();if(!_sFrame||!_sHost.contains(_sFrame)){_sRenderHostContent()}else{_sPushTheme();_sApplyHeight();_sPushViewport()}panel.setAttribute("data-byok-open","1");if(_sNavBtn){_sNavBtn.setAttribute("data-active","1");var ng=_sNavBtn.closest('[role="group"]');if(ng)ng.setAttribute("data-byok-nav-active","1")}requestAnimationFrame(function(){_sApplyHeight();_sPushViewport()})}function _sSync(){_sEnsureStyle();var modelsRow=document.querySelector('[data-item-id="glass-settings-tab-models"]');if(!modelsRow){if(_sOpen&&!document.querySelector('[data-component="glass-settings-panel"]'))_sClose();return}var navGroup=modelsRow.closest('[role="group"]');if(!navGroup)return;if(!navGroup.dataset.byokClickBound){navGroup.dataset.byokClickBound="1";navGroup.addEventListener("click",function(ev){if(!_sOpen)return;if(_sNavBtn&&_sNavBtn.contains(ev.target))return;var item=ev.target&&ev.target.closest&&ev.target.closest("[data-item-id]");if(item)_sClose()},true)}if(!document.getElementById("byok-settings-nav-section")){var sec=document.createElement("div");sec.id="byok-settings-nav-section";sec.style.cssText="margin-top:8px;padding-top:8px;border-top:1px solid var(--cursor-stroke-tertiary,rgba(128,128,128,0.14));display:flex;flex-direction:column;gap:2px;";var lbl=document.createElement("div");lbl.textContent="BYOK";lbl.style.cssText="padding:2px 8px 4px;font-size:11px;font-weight:500;color:var(--cursor-text-tertiary,rgba(128,128,128,0.8));user-select:none;";var btn=document.createElement("button");btn.type="button";btn.id="byok-settings-nav-btn";btn.appendChild(_sMakeIcon());var txt=document.createElement("span");txt.textContent="Cursor++";txt.style.cssText="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";var dot=document.createElement("span");dot.style.cssText="width:6px;height:6px;border-radius:50%;flex-shrink:0;";btn.appendChild(txt);btn.appendChild(dot);btn.addEventListener("click",function(ev){ev.stopPropagation();_sOpenTab()});sec.appendChild(lbl);sec.appendChild(btn);navGroup.appendChild(sec);_sNavBtn=btn;_sDot=dot;_sUpdateDot();if(_sOpen){btn.setAttribute("data-active","1");navGroup.setAttribute("data-byok-nav-active","1")}}if(_sOpen){var panel=document.querySelector('[data-component="glass-settings-panel"]');if(!panel){_sClose();return}var curTab=panel.getAttribute("data-react-tab");if(_sTabAtOpen!==null&&curTab!==_sTabAtOpen){_sClose();return}_sBindScroller(panel);if(panel.getAttribute("data-byok-open")!=="1")_sOpenTab()}}window.addEventListener("message",function(ev){if(ev.origin!==_byokUrl||!ev.data)return;if(ev.data.type==="byok-panel-ready"){_sPushTheme();_sApplyHeight();_sPushViewport()}else if(ev.data.type==="byok-panel-height"&&typeof ev.data.height==="number"){_sContentH=Math.ceil(ev.data.height);_sApplyHeight();_sPushViewport()}});window.addEventListener("resize",function(){_sApplyHeight();_sScheduleViewport()});var _sObs=new MutationObserver(function(){_sSync()});_sObs.observe(document.body,{childList:true,subtree:true});var _sThemeObs=new MutationObserver(function(){if(_sOpen)_sPushTheme()});_sThemeObs.observe(document.documentElement,{attributes:true,attributeFilter:["class","style","data-theme","data-dark","data-light"]});globalThis.__byokSettingsStatus=function(srv,mode){var prevSrv=_sSrv;if(srv!==void 0)_sSrv=srv;if(mode!==void 0)_sMode=mode;_sUpdateDot();if(_sOpen&&prevSrv!==_sSrv)_sRenderHostContent()};_sSync()})();`;

  // __byokMoltenRefreshModels 由 molten renderer 的 startup-shared chunk 注入 (见 patch-molten.js):
  // molten 没有 aiService.refreshDefaultModels, 刷新入口是 models.catalog 资源的顶层刷新函数。
  // __byokAuthSvc 由 auth-fetch-guard 在 CursorAuthenticationService 构造期泄漏到 globalThis,
  // SSE /byok/events 连上后立即重置轮询退避并调 refreshMembership(), 消除冷启动 ECONNREFUSED 导致的 120–156s 退避窗口。
  const refreshLogic = `var _byokAuthRefreshTimer=null,_byokAuthRefreshing=false;globalThis.__byokRefreshMembership=function(reason){var svc=globalThis.__byokAuthSvc;if(!svc||typeof svc.refreshMembership!=="function")return"none";if(_byokAuthRefreshing)return"busy";_byokAuthRefreshing=true;try{if(svc._membershipRefreshPoller&&typeof svc._membershipRefreshPoller.resetBackoff==="function"){try{svc._membershipRefreshPoller.resetBackoff()}catch(e){}}var p=svc.refreshMembership();console.log("[BYOK] refreshMembership() invoked ("+(reason||"manual")+")");if(p&&typeof p.then==="function"){p.then(function(){try{svc._membershipRefreshPoller&&typeof svc._membershipRefreshPoller.notifyExternalTickCompleted==="function"&&svc._membershipRefreshPoller.notifyExternalTickCompleted()}catch(e){}}).catch(function(e){console.warn("[BYOK] refreshMembership failed:",e&&e.message||e)}).finally(function(){_byokAuthRefreshing=false})}else{_byokAuthRefreshing=false}return"service"}catch(e){_byokAuthRefreshing=false;console.warn("[BYOK] refreshMembership threw:",e&&e.message||e);return"error"}};function _byokScheduleMembershipRefresh(reason,delayMs){if(_byokAuthRefreshTimer)clearTimeout(_byokAuthRefreshTimer);_byokAuthRefreshTimer=setTimeout(function(){_byokAuthRefreshTimer=null;globalThis.__byokRefreshMembership&&globalThis.__byokRefreshMembership(reason)},delayMs||150)}globalThis.__byokRefreshModels=function(){if(globalThis.__byokAiSvc&&typeof globalThis.__byokAiSvc.refreshDefaultModels==="function"){try{var p=globalThis.__byokAiSvc.refreshDefaultModels();console.log("[BYOK] refreshDefaultModels() invoked via captured aiService ref");if(p&&typeof p.then==="function")p.catch(function(e){console.warn("[BYOK] refreshDefaultModels failed:",e&&e.message||e)});return"service"}catch(e){console.warn("[BYOK] refreshDefaultModels threw:",e&&e.message||e)}}if(typeof globalThis.__byokMoltenRefreshModels==="function"){try{var mp=globalThis.__byokMoltenRefreshModels();console.log("[BYOK] molten refreshModels() invoked");if(mp&&typeof mp.then==="function")mp.catch(function(e){console.warn("[BYOK] molten refreshModels failed:",e&&e.message||e)});return"molten"}catch(e){console.warn("[BYOK] molten refreshModels threw:",e&&e.message||e)}}var btn=document.querySelector('[title="Refresh model list"]');if(btn&&typeof btn.click==="function"){btn.click();console.log("[BYOK] refresh triggered via DOM click fallback");return"click"}console.warn("[BYOK] no refresh mechanism available (aiService not captured, picker not visible)");return"none"};try{var _byokEs=new EventSource(_byokUrl+"/byok/events");_byokEs.addEventListener("open",function(){globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(true,_restPaths.length>2);_byokScheduleMembershipRefresh("sse_open",150)});_byokEs.addEventListener("refresh",function(){console.log("[BYOK] refresh event received");globalThis.__byokRefreshModels&&globalThis.__byokRefreshModels()});_byokEs.addEventListener("routes",function(ev){try{var newPaths=JSON.parse(ev.data);_restPaths=newPaths;_restSet=new Set(newPaths);console.log("[BYOK] REST redirects hot-reloaded: "+newPaths.length+" paths");globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(void 0,newPaths.length>2);if(globalThis.__byokAuthSvc&&typeof globalThis.__byokAuthSvc.membershipType==="function"&&globalThis.__byokAuthSvc.membershipType()==="free")_byokScheduleMembershipRefresh("routes_free",150)}catch(e){console.warn("[BYOK] routes event parse failed:",e&&e.message||e)}});_byokEs.addEventListener("rpc-routes",function(ev){try{var rules=JSON.parse(ev.data);_rpcRules=new Set(rules);try{localStorage.setItem(_byokModeKey,rules.length>0?"1":"0")}catch(x){}if(_byokTopology&&!_byokTopology.byokOn&&rules.length>0)console.warn("[BYOK] remote window ("+_byokTopology.remote+"): BYOK turned on after startup but the remote agent host is still active \\u2014 Reload Window to route Agent requests through BYOK");globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(void 0,rules.length>0);console.log("[BYOK] ConnectRPC routes hot-reloaded: "+rules.length+" rules"+(_isGlassWindow?" (glass: renderer-level routing)":""))}catch(e){console.warn("[BYOK] rpc-routes event parse failed:",e&&e.message||e)}});_byokEs.addEventListener("error",function(){globalThis.__byokGlassStatus&&globalThis.__byokGlassStatus(false,void 0)})}catch(e){console.warn("[BYOK] EventSource init failed:",e&&e.message||e)}`;

  return main + refreshLogic + pickerRefresh + glassStatus + settingsTab + `console.log("[BYOK] Hook loaded, collector="+_collectorUrl+", byok="+_byokUrl+", REST redirects="+_restPaths.length)})()`;
}

// ---- AST fingerprinting + patch ----

export function findTarget(code, log) {
  let anchorOffset = -1;
  for (const anchor of ANCHORS) {
    const idx = code.indexOf(anchor);
    if (idx !== -1) { anchorOffset = idx; log?.(`  Anchor: "${anchor}" at ${idx}`); break; }
  }
  if (anchorOffset === -1) throw new Error('ConnectRPC client module anchor not found');

  const funcStarts = findFunctionStarts(code, anchorOffset, SCAN_WINDOW);
  let dispatcherName = null, dispatcherBounds = null;

  for (const fStart of funcStarts) {
    const bounds = extractFunction(code, fStart);
    if (!bounds) continue;
    const body = code.slice(bounds.start, bounds.end);
    if (body.includes('.Unary') && body.includes('.ServerStreaming') && body.includes('.BiDiStreaming')) {
      let ast;
      try { ast = acorn.parse(body, { ecmaVersion: 2022, sourceType: 'script' }); } catch { continue; }
      const decl = ast.body[0];
      if (decl?.type === 'FunctionDeclaration' && decl.id?.name) {
        dispatcherName = decl.id.name;
        dispatcherBounds = bounds;
        log?.(`  Dispatcher: ${dispatcherName}`);
        break;
      }
    }
  }
  if (!dispatcherName) throw new Error('Dispatcher function not found');

  const postStarts = findFunctionStarts(code, dispatcherBounds.end, SCAN_WINDOW);
  for (const fStart of postStarts) {
    const bounds = extractFunction(code, fStart);
    if (!bounds) continue;
    const body = code.slice(bounds.start, bounds.end);
    if (!body.includes(dispatcherName)) continue;
    let ast;
    try { ast = acorn.parse(body, { ecmaVersion: 2022, sourceType: 'script' }); } catch { continue; }
    const decl = ast.body[0];
    if (!decl || decl.type !== 'FunctionDeclaration') continue;
    if (decl.params?.length !== 2) continue;
    if (decl.params.some(p => p.type !== 'Identifier')) continue;
    const p0 = decl.params[0].name, p1 = decl.params[1].name;
    const stmts = decl.body?.body;
    if (!stmts || stmts.length !== 1 || stmts[0].type !== 'ReturnStatement') continue;
    const ret = stmts[0].argument;
    if (!ret || ret.type !== 'CallExpression') continue;
    if (ret.callee?.type !== 'Identifier' || ret.callee.name !== dispatcherName) continue;
    if (ret.arguments?.length !== 2) continue;
    if (ret.arguments[0].name !== p0 || ret.arguments[1].name !== p1) continue;

    return { name: decl.id.name, bounds, source: body, paramService: p0, paramTransport: p1, innerFn: dispatcherName };
  }
  throw new Error(`No delegate wrapper found for "${dispatcherName}"`);
}

/**
 * 通过 AST 校验 + 字符串替换, 把所有 `X.aiService.refreshDefaultModels(` 调用点
 * 改写为 `(globalThis.__byokAiSvc=X.aiService).refreshDefaultModels(`
 *
 * 目的: Cursor 启动后 (chat panel 挂载、登录监听器触发等) 任意一次该方法被调用时,
 *       aiService 实例引用就被泄漏到 globalThis.__byokAiSvc 上。之后扩展端
 *       通过信号机制让 renderer hook 直接 globalThis.__byokAiSvc.refreshDefaultModels()
 *       即可主动刷新模型列表, 无需 DOM 点击 / 无需用户操作。
 *
 * 跨版本稳定性:
 *   - 不依赖任何混淆变量名
 *   - 仅依赖 protobuf 属性名 `aiService` 和 `refreshDefaultModels` (与 .proto 同步, 极稳定)
 *   - 每个候选位置用 acorn parseExpressionAt 单独验证 AST 形态
 *   - 接受形态: `Identifier.aiService.refreshDefaultModels(...)` 或 `this.aiService.refreshDefaultModels(...)`
 *   - 拒绝形态: 嵌套 MemberExpression (e.g. `obj.foo.aiService.refreshDefaultModels()`) 或位于 string/comment 中的字面文本
 */
function captureAiServiceRef(code, log) {
  const NEEDLE = '.aiService.refreshDefaultModels(';
  const replacements = [];
  let scanFrom = 0;
  let candidateCount = 0;

  while (true) {
    const dotIdx = code.indexOf(NEEDLE, scanFrom);
    if (dotIdx === -1) break;
    candidateCount++;
    scanFrom = dotIdx + NEEDLE.length;

    // 向前提取 X identifier 或 'this' 起点
    let i = dotIdx - 1;
    while (i >= 0 && /[a-zA-Z0-9_$]/.test(code[i])) i--;
    const xStart = i + 1;
    if (xStart === dotIdx) continue;

    // acorn 从 xStart parseExpressionAt 验证 AST 形态
    let ast;
    try {
      ast = acorn.parseExpressionAt(code, xStart, { ecmaVersion: 2022, sourceType: 'module' });
    } catch {
      continue;
    }
    // 多个调用经常以 SequenceExpression 串联 (如 `e.aiService.refreshDefaultModels(),e.aiService.performDefaultModelRequest()`)
    if (ast.type === 'SequenceExpression') ast = ast.expressions[0];

    if (ast?.type !== 'CallExpression') continue;
    const c = ast.callee;
    if (c?.type !== 'MemberExpression') continue;
    if (c.property?.type !== 'Identifier' || c.property.name !== 'refreshDefaultModels') continue;
    if (c.object?.type !== 'MemberExpression') continue;
    if (c.object.property?.type !== 'Identifier' || c.object.property.name !== 'aiService') continue;
    const inner = c.object.object;
    if (inner.type !== 'Identifier' && inner.type !== 'ThisExpression') continue;

    // 替换 X.aiService 为 (globalThis.__byokAiSvc=X.aiService)
    const xText = code.slice(inner.start, inner.end);
    replacements.push({
      start: inner.start,
      end: c.object.end,
      text: `(globalThis.__byokAiSvc=${xText}.aiService)`,
    });
  }

  // 倒序应用避免偏移失效
  replacements.sort((a, b) => b.start - a.start);
  let result = code;
  for (const r of replacements) {
    result = result.slice(0, r.start) + r.text + result.slice(r.end);
  }
  log?.(`  aiService ref capture: ${replacements.length}/${candidateCount} call sites (AST validated)`);
  return result;
}

/**
 * MAX Mode toggle 数据驱动隐藏 (AST 精确匹配)。
 *
 * 目标: MaxModeToggle 组件 (名为 Kec 等, 混淆后不固定)。
 * 识别方式: function 体内包含 `setMaxMode` + `"MAX Mode"` + 从 PY() 解构 state。
 *
 * 补丁: 在函数体开头注入 models 检查 guard —
 *   const{models:_ms}=PY();if(!_ms.some(_m=>_m._supportsMaxMode))return null;
 *
 * PY() 是 React context hook, 多次调用无副作用。
 * _supportsMaxMode 是 picker 内部 model 对象的属性 (从 proto supportsMaxMode 派生)。
 *
 * 效果: BYOK ON (所有模型 supportsMaxMode=false) → 组件返回 null → toggle 隐藏
 *        BYOK OFF (官方模型, 部分 supportsMaxMode=true) → 正常渲染
 */
function patchMaxModeToggle(code, log) {
  const BODY_ANCHOR = '"MAX Mode"';
  const anchorIdx = code.indexOf(BODY_ANCHOR);
  if (anchorIdx === -1) {
    log?.('  [max-mode-toggle] anchor "MAX Mode" not found — skipping');
    return code;
  }

  // 向前找到包含 "MAX Mode" 和 setMaxMode 的函数
  const funcStarts = findFunctionStarts(code, Math.max(0, anchorIdx - 3000), 3000);
  let targetFn = null;
  for (const fStart of funcStarts) {
    const bounds = extractFunction(code, fStart);
    if (!bounds || bounds.end < anchorIdx) continue;
    if (bounds.start > anchorIdx) break;
    const body = code.slice(bounds.start, bounds.end);
    if (body.includes(BODY_ANCHOR) && body.includes('setMaxMode')) {
      targetFn = bounds;
      break;
    }
  }
  if (!targetFn) {
    log?.('  [max-mode-toggle] MaxModeToggle function not found — skipping');
    return code;
  }

  // AST 验证: 确认是 FunctionDeclaration, 参数为 0 个, 体内包含 PY() 调用
  const fnSource = code.slice(targetFn.start, targetFn.end);
  let ast;
  try { ast = acorn.parse(fnSource, { ecmaVersion: 2022, sourceType: 'script' }); } catch (e) {
    log?.(`  [max-mode-toggle] AST parse failed: ${e.message} — skipping`);
    return code;
  }
  const fnDecl = ast.body[0];
  if (!fnDecl || fnDecl.type !== 'FunctionDeclaration' || !fnDecl.id?.name) {
    log?.('  [max-mode-toggle] unexpected AST shape — skipping');
    return code;
  }
  // 从 AST 提取 context hook 调用名 — 查找 { setMaxMode: ... } = <callee>()
  // callee 是混淆变量名 (如 PY), 每版本不同, 必须动态提取
  let contextHookName = null;
  function walkForContextHook(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern' && node.init?.type === 'CallExpression') {
      const hasSetMaxMode = node.id.properties?.some(p => p.key?.name === 'setMaxMode');
      if (hasSetMaxMode && node.init.callee?.type === 'Identifier') {
        contextHookName = node.init.callee.name;
      }
    }
    for (const key of Object.keys(node)) {
      if (contextHookName) return;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(c => { if (c && c.type) walkForContextHook(c); });
      else if (child && child.type) walkForContextHook(child);
    }
  }
  walkForContextHook(fnDecl);
  if (!contextHookName) {
    log?.('  [max-mode-toggle] context hook (setMaxMode destructor) not found via AST — skipping');
    return code;
  }

  // 找到函数体 '{' 的位置, 在其后注入 guard
  const bodyStart = targetFn.start + fnDecl.body.start + 1; // +1 跳过 '{'
  const guard = `const{models:_ms}=${contextHookName}();if(!_ms.some(_m=>_m.name!=="default"&&_m.supportsMaxMode))return null;`;
  const result = code.slice(0, bodyStart) + guard + code.slice(bodyStart);
  log?.(`  [max-mode-toggle] injected guard into ${fnDecl.id.name}() via ${contextHookName}(): return null when no model supports Max Mode`);
  return result;
}

const EXTENSION_ID = 'cometix-space.cursor2plus';

/**
 * KaTeX 的 \sqrt / stretchy delimiter / cancel 会生成 inline SVG。
 * Cursor 的 allowMath sanitizer schema 只放行 MathML 时,根号 SVG 会被过滤。
 *
 * 跨版本策略:
 * - 不依赖混淆变量名 (u7b/GVT 等每版变化)。
 * - 从包含 msqrt/mroot 的 math tag array 反向定位 AssignmentExpression。
 * - 用 AST 精确校验 tag array 和紧邻的属性 schema ObjectExpression 结构。
 * - 只追加 KaTeX 必需的 svg/path/line 标签和最小属性集,不放行 href/on* / style / foreignObject。
 *
 * 注意: installer production build 会经过 js-confuser。这里刻意写成单函数 + 命令式循环,
 * 避免复杂 helper/callback 在混淆后触发错误重命名。
 */
function patchKatexMathSvgSanitizer(code, log) {
  const requiredTags = ['math', 'semantics', 'mrow', 'mi', 'mo', 'mn', 'mtext', 'mfrac', 'msqrt', 'mroot', 'annotation'];
  const svgTags = ['svg', 'path', 'line'];
  const svgAttrs = ['xmlns', 'width', 'height', 'viewBox', 'viewbox', 'preserveAspectRatio', 'preserveaspectratio'];
  const lineAttrs = ['x1', 'y1', 'x2', 'y2', 'stroke-width', 'strokeWidth'];

  function literalString(node) {
    return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
  }
  function propertyName(prop) {
    if (!prop || prop.type !== 'Property' || prop.computed) return undefined;
    if (prop.key.type === 'Identifier') return prop.key.name;
    return literalString(prop.key);
  }
  function arrayStrings(node) {
    if (!node || node.type !== 'ArrayExpression') return undefined;
    const values = [];
    for (let i = 0; i < node.elements.length; i++) {
      const value = literalString(node.elements[i]);
      if (value === undefined) return undefined;
      values.push(value);
    }
    return values;
  }
  function firstExpr(expr) {
    return expr && expr.type === 'SequenceExpression' ? expr.expressions[0] : expr;
  }
  function containsAll(values, required) {
    for (let i = 0; i < required.length; i++) {
      if (!values.includes(required[i])) return false;
    }
    return true;
  }
  function tagAssignmentValues(expr) {
    const candidate = firstExpr(expr);
    if (!candidate || candidate.type !== 'AssignmentExpression' || candidate.operator !== '=') return undefined;
    if (!candidate.left || candidate.left.type !== 'Identifier') return undefined;
    const values = arrayStrings(candidate.right);
    if (!values || !containsAll(values, requiredTags)) return undefined;
    return { assignment: candidate, values };
  }
  function attributeSchemaInfo(node) {
    if (!node || node.type !== 'ObjectExpression') return undefined;
    const props = Object.create(null);
    for (let i = 0; i < node.properties.length; i++) {
      const prop = node.properties[i];
      const key = propertyName(prop);
      if (key) props[key] = prop.value;
    }
    const requiredKeys = ['math', 'semantics', 'annotation', 'mfrac', 'msqrt', 'mroot', 'mtd'];
    for (let i = 0; i < requiredKeys.length; i++) {
      if (!props[requiredKeys[i]]) return undefined;
    }
    const mathAttrs = arrayStrings(props.math) || [];
    const mtdAttrs = arrayStrings(props.mtd) || [];
    const mfracAttrs = arrayStrings(props.mfrac) || [];
    if (!mathAttrs.includes('xmlns') || !mathAttrs.includes('display')) return undefined;
    if (!mtdAttrs.includes('columnalign')) return undefined;
    if (!mfracAttrs.includes('linethickness')) return undefined;
    return { node, props };
  }
  function svgPropertySource(key) {
    if (key === 'svg') return `svg:${JSON.stringify(svgAttrs)}`;
    if (key === 'path') return 'path:["d"]';
    if (key === 'line') return `line:${JSON.stringify(lineAttrs)}`;
    throw new Error(`unknown KaTeX SVG sanitizer property: ${key}`);
  }
  function assignmentStartBeforeArray(arrayStart) {
    let i = arrayStart - 1;
    while (i >= 0 && /\s/.test(code[i])) i--;
    if (code[i] !== '=') return -1;
    i--;
    while (i >= 0 && /\s/.test(code[i])) i--;
    const end = i + 1;
    while (i >= 0 && /[a-zA-Z0-9_$]/.test(code[i])) i--;
    const start = i + 1;
    return start === end ? -1 : start;
  }

  const edits = [];
  const seenTagStarts = [];
  const seenAttrStarts = [];
  let candidateCount = 0;
  let scanFrom = 0;

  while (true) {
    const msqrtIdx = code.indexOf('"msqrt"', scanFrom);
    if (msqrtIdx === -1) break;
    scanFrom = msqrtIdx + 7;
    candidateCount++;

    const arrayStart = code.lastIndexOf('[', msqrtIdx);
    if (arrayStart === -1) continue;
    const exprStart = assignmentStartBeforeArray(arrayStart);
    if (exprStart === -1 || seenTagStarts.includes(exprStart)) continue;

    let parsed;
    try {
      parsed = acorn.parseExpressionAt(code, exprStart, { ecmaVersion: 2022, sourceType: 'script' });
    } catch {
      continue;
    }

    const tagInfo = tagAssignmentValues(parsed);
    if (!tagInfo) continue;
    seenTagStarts.push(exprStart);

    const missingTags = [];
    for (let i = 0; i < svgTags.length; i++) {
      if (!tagInfo.values.includes(svgTags[i])) missingTags.push(svgTags[i]);
    }
    if (missingTags.length > 0) {
      const parts = [];
      for (let i = 0; i < missingTags.length; i++) parts.push(JSON.stringify(missingTags[i]));
      edits.push({
        start: tagInfo.assignment.right.end - 1,
        end: tagInfo.assignment.right.end - 1,
        text: `${tagInfo.values.length > 0 ? ',' : ''}${parts.join(',')}`,
      });
    }

    const expressions = parsed.type === 'SequenceExpression' ? parsed.expressions : [parsed];
    for (let i = 0; i < expressions.length; i++) {
      const expr = expressions[i];
      if (!expr || expr.type !== 'AssignmentExpression' || expr.operator !== '=') continue;
      if (!expr.left || expr.left.type !== 'Identifier') continue;
      const attrInfo = attributeSchemaInfo(expr.right);
      if (!attrInfo || seenAttrStarts.includes(expr.right.start)) continue;
      seenAttrStarts.push(expr.right.start);

      const existingKeys = [];
      for (let j = 0; j < expr.right.properties.length; j++) {
        const key = propertyName(expr.right.properties[j]);
        if (key) existingKeys.push(key);
      }
      const missingProps = [];
      for (let j = 0; j < svgTags.length; j++) {
        if (!existingKeys.includes(svgTags[j])) missingProps.push(svgTags[j]);
      }
      if (missingProps.length > 0) {
        const propSources = [];
        for (let j = 0; j < missingProps.length; j++) propSources.push(svgPropertySource(missingProps[j]));
        edits.push({
          start: expr.right.end - 1,
          end: expr.right.end - 1,
          text: `${expr.right.properties.length > 0 ? ',' : ''}${propSources.join(',')}`,
        });
      }
      break;
    }
  }

  if (seenTagStarts.length === 0) {
    log?.(`  [katex-svg] WARNING: no AST-validated KaTeX math tag allowlist found (${candidateCount} candidate(s))`);
    return code;
  }
  if (seenAttrStarts.length === 0) {
    log?.(`  [katex-svg] WARNING: no AST-validated KaTeX math attribute schema found (${seenTagStarts.length} tag allowlist(s))`);
    return code;
  }
  if (edits.length === 0) {
    log?.(`  [katex-svg] already patched (${seenTagStarts.length} math sanitizer schema(s))`);
    return code;
  }

  edits.sort((a, b) => b.start - a.start);
  let result = code;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  log?.(`  [katex-svg] patched ${seenTagStarts.length} KaTeX math sanitizer schema(s), ${edits.length} insertion(s)`);
  return result;
}

function patchGlassExtensionAllowlist(code, log) {
  // Agent Window 扩展白名单由 Jes (hD) 和 Ges (fD) 两个数组控制。
  // 6 处引用: 定义、Vn1 函数返回、2 个 .filter() 、1 个 .includes() 、组合数组。
  // 最可靠的方式: 直接修改数组定义,所有引用点自动生效。
  //
  // 定位策略: Jes 数组末尾紧跟 "],Ges=["，用这个跨数组边界的唯一指纹定位。
  // Ges 数组末尾紧跟 "],t$h=[" 或类似模式。
  const entry = `,"${EXTENSION_ID}"`;
  let result = code;
  let patched = 0;

  // Jes = [...baseList, ..., "vscode.github-authentication"]  ← 追加到此处
  const jesEnd = '"vscode.github-authentication"]';
  if (result.includes(jesEnd)) {
    result = result.replace(jesEnd, `"vscode.github-authentication"${entry}]`);
    patched++;
  }

  // Ges = [...baseList, ..., "anysphere.remote-wsl"]  ← 追加到此处
  const gesEnd = '"anysphere.remote-wsl"]';
  if (result.includes(gesEnd)) {
    result = result.replace(gesEnd, `"anysphere.remote-wsl"${entry}]`);
    patched++;
  }

  if (patched === 0) {
    log?.('  [glass-allowlist] WARNING: allowlist arrays not found, skipping');
  } else {
    log?.(`  [glass-allowlist] injected ${EXTENSION_ID} into ${patched} allowlist array(s)`);
  }
  return result;
}

function patchSingleWorkbench(filePath, label, paths, log) {
  const code = readFileSync(filePath, 'utf-8');

  if (isInjectCurrent(code)) {
    log?.(`[inject] ${label}: already patched`);
    return;
  }
  if (isInjectPatched(code)) {
    throw new Error(`${label}: renderer hook is outdated (missing ${HOOK_PAYLOAD_REV}) — run "ccursor update"`);
  }
  if (code.includes(HOOK_MARKER) || code.includes(HOOK_SOURCE_MARKER)) {
    throw new Error(`${label}: partial renderer hook detected (payload/call-site mismatch)`);
  }

  const target = findTarget(code, log);
  log?.(`  Target: function ${target.name}(${target.paramService}, ${target.paramTransport})`);

  const { name: fnName, paramService: ps, paramTransport: pt, innerFn } = target;
  const replacement = `function ${fnName}(${ps},${pt}){return ${innerFn}(${ps},(typeof globalThis.${HOOK_MARKER}==="function"?globalThis.${HOOK_MARKER}(${pt},${ps}.typeName):${pt}))}`;

  // 1. 替换 dispatcher 包装
  let patched = code.slice(0, target.bounds.start) + replacement + code.slice(target.bounds.end);
  // 2. AST 验证 + 字符串替换, 在所有 X.aiService.refreshDefaultModels( 调用点泄漏 aiService 引用到 globalThis
  patched = captureAiServiceRef(patched, log);
  // 2b. 远端窗口 agent host 拓扑守卫 (3.13+; 无开关的旧版本跳过, 形态异常则抛错)
  const topology = guardAgentHostTopology(patched, label);
  patched = topology.source;
  if (topology.changed) log?.(`  Agent host topology guarded (remote + BYOK → legacy), RHS "${topology.rhs}"`);
  // 2c. Auth REST 通道守卫 (3.36.19+; fetchAuthEndpoint 走 requestService IPC 时把白名单 REST 导回 renderer fetch)
  const authFetch = guardAuthFetch(patched, label);
  patched = authFetch.source;
  if (authFetch.changed) log?.(`  Auth fetch guarded (whitelisted REST → renderer fetch): fetchAuthEndpoint(${authFetch.urlParam}, ${authFetch.initParam})`);
  // 2d. 捕获 CursorAuthenticationService 实例引用, SSE 就绪后立即重置退避并刷新会员状态
  const authSvc = captureAuthServiceRef(patched, label);
  patched = authSvc.source;
  if (authSvc.changed) log?.(`  Auth service ref captured (AST validated, SSE-open membership refresh)`);
  // 2e. 历史编辑框: 捕获 PromptInput 未接收的 workbench 文件拖放, 复用原生 mention 插入
  const editFileDrop = patchMessageEditFileDrop(patched, label);
  patched = editFileDrop.source;
  if (editFileDrop.changed) log?.('  Message edit workbench file drops routed to native file mentions');
  // 3. 注入 hook payload (放最前面优先执行)
  const payload = buildHookPayload(paths.hasGlass, label);
  patched = `/* CURSOR-BYOK-HOOK-START */${payload}/* CURSOR-BYOK-HOOK-END */;${patched}`;
  // 4. MAX Mode toggle: 数据驱动隐藏
  patched = patchMaxModeToggle(patched, log);
  // 5. KaTeX math SVG sanitizer: 放行根号 / stretchy delimiter 所需 inline SVG
  patched = patchKatexMathSvgSanitizer(patched, log);
  // 6. Glass Window (Agent Window) 扩展白名单放行
  patched = patchGlassExtensionAllowlist(patched, log);

  if (!patched.includes(HOOK_MARKER)) throw new Error(`Verification failed for ${label}`);

  createBackup(filePath, 'inject', log);
  writeFileSync(filePath, patched);
  updateChecksums(paths, [filePath], 'inject', log);
}

export function patchInject(paths, log) {
  const targets = [
    { path: paths.workbenchJs, label: 'desktop' },
    { path: paths.glassJs, label: 'glass' },
  ];

  for (const { path, label } of targets) {
    if (!existsSync(path)) {
      log?.(`[inject] ${label}: not found, skipping (pre-3.8)`);
      continue;
    }
    log?.(`[inject] Patching ${label} workbench.js...`);
    patchSingleWorkbench(path, label, paths, log);
  }

  log?.('[inject] Done');
}
