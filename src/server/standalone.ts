/**
 * Standalone BYOK Server — 零 vscode 依赖的独立 Node 入口
 *
 * 供 Molten Agent Window (无 VS Code Extension Host 的裸窗口 / 关掉最后一个 Editor 窗口后的
 * 接管场景) 通过 Cursor Electron Runtime (`ELECTRON_RUN_AS_NODE=1`) 拉起。
 *
 * 职责与 extension.ts 的 Server 部分保持 100% 对等:
 *   1. 读取 ~/.ccursor/routes.json 中的 host / port / collectorPort (支持环境变量覆盖)
 *   2. 启动唯一的 Fastify + ConnectRPC + /byok/panel + /byok/events + /byok/log-stream 服务
 *   3. 启动 routes.json / providers.json / web-tools.json 文件监听并同步 SSE / 缓存
 *   4. 端口已被其他 BYOK 实例占用 (EADDRINUSE) 时以退出码 42 干净退出，提示守护进程切入 standby
 *   5. 收到 SIGTERM / SIGINT / IPC 断开 / 受监督模式 stdin EOF (父进程异常退出或 SIGKILL) 时，
 *      广播 shutdown、关闭 Fastify 与 SQLite 后退出，杜绝孤儿进程
 */
import { resolve } from 'node:path'
import {
  ensureProvidersFile,
  onProvidersChange,
  startProvidersWatcher,
  stopProvidersWatcher,
} from './config/providersStore'
import {
  ensureRoutesFile,
  loadRoutes,
  onRoutesChange,
  startRoutesWatcher,
  stopRoutesWatcher,
} from './config/routesStore'
import {
  onWebToolsChange,
  startWebToolsWatcher,
  stopWebToolsWatcher,
} from './config/searchConfigStore'
import { DEFAULT_HOST, DEFAULT_PORT } from './data/defaults'
import { resetProviderInstanceCache } from './handlers/llm/providerRuntime'
import {
  bumpRefreshSignal,
  bumpRefreshSignalForModeChange,
  pushPanelStateUpdate,
  pushRoutesUpdate,
  startServer,
  stopServer,
} from './index'
import { initLogger } from './logger'

export const EXIT_CODE_PORT_IN_USE = 42

export interface StandaloneServerOptions {
  host?: string
  port?: number
  extensionPath?: string
  supervised?: boolean
  onLog?: (level: string, msg: string) => void
}

export interface StandaloneServerHandle {
  host: string
  port: number
  stop: () => Promise<void>
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw)
    return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback
}

function isAddrInUse(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const code = typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : ''
  return code === 'EADDRINUSE' || msg.includes('EADDRINUSE')
}

export async function startStandaloneServer(opts: StandaloneServerOptions = {}): Promise<StandaloneServerHandle> {
  const logOut = opts.onLog ?? ((level: string, msg: string) => {
    if (level === 'warn' || level === 'error')
      process.stderr.write(`[BYOK-STANDALONE] [${level}] ${msg}\n`)
  })
  initLogger((level, msg) => logOut(level, msg))

  await ensureRoutesFile()
  await ensureProvidersFile()
  const routesCfg = loadRoutes()

  const host = opts.host?.trim() || process.env.BYOK_SERVER_HOST?.trim() || routesCfg.server?.host || DEFAULT_HOST
  const port = opts.port ?? parsePort(process.env.BYOK_SERVER_PORT, routesCfg.server?.port || DEFAULT_PORT)
  const extensionPath = opts.extensionPath || process.env.BYOK_EXTENSION_PATH || resolve(__dirname, '..')

  const bound = await startServer({
    host,
    port,
    extensionPath,
  })

  // 与 extension.ts 对等的配置热同步: 裸 Agent Window 或外部编辑器改配置文件后立即生效
  startRoutesWatcher()
  startProvidersWatcher()
  startWebToolsWatcher()

  const disposeRoutes = onRoutesChange(() => {
    const next = loadRoutes()
    pushRoutesUpdate(next.redirect)
    bumpRefreshSignalForModeChange()
    pushPanelStateUpdate()
  })
  const disposeProviders = onProvidersChange(() => {
    resetProviderInstanceCache()
    bumpRefreshSignal()
    pushPanelStateUpdate()
  })
  const disposeWebTools = onWebToolsChange(() => {
    pushPanelStateUpdate()
  })

  // 冷启动兜底: 若 Molten 渲染层首批请求发生在独立 Server 启动的 ~200ms 窗口之前,
  // 等 SSE 连上后补发一次 refresh 信号刷新模型列表
  const bootRefreshTimer = setTimeout(() => {
    if (loadRoutes().byokMode)
      bumpRefreshSignal()
  }, 800)
  bootRefreshTimer.unref?.()

  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped)
      return
    stopped = true
    clearTimeout(bootRefreshTimer)
    disposeRoutes()
    disposeProviders()
    disposeWebTools()
    stopRoutesWatcher()
    stopProvidersWatcher()
    stopWebToolsWatcher()
    await stopServer()
  }

  return { host: bound.host, port: bound.port, stop }
}

async function runCliMain(): Promise<void> {
  let handle: StandaloneServerHandle | null = null
  let shuttingDown = false

  const shutdown = (reason: string) => {
    if (shuttingDown)
      return
    shuttingDown = true
    const forceExit = setTimeout(() => process.exit(0), 4000)
    forceExit.unref?.()
    void (async () => {
      try {
        await handle?.stop()
      }
      catch (err) {
        process.stderr.write(`[BYOK-STANDALONE] shutdown error (${reason}): ${err instanceof Error ? err.message : String(err)}\n`)
      }
      finally {
        clearTimeout(forceExit)
        process.exit(0)
      }
    })()
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('disconnect', () => shutdown('ipc-disconnect'))

  // 受 Molten engine 守护模式拉起时, 父进程关闭/崩溃/SIGKILL 会由内核立即关闭 stdin 管道,
  // 从而在所有平台 (macOS/Linux/Windows) 保证零孤儿进程残留
  if (process.env.BYOK_SUPERVISED === '1') {
    process.stdin.resume()
    process.stdin.on('end', () => shutdown('stdin-end'))
    process.stdin.on('close', () => shutdown('stdin-close'))
  }

  try {
    handle = await startStandaloneServer()
    if (shuttingDown) {
      await handle.stop()
      process.exit(0)
    }
  }
  catch (err) {
    if (isAddrInUse(err)) {
      process.exit(EXIT_CODE_PORT_IN_USE)
    }
    process.stderr.write(`[BYOK-STANDALONE] failed to start: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}

if (typeof require !== 'undefined' && require.main === module && process.env.BYOK_STANDALONE_NO_AUTO !== '1') {
  void runCliMain()
}
