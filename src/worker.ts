// The plugin's own worker (`main` in orca-plugin.json). Because the manifest lists a status bar
// item, Orca starts it when the plugin is enabled and keeps it running, so the agent gateway stays
// up for the MCP server Orca gives its agents (`contributes.mcpServers`).
// Orca transpiles this file when it loads: no build step. A restart drops in-memory state, so
// everything that must last is in orca.storage / orca.secrets.
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerClaudeMcpServer, type McpServerCommand } from './agent/claude-setup.ts'
import { defaultDiscoveryPath, launcherPath, removeDiscoveryFile, stateDir, writeDiscoveryFile, writeLauncher } from './agent/discovery.ts'
import { findRuntime, runtimeCandidates } from './agent/runtime.ts'
import { ApprovalQueue } from './approvals/queue.ts'
import { SecretsManager } from './aws/secrets-manager.ts'
import { ConnectionStore, validateConnection } from './connections.ts'
import { DbService, DEFAULT_SETTINGS, type DbServiceSettings } from './db/service.ts'
import { errorMessage, hostError } from './errors.ts'
import { startGateway, type Gateway } from './gateway/server.ts'
import { QueryLog } from './log/query-log.ts'
import type { AgentAccess, ApprovalRequest, GatewayStatus } from './protocol.ts'

const VERSION = '0.7.1'
const AGENT_ACCESS_VALUES: readonly AgentAccess[] = ['off', 'read-only', 'read-write']
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000

export const MCP_SERVER_PATH = path.resolve(import.meta.dirname, '..', 'mcp', 'orca-db-mcp.mjs')
/** Overridable (ORCA_DB_STATE_DIR, ORCA_DB_DISCOVERY_FILE) so tests never touch the real home directory. */
export const DISCOVERY_PATH = process.env.ORCA_DB_DISCOVERY_FILE || defaultDiscoveryPath(stateDir())
export const LAUNCHER_PATH = launcherPath(stateDir())
const STATUS_ITEM = 'approvals'
const NO_RUNTIME = 'No program on this machine could run the orca-db MCP server. Install Node.js 18 or newer, then restart the plugin.'

type Settings = DbServiceSettings & { approvalTimeoutMs: number }

