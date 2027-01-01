/**
 * Molten Engine Standalone BYOK Server Supervisor
 *
 * 背景:
 *   Cursor 3.26.16+ 默认使用 Molten Agent Window (molten/dist/renderer + molten/dist/engine),
 *   该窗口不启动 VS Code Workbench 也不加载 Extension Host。因此在以下两种场景下,
 *   原本运行在 Extension Host 内的唯一 BYOK Server (127.0.0.1:39831) 会缺失或被关停:
 *     1. 裸开 Molten Agent Window (无任何 Editor 窗口);
 *     2. Editor + Molten 同开后关掉最后一个 Editor 窗口 (deactivate → stopServer)。
 *
 * 设计 (严格维持"全机唯一 Server"):
 *   - 注入到 molten/dist/engine/engine-entry.cjs (3.26–3.28 为 engine.cjs) 入口;
 *   - 启动时探测 http://<host>:<port>/health:
 *       · offline  → 用 Cursor 自身 Electron 二进制 (ELECTRON_RUN_AS_NODE=1) 拉起
 *                    extensions/cursor2plus/dist/server-standalone.js 独立子进程;
 *       · byok     → 进入 standby, 订阅 /byok/events SSE + 心跳兜底; 收到 event: shutdown
 *                    或探测掉线后立刻接管拉起;
 *       · occupied → 记录日志并退避, 不与非 BYOK 进程争抢端口;
 *   - 并发竞争 (EADDRINUSE): server-standalone.js 返回退出码 42 → 自动切入 standby;
 *   - 退出清理: engine 退出时发 SIGTERM + 关闭 stdin 管道; 即使 engine 被 SIGKILL,
 *     内核关闭 stdin 管道也会立即触发 server-standalone.js 优雅关闭并退出, 零孤儿进程。
 */
import {
  CCURSOR_DIR_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  ROUTES_FILE_NAME,
} from './defaults.js';

export const MOLTEN_SERVER_SUPERVISOR_MARKER = '__byokMoltenServerSupervisorV1';
export const MOLTEN_SERVER_SUPERVISOR_SOURCE_MARKER = 'BYOK-MOLTEN-SERVER-SUPERVISOR-V1';

const SUPERVISOR_BLOCK_RE = /\/\* (BYOK-MOLTEN-SERVER-SUPERVISOR-V\d+) \*\/[\s\S]*?\/\* \1-END \*\/\n?/g;

