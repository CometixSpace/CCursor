/**
 * Shared process-local HTTP/1.1 whitelist router.
 *
 * Cursor's legacy always-local extension and the newer Agent Host run in
 * independent Extension Host processes. Node built-in monkey patches cannot
 * cross that boundary, so each active entry point must prepend this payload
 * before webpack initializes its ConnectRPC transport modules.
 */
import {
  CCURSOR_DIR_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  ROUTES_FILE_NAME,
} from './defaults.js';

// V3: 新增 globalThis.__byokRpcRouted(path) 供同进程内的 turn 路由守卫判定 BYOK 是否接管 (见 agent-turn-route-guard.js)
// V4: 可选拦截 globalThis.fetch (interceptFetch) — molten engine 的账户 REST (Hn -> fetch:
//     /auth/full_stripe_profile、/auth/has_valid_payment_method 等) 走 undici, 不经 node:http.request,
//     http/https.request 白名单路由拦不到; 只有 molten engine 开启该选项。
// V5: 新增 globalThis.__byokOnRoutesChange(listener) 供同进程内的 AiConnectTransportHandler
//     在 routes.json 切换 BYOK ON/OFF 时立即重建 transport (消除 10 分钟 HTTP/2 盲区, 见 agent-http1-guard.js)
export const HTTP11_ROUTER_VERSION_MARKER = '__byokHttp11RouterV5';
export const HTTP11_ROUTER_SOURCE_MARKER = 'BYOK-HTTP11-ROUTER-V5';

// 任意版本的路由块 (含当前版本): /* BYOK-HTTP11-ROUTER-Vn */ ... /* BYOK-HTTP11-ROUTER-Vn-END */
const ROUTER_BLOCK_RE = /\/\* (BYOK-HTTP11-ROUTER-V\d+) \*\/[\s\S]*?\/\* \1-END \*\/\n?/g;

/**
 * sharedProcess: 进程为所有窗口共用 (agent-host-daemon)。这时不从 VSCODE_PROCESS_TITLE 取窗口号 ——
 * 即使继承到了, 也只是拉起它的那个窗口; 带上它会把所有窗口的请求日志记到那个窗口名下,
 * 那个窗口关闭后日志落进无人订阅的孤儿文件。不带窗口号时 BYOK server 按系统日志广播给所有窗口。
 *
 * @param {{ guardMarker: string, processLabel: string, sharedProcess?: boolean, interceptFetch?: boolean }} options
 */