function integer(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

function readSettings(raw: unknown): Settings {
  const settings = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const access = settings.agentAccess
  return {
    queryTimeoutMs: integer(settings.queryTimeoutMs, DEFAULT_SETTINGS.queryTimeoutMs),
    maxRows: integer(settings.maxRows, DEFAULT_SETTINGS.maxRows),
    connectTimeoutMs: DEFAULT_SETTINGS.connectTimeoutMs,
    agentAccess: (AGENT_ACCESS_VALUES as readonly unknown[]).includes(access) ? (access as AgentAccess) : 'read-only',
    approvalTimeoutMs: integer(settings.approvalTimeoutMs, DEFAULT_APPROVAL_TIMEOUT_MS)
  }
}

let gateway: Gateway | null = null
let gatewayError: string | null = null
let approvals: ApprovalQueue | null = null
let launcherWritten = false
let log: QueryLog | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const store = new ConnectionStore(orca)

  // Any host call can reject with `unavailable` when Orca's main process goes away, and an
  // unhandled rejection ends the worker before deactivate runs, so background calls are caught.
  const background = (what: string, work: Promise<unknown>): void => {
    work.catch((error: unknown) => orca.log(`${what} failed: ${errorMessage(error)}`))
  }

  let settings = readSettings(await orca.settings.get())
  orca.settings.onDidChange(() => {
    background(
      'reading settings',
      orca.settings.get().then((raw) => {
        settings = readSettings(raw)
      })
    )
  })

  // The panel reports Orca's UI language; until then notifications are English.
  let korean = false

  const queue = new ApprovalQueue({
    get timeoutMs() {
      return settings.approvalTimeoutMs
    },
    onChange: (requests) => {
      orca.panels.post('approvals.changed', { count: requests.length })
      showWaiting(requests)
    },
    onRequest: (request) => {
      if (!orca.grantedCapabilities.includes('notifications:show')) {
        return
      }
      const where = request.environment ? `${request.connectionName} (${request.environment})` : request.connectionName
      const agent = request.agent ?? (korean ? '에이전트' : 'An agent')
      const sql = request.sql.slice(0, 120)
      background(
        'notification',
        orca.host.call(
          'notifications.show',
          korean
            ? {
                title: `${agent}이(가) ${where}에 쓰기를 요청합니다`,
                body: `${request.dangerous ? '위험 환경입니다. ' : ''}DB Connector 패널에서 승인하거나 거부하세요: ${sql}`
              }
            : {
                title: `${agent} wants to write to ${where}`,
                body: `${request.dangerous ? 'DANGEROUS environment. ' : ''}Open the DB Connector panel to approve or refuse: ${sql}`
              }
        )
      )
    }
  })

  // The status bar item says how many agent writes wait, and in which tone.
  function showWaiting(requests: readonly ApprovalRequest[]): void {
    if (!orca.host.has('statusBar.update')) {
      return
    }
    const waiting = requests.length
    const dangerous = requests.some((request) => request.dangerous)
    const text = waiting === 0 ? 'DB' : korean ? `DB 승인 대기 ${waiting}` : `DB: ${waiting} waiting`
    const tooltip =
      waiting === 0
        ? korean
          ? 'DB Connector: 승인 대기 중인 에이전트 쓰기 없음'
          : 'DB Connector: no agent writes waiting'
        : korean
          ? 'DB Connector 패널에서 승인하거나 거부하세요'
          : 'Approve or refuse them in the DB Connector panel'
    background(
      'status bar',
      orca.host.call('statusBar.update', { id: STATUS_ITEM, text, tone: waiting === 0 ? 'neutral' : dangerous ? 'danger' : 'warning', tooltip })
    )
  }
  approvals = queue

  const queryLog = new QueryLog({
    store: orca.storage,
    onChange: (entries) => orca.panels.post('log.changed', { count: entries.length })
  })
  await queryLog.load()
  log = queryLog

  const secrets = new SecretsManager()
  const service = new DbService({
    getConnection: (id) => store.get(id),
    password: (id) => store.password(id),
    settings: async () => settings,
    approvals: queue,
    log: queryLog,
    secrets,
    trace: (message) => orca.log(message)
  })

  const announce = async (): Promise<void> => {
    orca.panels.post('connections.changed', { count: (await store.list()).length })
  }

  // Panel requests.
  orca.panels.handle('connections.list', async () => ({ connections: await store.list() }))
  orca.panels.handle('connections.save', async ({ connection, password }) => {
    const saved = await store.save(validateConnection(connection), password)
    secrets.forget()
    await announce()
    return { connection: saved }
  })
  orca.panels.handle('connections.remove', async ({ id }) => {
    const removed = await store.remove(id)
    if (removed) {
      await announce()
    }
    return { removed }
  })
  orca.panels.handle('connections.test', ({ id }) => service.test(id))
  orca.panels.handle('schema.list', async ({ id }) => ({ tables: await service.schema(id) }))
  orca.panels.handle('query.run', ({ id, sql, allowWrites, confirmed }, { signal }) =>
    service.query({ id, sql, source: 'panel', allowWrites: allowWrites === true, confirmed: confirmed === true, signal })
  )
  orca.panels.handle(
    'gateway.status',
    async (): Promise<GatewayStatus> => ({
      running: gateway !== null,
      url: gateway?.url ?? null,
      agentAccess: settings.agentAccess,
      mcpServerPath: MCP_SERVER_PATH,
      discoveryPath: DISCOVERY_PATH,
      launcherPath: launcherWritten ? LAUNCHER_PATH : null,
      error: gatewayError
    })
  )
  orca.panels.handle('approvals.list', async () => ({ approvals: queue.list() }))
  orca.panels.handle('approvals.decide', async ({ id, approve }) => ({ decided: queue.decide(id, approve === true) }))
  orca.panels.handle('log.list', async () => ({ entries: queryLog.list() }))
  orca.panels.handle('log.result', async ({ id }) => ({ result: queryLog.result(id) }))
  orca.panels.handle('log.clear', async () => ({ cleared: queryLog.clear() }))
  orca.panels.handle('ui.hello', async ({ locale }) => {
    korean = typeof locale === 'string' && /^ko(?:[-_]|$)/i.test(locale)
    showWaiting(queue.list())
    return { ok: true as const }
  })

  // Registers the MCP server in Claude Code's own settings, for Claude Code started outside Orca
  // (and on Windows, where the manifest's `sh` launcher cannot run).
  orca.panels.handle('claude.setup', async () => {
    // Waiting for the check first: registering a launcher that cannot start helps nobody.
    const program = await runtime
    if (program === null) {
      throw hostError('unavailable', NO_RUNTIME)
    }
    const server: McpServerCommand = launcherWritten
      ? { command: LAUNCHER_PATH, args: [] }
      : { command: program, args: [MCP_SERVER_PATH], env: { ELECTRON_RUN_AS_NODE: '1' } }
    return registerClaudeMcpServer({ server })
  })

  // The agent gateway: loopback HTTP with a per-start token.
  try {
    gateway = await startGateway({
      service,
      listConnections: () => store.list(),
      agentAccess: async () => settings.agentAccess,
      version: VERSION
    })
    gatewayError = null
    orca.log(`agent gateway listening on ${gateway.url} (${settings.agentAccess})`)
    try {
      writeDiscoveryFile(DISCOVERY_PATH, { url: gateway.url, token: gateway.token, startedAt: Date.now(), mcpServerPath: MCP_SERVER_PATH })
    } catch (error) {
      orca.log(`could not write the gateway discovery file: ${errorMessage(error)}`)
    }
  } catch (error) {
    gatewayError = errorMessage(error)
    orca.log(`agent gateway failed to start: ${gatewayError}`)
  }

  // The launcher `contributes.mcpServers` runs. Written at once with the likeliest program, since
  // an agent may start any moment, then again if trying the candidates picks another one.
  const likely = runtimeCandidates()[0] ?? null
  const launch = (program: string | null): void => {
    try {
      launcherWritten = writeLauncher(LAUNCHER_PATH, program, MCP_SERVER_PATH)
    } catch (error) {
      orca.log(`could not write the MCP launcher: ${errorMessage(error)}`)
    }
  }
  launch(likely)
  const runtime = findRuntime(MCP_SERVER_PATH).then((program) => {
    if (program !== likely) {
      launch(program)
    }
    orca.log(program === null ? NO_RUNTIME : `MCP server runs with ${program}${launcherWritten ? `, launcher at ${LAUNCHER_PATH}` : ''}`)
    return program
  })
  showWaiting([])

  orca.log(`DB Connector ${VERSION} ready`)
}

export async function deactivate(): Promise<void> {
  approvals?.dispose()
  approvals = null
  if (gateway !== null) {
    await gateway.close()
    gateway = null
  }
  // The launcher stays: Orca may start the MCP server before the next worker start rewrites it,
  // and the server then explains that the gateway is down instead of failing to start at all.
  removeDiscoveryFile(DISCOVERY_PATH)
  await log?.flush()
  log = null
}