export function buildMoltenServerSupervisorPayload() {
  const marker = JSON.stringify(MOLTEN_SERVER_SUPERVISOR_MARKER);
  const ccursorDir = JSON.stringify(CCURSOR_DIR_NAME);
  const routesFile = JSON.stringify(ROUTES_FILE_NAME);
  const fallbackHost = JSON.stringify(DEFAULT_HOST);
  const fallbackPort = String(DEFAULT_PORT);

  return `/* ${MOLTEN_SERVER_SUPERVISOR_SOURCE_MARKER} */
(function(){
  var MARKER=${marker};
  if(globalThis[MARKER])return;
  globalThis[MARKER]=true;
  var _http=require("http"),_fs=require("fs"),_path=require("path"),_os=require("os"),_cp=require("child_process");
  var ROUTES_PATH=_path.join(_os.homedir(),${ccursorDir},${routesFile});
  var FALLBACK_HOST=${fallbackHost},FALLBACK_PORT=${fallbackPort};
  var EXIT_PORT_IN_USE=42;
  var HEARTBEAT_MS=Math.max(250,parseInt(process.env.BYOK_SUPERVISOR_HEARTBEAT_MS||"3000",10)||3000);
  var EXT_DIR=_path.resolve(__dirname,"..","..","..","extensions","cursor2plus");
  var STANDALONE_SCRIPT=process.env.BYOK_STANDALONE_SCRIPT||_path.join(EXT_DIR,"dist","server-standalone.js");
  var child=null,childStartedAt=0,sseReq=null,hbTimer=null,retryTimer=null,takeoverInFlight=false,shuttingDown=false,crashCount=0,occupiedWarned=false,missingWarned=false;

  function readTarget(){
    try{
      var cfg=JSON.parse(_fs.readFileSync(ROUTES_PATH,"utf-8"));
      var host=cfg&&cfg.server&&typeof cfg.server.host==="string"&&cfg.server.host.trim()?cfg.server.host.trim():FALLBACK_HOST;
      var rawPort=cfg&&cfg.server&&cfg.server.port;
      var port=parseInt(String(rawPort||""),10);
      if(!Number.isInteger(port)||port<=0||port>65535)port=FALLBACK_PORT;
      return{host:host,port:port};
    }catch(e){return{host:FALLBACK_HOST,port:FALLBACK_PORT};}
  }

  function probeHealth(cfg,cb){
    var done=false;
    function finish(kind){if(done)return;done=true;cb(kind);}
    try{
      var req=_http.request({protocol:"http:",hostname:cfg.host,port:cfg.port,path:"/health",method:"GET",agent:false,timeout:800},function(res){
        var body="";
        res.on("data",function(c){if(body.length<4096)body+=c.toString("utf-8");});
        res.on("end",function(){
          if(res.statusCode===200){
            try{var j=JSON.parse(body);if(j&&j.ok===true&&j.mode==="byok"){finish("byok");return;}}catch(e){}
          }
          finish("occupied");
        });
      });
      req.on("timeout",function(){try{req.destroy();}catch(e){}finish("offline");});
      req.on("error",function(){finish("offline");});
      req.end();
    }catch(e){finish("offline");}
  }

  function closeSse(){
    if(sseReq){try{sseReq.destroy();}catch(e){}sseReq=null;}
  }

  function stopHeartbeat(){
    if(hbTimer){clearInterval(hbTimer);hbTimer=null;}
  }

  function clearRetry(){
    if(retryTimer){clearTimeout(retryTimer);retryTimer=null;}
  }

  function scheduleEnsure(delayMs){
    if(shuttingDown)return;
    clearRetry();
    retryTimer=setTimeout(function(){retryTimer=null;ensureServerOrStandby();},delayMs);
    if(retryTimer.unref)retryTimer.unref();
  }

  function connectStandbySse(cfg){
    if(shuttingDown||child||sseReq)return;
    try{
      var req=_http.request({protocol:"http:",hostname:cfg.host,port:cfg.port,path:"/byok/events",method:"GET",agent:false,headers:{"Accept":"text/event-stream"}},function(res){
        if(res.statusCode!==200){
          try{res.resume();}catch(e){}
          sseReq=null;
          return;
        }
        var buf="";
        res.on("data",function(chunk){
          buf+=chunk.toString("utf-8");
          var parts=buf.split("\\n\\n");
          buf=parts.pop()||"";
          for(var i=0;i<parts.length;i++){
            var lines=parts[i].split("\\n");
            for(var j=0;j<lines.length;j++){
              if(lines[j].trim()==="event: shutdown"){
                console.log("[BYOK] molten-supervisor received shutdown signal, attempting takeover");
                closeSse();
                attemptTakeover(150+Math.floor(Math.random()*250));
                return;
              }
            }
          }
        });
        res.on("end",function(){
          if(sseReq===req)sseReq=null;
          if(!shuttingDown&&!child)scheduleEnsure(400);
        });
      });
      req.on("error",function(){
        if(sseReq===req)sseReq=null;
      });
      req.end();
      sseReq=req;
    }catch(e){sseReq=null;}
  }

  function startHeartbeat(){
    if(hbTimer||shuttingDown)return;
    hbTimer=setInterval(function(){
      if(shuttingDown||child){stopHeartbeat();return;}
      var cfg=readTarget();
      probeHealth(cfg,function(kind){
        if(shuttingDown||child)return;
        if(kind==="offline"){
          console.log("[BYOK] molten-supervisor heartbeat detected server offline, attempting takeover");
          attemptTakeover(0);
        }else if(kind==="byok"){
          occupiedWarned=false;
          if(!sseReq)connectStandbySse(cfg);
        }else if(kind==="occupied"){
          if(!occupiedWarned){occupiedWarned=true;console.warn("[BYOK] molten-supervisor port "+cfg.port+" is occupied by a non-BYOK process");}
          closeSse();
        }
      });
    },HEARTBEAT_MS);
    if(hbTimer.unref)hbTimer.unref();
  }

  function enterStandby(cfg){
    if(shuttingDown||child)return;
    occupiedWarned=false;
    connectStandbySse(cfg);
    startHeartbeat();
  }

  function spawnStandalone(cfg){
    if(shuttingDown||child)return;
    if(!_fs.existsSync(STANDALONE_SCRIPT)){
      if(!missingWarned){missingWarned=true;console.warn("[BYOK] molten-supervisor standalone server missing: "+STANDALONE_SCRIPT);}
      return;
    }
    missingWarned=false;
    closeSse();
    stopHeartbeat();
    clearRetry();
    var env=Object.assign({},process.env,{
      ELECTRON_RUN_AS_NODE:"1",
      BYOK_SUPERVISED:"1",
      BYOK_SERVER_HOST:cfg.host,
      BYOK_SERVER_PORT:String(cfg.port),
      BYOK_EXTENSION_PATH:EXT_DIR
    });
    var proc;
    try{
      proc=_cp.spawn(process.execPath,[STANDALONE_SCRIPT],{env:env,stdio:["pipe","ignore","pipe"],windowsHide:true});
    }catch(e){
      console.warn("[BYOK] molten-supervisor spawn failed: "+(e&&e.message||e));
      scheduleEnsure(3000);
      return;
    }
    child=proc;
    childStartedAt=Date.now();
    if(proc.stdin&&typeof proc.stdin.on==="function"){proc.stdin.on("error",function(){});}
    if(proc.stderr){
      proc.stderr.on("data",function(d){
        var txt=String(d||"").trim();
        if(txt)console.warn("[BYOK] molten-supervisor "+txt.slice(0,500));
      });
    }
    proc.on("error",function(err){
      console.warn("[BYOK] molten-supervisor child error: "+(err&&err.message||err));
    });
    proc.on("exit",function(code){
      if(child===proc)child=null;
      if(shuttingDown)return;
      if(Date.now()-childStartedAt>15000)crashCount=0;
      if(code===EXIT_PORT_IN_USE){
        crashCount=0;
        console.log("[BYOK] molten-supervisor port "+cfg.port+" claimed by another BYOK instance, switching to standby");
        enterStandby(readTarget());
        return;
      }
      crashCount++;
      var delay=crashCount>5?15000:Math.min(15000,1000*Math.pow(2,crashCount-1));
      console.warn("[BYOK] molten-supervisor standalone server exited (code="+code+"), retrying in "+delay+"ms");
      scheduleEnsure(delay);
    });
    console.log("[BYOK] molten-supervisor spawned standalone server (pid="+proc.pid+") -> http://"+cfg.host+":"+cfg.port);
  }

  function attemptTakeover(jitterMs){
    if(shuttingDown||child||takeoverInFlight)return;
    takeoverInFlight=true;
    var run=function(){
      if(shuttingDown||child){takeoverInFlight=false;return;}
      var cfg=readTarget();
      probeHealth(cfg,function(kind){
        takeoverInFlight=false;
        if(shuttingDown||child)return;
        if(kind==="offline"){spawnStandalone(cfg);}
        else if(kind==="byok"){enterStandby(cfg);}
        else{
          if(!occupiedWarned){occupiedWarned=true;console.warn("[BYOK] molten-supervisor port "+cfg.port+" is occupied by a non-BYOK process");}
          startHeartbeat();
        }
      });
    };
    if(jitterMs>0){
      var t=setTimeout(run,jitterMs);
      if(t.unref)t.unref();
    }else{run();}
  }

  function ensureServerOrStandby(){
    if(shuttingDown||child)return;
    var cfg=readTarget();
    probeHealth(cfg,function(kind){
      if(shuttingDown||child)return;
      if(kind==="offline"){spawnStandalone(cfg);}
      else if(kind==="byok"){
        console.log("[BYOK] molten-supervisor detected existing BYOK server at http://"+cfg.host+":"+cfg.port+", running in standby");
        enterStandby(cfg);
      }else{
        if(!occupiedWarned){occupiedWarned=true;console.warn("[BYOK] molten-supervisor port "+cfg.port+" is occupied by a non-BYOK process");}
        startHeartbeat();
      }
    });
  }

  function stopChild(){
    shuttingDown=true;
    closeSse();
    stopHeartbeat();
    clearRetry();
    if(child){
      var p=child;
      child=null;
      try{if(p.stdin&&!p.stdin.destroyed)p.stdin.end();}catch(e){}
      try{p.kill("SIGTERM");}catch(e){}
    }
  }

  // 不拦截 SIGTERM/SIGINT 以免干扰 engine.cjs 自身退出信号处置;
  // engine 正常退出走 exit/beforeExit, 被信号直接终止/SIGKILL 时内核立即关闭 child.stdin 管道触发零孤儿退出。
  process.on("exit",stopChild);
  process.on("beforeExit",stopChild);

  ensureServerOrStandby();
})();
/* ${MOLTEN_SERVER_SUPERVISOR_SOURCE_MARKER}-END */\n`;
}

export function isMoltenServerSupervisorPatched(source) {
  const head = source.slice(0, 32000);
  return head.includes(`/* ${MOLTEN_SERVER_SUPERVISOR_SOURCE_MARKER} */`)
    && head.includes(MOLTEN_SERVER_SUPERVISOR_MARKER)
    && head.includes('server-standalone.js')
    && head.includes('ELECTRON_RUN_AS_NODE');
}

export function stripLegacySupervisorPayload(source) {
  return source.replace(SUPERVISOR_BLOCK_RE, (block, marker) => (marker === MOLTEN_SERVER_SUPERVISOR_SOURCE_MARKER ? block : ''));
}