export function buildNodeHttp11RouterPayload({ guardMarker, processLabel, sharedProcess = false, interceptFetch = false }) {
  const fallbackHost = JSON.stringify(DEFAULT_HOST);
  const fallbackPort = String(DEFAULT_PORT);
  const ccursorDir = JSON.stringify(CCURSOR_DIR_NAME);
  const routesFile = JSON.stringify(ROUTES_FILE_NAME);
  const guard = JSON.stringify(guardMarker);
  const label = JSON.stringify(processLabel);
  const versionMarker = JSON.stringify(HTTP11_ROUTER_VERSION_MARKER);

  // V4 可选: globalThis.fetch (undici) 不经 node:http.request; 白名单 REST 路径在 fetch 层重写。
  // molten engine 的账户信息 REST (/auth/full_stripe_profile、/auth/has_valid_payment_method 等) 走这条通道。
  const fetchBlock = interceptFetch
    ? `
  if(typeof globalThis.fetch==="function"&&!globalThis.__byokFetchWrapped){
    var _origFetch=globalThis.fetch;
    globalThis.fetch=function(input,init){
      try{
        var _url=typeof input==="string"?input:(input instanceof URL?input.href:(input&&typeof input.url==="string"?input.url:""));
        if(_url){
          var _u=new URL(_url);
          if(isCursorApiHost(_u.hostname)&&shouldRedirect(_u.pathname+_u.search)){
            var _target=state.base+_u.pathname+_u.search;
            var _next=_target;
            if(typeof Request!=="undefined"&&input instanceof Request){try{_next=new Request(_target,input);}catch(_e){_next=_target;}}
            var _opts=init?Object.assign({},init):{};
            delete _opts.dispatcher;
            _opts.headers=routeHeaders(_opts.headers||(typeof Request!=="undefined"&&_next instanceof Request?_next.headers:undefined));
            return _origFetch.call(globalThis,_next,_opts);
          }
        }
      }catch(_e){}
      return _origFetch.apply(globalThis,arguments);
    };
    globalThis.__byokFetchWrapped=true;
  }`
    : '';

  return `/* ${HTTP11_ROUTER_SOURCE_MARKER} */
(function(){
  var VERSION_MARKER=${versionMarker},GUARD_MARKER=${guard},PROCESS_LABEL=${label};
  if(globalThis[VERSION_MARKER]){globalThis[GUARD_MARKER]=true;return;}
  globalThis[VERSION_MARKER]=true;globalThis[GUARD_MARKER]=true;
  var _http=require("http"),_https=require("https"),_fs=require("fs"),_path=require("path"),_os=require("os"),_module=require("module");
  var _proxyHttpRequest=_http.request,_proxyHttpsRequest=_https.request;
  var _proxyHttpGet=_http.get,_proxyHttpsGet=_https.get;
  var _directHttpOwner=_http.__vscodeOriginal||_http;
  var _directHttpRequest=(_http.__vscodeOriginal&&_http.__vscodeOriginal.request)||_proxyHttpRequest;
  var ROUTES_PATH=_path.join(_os.homedir(),${ccursorDir},${routesFile});
  var FALLBACK_HOST=${fallbackHost},FALLBACK_PORT=${fallbackPort};
  var _title=${sharedProcess ? '""' : 'String(process.env.VSCODE_PROCESS_TITLE||"")'},_widMatch=_title.match(/\\[(\\d+)-\\d+\\]/),WINDOW_ID=_widMatch?_widMatch[1]:null;
  var state={host:FALLBACK_HOST,port:FALLBACK_PORT,base:"http://"+FALLBACK_HOST+":"+FALLBACK_PORT,svcSet:new Set(),methodSet:new Set(),restSet:new Set(),ruleCount:0,restCount:0};
  function baseUrl(host,port){var h=String(host);if(h.indexOf(":")!==-1&&h.charAt(0)!=="[")h="["+h+"]";return"http://"+h+":"+port;}
  function emptyState(){return{host:FALLBACK_HOST,port:FALLBACK_PORT,base:baseUrl(FALLBACK_HOST,FALLBACK_PORT),svcSet:new Set(),methodSet:new Set(),restSet:new Set(),ruleCount:0,restCount:0,stamp:""};}
  function fileStamp(){var st=_fs.statSync(ROUTES_PATH);return st.mtimeMs+":"+st.size;}
  function loadConfig(){try{
    var stamp=fileStamp();
    var cfg=JSON.parse(_fs.readFileSync(ROUTES_PATH,"utf-8"));
    var host=cfg&&cfg.server&&typeof cfg.server.host==="string"&&cfg.server.host.trim()?cfg.server.host.trim():FALLBACK_HOST;
    var rawPort=cfg&&cfg.server&&cfg.server.port;
    var port=(typeof rawPort==="number"||typeof rawPort==="string")&&String(rawPort).trim()?rawPort:FALLBACK_PORT;
    var rules=cfg&&Array.isArray(cfg.redirect)?cfg.redirect:[];
    var svcSet=new Set(),methodSet=new Set(),restSet=new Set(),ruleCount=0,restCount=0;
    for(var i=0;i<rules.length;i++){var rule=rules[i];if(typeof rule!=="string")continue;
      if(rule.indexOf("REST:")===0){restSet.add(rule.slice(5));restCount++;}
      else if(rule.indexOf("/")!==-1){methodSet.add(rule);ruleCount++;}
      else{svcSet.add(rule);ruleCount++;}}
    return{host:host,port:port,base:baseUrl(host,port),svcSet:svcSet,methodSet:methodSet,restSet:restSet,ruleCount:ruleCount,restCount:restCount,stamp:stamp};
  }catch(e){return emptyState();}}
  var _routeListeners=new Set();
  globalThis.__byokOnRoutesChange=function(fn){if(typeof fn==="function")_routeListeners.add(fn);return{dispose:function(){_routeListeners.delete(fn);}};};
  function hasRunSseRule(st){return st.methodSet.has("agent.v1.AgentService/RunSSE")||st.svcSet.has("agent.v1.AgentService");}
  function notifyRouteChange(prevOn,nextOn){if(prevOn===nextOn||_routeListeners.size===0)return;console.log("[BYOK] "+PROCESS_LABEL+" RunSSE routing changed ("+(prevOn?"ON":"OFF")+" -> "+(nextOn?"ON":"OFF")+"), notifying "+_routeListeners.size+" listener(s)");var list=Array.from(_routeListeners);for(var i=0;i<list.length;i++){try{list[i](nextOn);}catch(e){}}}
  function applyState(event,notify){var prevOn=hasRunSseRule(state);state=loadConfig();var nextOn=hasRunSseRule(state);console.log("[BYOK] "+PROCESS_LABEL+" "+event+" -> "+state.base+" (ConnectRPC="+state.ruleCount+", REST="+state.restCount+")");if(notify)notifyRouteChange(prevOn,nextOn);}
  applyState("routes loaded",false);
  // 按需刷新: 每次路由判定前比对 routes.json 的 mtime+size, 变化即重载。
  // watchFile 轮询间隔 1s, 而 BYOK 切换后 0.5s 就推送刷新信号 —— 仅靠轮询会让切换后的首批请求用旧规则
  // (IDE 窗口切换后短暂拿到错误模型列表)。routesStore 以 tmp+rename 原子写入, 不会读到半截文件。
  function ensureFresh(){try{if(fileStamp()!==state.stamp)applyState("routes reloaded (on request)",true);}catch(e){}}
  try{_fs.watchFile(ROUTES_PATH,{interval:1000,persistent:false},function(){applyState("routes reloaded",true);});}catch(e){console.warn("[BYOK] "+PROCESS_LABEL+" watchFile failed: "+e.message);}
  function normalizeHost(host){return String(host||"").trim().replace(/^\\[|\\]$/g,"").toLowerCase();}
  function isCursorApiHost(host){host=normalizeHost(host);return/(^|\\.)api[234]\\.cursor\\.sh$|(^|\\.)api5\\.cursor\\.sh$|(^|\\.)gcpp\\.cursor\\.sh$|^api\\.playground\\.cursor\\.sh$/.test(host);}
  function pathOnly(pathname){pathname=String(pathname||"");var hash=pathname.indexOf("#");if(hash!==-1)pathname=pathname.slice(0,hash);var query=pathname.indexOf("?");return query===-1?pathname:pathname.slice(0,query);}
  // 同进程判定接口: 路由表是否接管某个 ConnectRPC 路径 (随 routes.json 热更新)
  globalThis.__byokRpcRouted=function(pathname){try{return shouldRedirect(pathname);}catch(e){return false;}};
  function shouldRedirect(pathname){ensureFresh();pathname=pathOnly(pathname);if(!pathname||pathname.length<2)return false;if(state.restSet.has(pathname))return true;var path=pathname.charAt(0)==="/"?pathname.slice(1):pathname;var slash=path.indexOf("/");if(slash===-1)return false;if(state.methodSet.has(path))return true;return state.svcSet.has(path.slice(0,slash));}
  function parseRequest(input){try{
    if(typeof input==="string"){var s=new URL(input);return{hostname:s.hostname,port:s.port,protocol:s.protocol,path:s.pathname+s.search,raw:input,kind:"string"};}
    if(input instanceof URL)return{hostname:input.hostname,port:input.port,protocol:input.protocol,path:input.pathname+input.search,raw:input,kind:"url"};
    if(input&&typeof input==="object"){var hostText=String(input.hostname||input.host||""),port=input.port||"";
      if(!input.hostname&&hostText.charAt(0)!=="["){var colon=hostText.lastIndexOf(":");if(colon>0&&/^\\d+$/.test(hostText.slice(colon+1))){if(!port)port=hostText.slice(colon+1);hostText=hostText.slice(0,colon);}}
      return{hostname:hostText,port:String(port||""),protocol:input.protocol||"",path:input.path||((input.pathname||"/")+(input.search||"")),raw:input,kind:"object"};}
  }catch(e){}return null;}
  function isConfiguredLocal(parsed){if(!parsed||(parsed.protocol&&parsed.protocol!=="http:"))return false;if(normalizeHost(parsed.hostname)!==normalizeHost(state.host))return false;return!parsed.port||String(parsed.port)===String(state.port);}
  function cloneHeaders(headers){var result={};if(!headers)return result;try{if(typeof Headers!=="undefined"&&headers instanceof Headers){headers.forEach(function(value,key){result[key]=value;});return result;}}catch(e){}
    if(Array.isArray(headers)){if(headers.length&&Array.isArray(headers[0])){for(var i=0;i<headers.length;i++)if(headers[i]&&headers[i].length>=2)result[String(headers[i][0])]=headers[i][1];}else{for(var j=0;j+1<headers.length;j+=2)result[String(headers[j])]=headers[j+1];}return result;}
    if(typeof headers==="object")for(var key in headers)if(Object.prototype.hasOwnProperty.call(headers,key))result[key]=headers[key];return result;}
  function routeHeaders(headers){var result=cloneHeaders(headers),hasWid=false;for(var key in result){var lower=key.toLowerCase();if(lower==="host"||lower===":authority")delete result[key];else if(lower==="x-client-wid")hasWid=true;}if(WINDOW_ID&&!hasWid)result["x-client-wid"]=WINDOW_ID;result["x-byok-route-source"]=PROCESS_LABEL;return result;}
  function localOptions(options){var result=Object.assign({},options||{});result.headers=routeHeaders(result.headers);result.agent=false;delete result.host;delete result.servername;delete result.createConnection;delete result.ALPNProtocols;return result;}
  function rewriteOptions(options){var result=localOptions(options);result.protocol="http:";result.hostname=state.host;result.port=state.port;return result;}
  function rewriteUrl(parsed){var path=parsed.path||"/";return state.base+(path.charAt(0)==="/"?path:"/"+path);}
  function directRequest(parsed,second,callback){var cb=typeof second==="function"?second:callback;if(parsed.kind==="object")return _directHttpRequest.call(_directHttpOwner,rewriteOptions(parsed.raw),cb);var options=typeof second==="function"||second==null?{}:second;return _directHttpRequest.call(_directHttpOwner,rewriteUrl(parsed),localOptions(options),cb);}
  function interceptRequest(isHttps){return function(input,options,callback){var parsed=parseRequest(input);if(parsed&&((isCursorApiHost(parsed.hostname)&&shouldRedirect(parsed.path))||isConfiguredLocal(parsed)))return directRequest(parsed,options,callback);var original=isHttps?_proxyHttpsRequest:_proxyHttpRequest;return original.call(isHttps?_https:_http,input,options,callback);};}
  function interceptGet(isHttps){return function(input,options,callback){var parsed=parseRequest(input);if(parsed&&((isCursorApiHost(parsed.hostname)&&shouldRedirect(parsed.path))||isConfiguredLocal(parsed))){var request=(isHttps?_https:_http).request(input,options,callback);request.end();return request;}var original=isHttps?_proxyHttpsGet:_proxyHttpGet;return original.call(isHttps?_https:_http,input,options,callback);};}
  _http.request=interceptRequest(false);_https.request=interceptRequest(true);_http.get=interceptGet(false);_https.get=interceptGet(true);${fetchBlock}
  try{if(typeof _module.syncBuiltinESMExports==="function")_module.syncBuiltinESMExports();}catch(e){console.warn("[BYOK] "+PROCESS_LABEL+" syncBuiltinESMExports failed: "+e.message);}
  console.log("[BYOK] "+PROCESS_LABEL+" HTTP/1.1 whitelist router active (config: "+ROUTES_PATH+")");
})();
/* ${HTTP11_ROUTER_SOURCE_MARKER}-END */\n`;
}

/** Verify executable call sites near the prepended entry payload, not a loose marker. */
export function isNodeHttp11RouterPatched(source, guardMarker, { requireFetch = false } = {}) {
  const head = source.slice(0, 24000);
  const ok = head.includes(`/* ${HTTP11_ROUTER_SOURCE_MARKER} */`)
    && head.includes(HTTP11_ROUTER_VERSION_MARKER)
    && head.includes(guardMarker)
    && head.includes('__byokOnRoutesChange')
    && head.includes('_http.request=interceptRequest(false)')
    && head.includes('_https.request=interceptRequest(true)')
    && head.includes('_module.syncBuiltinESMExports');
  if (!ok) return false;
  if (requireFetch && !head.includes('__byokFetchWrapped')) return false;
  return true;
}

/**
 * 剥离旧版本的路由块, 只保留当前版本。
 * 直接 install (而非 update) 时入口文件里可能残留旧版 payload; 若不剥离, 新版会叠加在旧版之上,
 * 同一进程出现两层 http.request 包装。
 */
export function stripLegacyRouterPayload(source) {
  return source.replace(ROUTER_BLOCK_RE, (block, marker) => (marker === HTTP11_ROUTER_SOURCE_MARKER ? block : ''));
}
