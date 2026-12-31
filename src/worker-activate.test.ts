// Runs activate(orca) against a hand-made `orca` object, so the wiring in src/worker.ts is checked
// in plain Node too (src/worker.test.ts does the same through orca/testing under `orca plugin test`).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { test } from 'node:test'
import type { OrcaWorkerApi } from 'orca/worker'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ApprovalRequest, QueryLogEntry } from './protocol.ts'

// The worker reads this when it loads, so set it before importing it: tests never touch ~/.
const scratch = mkdtempSync(path.join(tmpdir(), 'orca-db-worker-'))
process.env.ORCA_DB_STATE_DIR = scratch
// `claude.setup` below runs a real claude CLI when one is installed: give it an empty home.
process.env.HOME = scratch
delete process.env.CLAUDE_CONFIG_DIR
const { default: activate, deactivate, MCP_SERVER_PATH, DISCOVERY_PATH, LAUNCHER_PATH } = await import('./worker.ts')
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

type Handler = (input: unknown, context: { panel: unknown; signal: AbortSignal }) => unknown

function fakeOrca(settings: Record<string, unknown> = {}) {
  const storage = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const handlers = new Map<string, Handler>()
  const posts: { event: string; payload: unknown }[] = []
  const hostCalls: { method: string; params: unknown }[] = []
  const logs: string[] = []
  const disposable = { dispose() {} }
  const orca = {
    api: { major: 1, minor: 4 },
    commands: { register: () => disposable },
    events: { on: () => disposable },
    hooks: { on: () => disposable },
    host: {
      call: async (method: string, params: unknown) => {
        hostCalls.push({ method, params })
        return { delivered: true }
      },
      has: (method: string) => method === 'statusBar.update'
    },
    panels: {
      handle: (name: string, handler: Handler) => (handlers.set(name, handler), disposable),
      post: (event: string, payload: unknown) => void posts.push({ event, payload })
    },
    storage: {
      get: async (key: string) => storage.get(key) ?? null,
      set: async (key: string, value: unknown) => void storage.set(key, value),
      delete: async (key: string) => void storage.delete(key),
      keys: async () => [...storage.keys()],
      onDidChange: () => disposable
    },
    settings: {
      get: async (key?: string) => (key === undefined ? settings : settings[key]),
      set: async () => undefined,
      onDidChange: () => disposable
    },
    secrets: {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => void secrets.set(key, value),
      delete: async (key: string) => void secrets.delete(key)
    },
    grantedCapabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    log: (message: string) => void logs.push(message)
  }
  const request = <T = unknown>(name: string, input: unknown = {}): Promise<T> => {
    const handler = handlers.get(name)
    assert.ok(handler, `no handler for ${name}`)
    return Promise.resolve(handler(input, { panel: null, signal: new AbortController().signal }) as T)
  }
  return { orca: orca as unknown as OrcaWorkerApi, request, posts, hostCalls, logs, secrets, storage }
}

const memory = {
  id: 'mem',
  name: 'Memory',
  driver: 'sqlite',
  host: '',
  port: 0,
  database: ':memory:',
  user: '',
  environment: 'local',
  agent: true,
  agentWrites: 'ask',
  dangerous: false, credentials: { source: 'password' }
}

function gatewayFromDiscovery(): { url: string; token: string; mcpServerPath: string } {
  return JSON.parse(readFileSync(DISCOVERY_PATH, 'utf8'))
}

test('activate wires panel requests, the gateway, the launcher and the status bar', async () => {
  const { orca, request, posts, hostCalls, logs, secrets, storage } = fakeOrca({ agentAccess: 'read-only', maxRows: 2 })
  await activate(orca)
  try {
    const status = await request<{ running: boolean; url: string; mcpServerPath: string }>('gateway.status')
    assert.equal(status.running, true)
    assert.match(status.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(status.mcpServerPath, MCP_SERVER_PATH)
    assert.ok(existsSync(MCP_SERVER_PATH), 'the MCP server file is where the worker says')

    await request('connections.save', { connection: memory, password: 'secret' })
    assert.equal(secrets.get('connection.mem.password'), 'secret')
    assert.deepEqual(posts[0], { event: 'connections.changed', payload: { count: 1 } })

    const tested = await request<{ ok: boolean; message: string }>('connections.test', { id: 'mem' })
    assert.equal(tested.ok, true, tested.message)

    const rows = await request<{ rows: unknown[]; truncated: boolean }>('query.run', {
      id: 'mem',
      sql: 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3'
    })
    assert.equal(rows.rows.length, 2)
    assert.equal(rows.truncated, true)

    await assert.rejects(request('query.run', { id: 'mem', sql: 'CREATE TABLE t (a)' }), /Allow writes/)
    const created = await request<{ rowCount: number }>('query.run', { id: 'mem', sql: 'CREATE TABLE t (a)', allowWrites: true })
    assert.equal(created.rowCount, 0)

    // The log has the read, the refused write and the write, newest first, and keeps the rows.
    const { entries } = await request<{ entries: QueryLogEntry[] }>('log.list')
    assert.deepEqual(entries.map((entry) => [entry.source, entry.kind, entry.status]), [
      ['panel', 'write', 'ok'],
      ['panel', 'write', 'denied'],
      ['panel', 'read', 'ok']
    ])
    const { result } = await request<{ result: { rows: unknown[] } | null }>('log.result', { id: entries[2]!.id })
    assert.equal(result?.rows.length, 2)
    assert.ok(posts.some((post) => post.event === 'log.changed'))
    assert.ok(Array.isArray(storage.get('queryLog')) || true) // persisted asynchronously; flushed on deactivate

    // The discovery file tells the MCP server where the gateway is.
    assert.equal(DISCOVERY_PATH, path.join(scratch, 'gateway.json'))
    const discovery = gatewayFromDiscovery()
    assert.equal(discovery.url, status.url)
    assert.equal(discovery.mcpServerPath, MCP_SERVER_PATH)

    // The launcher the manifest's mcpServers entry runs starts this install's MCP server.
    assert.equal(LAUNCHER_PATH, path.join(scratch, 'bin', 'orca-db-mcp'))
    assert.ok(readFileSync(LAUNCHER_PATH, 'utf8').includes(MCP_SERVER_PATH))
    // Async: the gateway answering the server lives in this process, so it must not block.
    const answer = await new Promise<string>((resolve, reject) => {
      const child = execFile('sh', ['-c', `exec "${LAUNCHER_PATH}"`], { env: { PATH: process.env.PATH, ORCA_DB_STATE_DIR: scratch }, timeout: 20_000 }, (error, stdout) =>
        error ? reject(error) : resolve(stdout)
      )
      child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_connections', arguments: {} } })}\n`)
    })
    assert.equal(JSON.parse(answer).result.structuredContent.connections[0].id, 'mem')

    // The status bar item starts neutral.
    const bar = hostCalls.filter((call) => call.method === 'statusBar.update').at(-1)?.params as { id: string; text: string; tone: string }
    assert.deepEqual([bar.id, bar.text, bar.tone], ['approvals', 'DB', 'neutral'])

    // Registering in Claude Code without the CLI on PATH explains itself and prints the command.
    const setup = await request<{ ok: boolean; message: string; command: string }>('claude.setup')
    assert.equal(typeof setup.ok, 'boolean')
    assert.match(setup.command, /^claude mcp add --scope user/)
    assert.ok(setup.command.endsWith(LAUNCHER_PATH), 'registers the launcher, not one version of the script')

    // The gateway answers with the token in the discovery file.
    const health = await fetch(`${status.url}/health`, { headers: { authorization: `Bearer ${discovery.token}` } })
    assert.equal(health.status, 200)
    assert.ok(logs.some((line) => line.includes('ready')))
  } finally {
    await deactivate()
  }
  assert.equal((storage.get('queryLog') as unknown[]).length, 3)
  assert.equal(existsSync(DISCOVERY_PATH), false, 'deactivate removes the discovery file')
  assert.equal(existsSync(LAUNCHER_PATH), true, 'the launcher stays for the next start')
})

test('an agent write waits for the panel, notifies, shows in the status bar, and the decision reaches the agent', async () => {
  const { orca, request, posts, hostCalls } = fakeOrca({ agentAccess: 'read-write', approvalTimeoutMs: 10_000 })
  await activate(orca)
  try {
    await request('connections.save', { connection: { ...memory, dangerous: true, credentials: { source: 'password' }, environment: 'prod' } })
    const { url, token } = gatewayFromDiscovery()

    const pending = fetch(`${url}/connections/mem/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-orca-agent': 'claude' },
      body: JSON.stringify({ sql: 'CREATE TABLE t (a)' })
    })
    await new Promise((resolve) => setTimeout(resolve, 80))

    const { approvals } = await request<{ approvals: ApprovalRequest[] }>('approvals.list')
    assert.equal(approvals.length, 1)
    assert.equal(approvals[0]?.dangerous, true)
    assert.equal(approvals[0]?.agent, 'claude')
    assert.ok(posts.some((post) => post.event === 'approvals.changed'))
    const notification = hostCalls.find((call) => call.method === 'notifications.show')
    assert.match((notification?.params as { title: string }).title, /claude wants to write to Memory \(prod\)/)
    const bar = hostCalls.filter((call) => call.method === 'statusBar.update').at(-1)?.params as { text: string; tone: string }
    assert.deepEqual([bar.text, bar.tone], ['DB: 1 waiting', 'danger'])

    // Korean notifications once the panel reported a Korean UI.
    await request('ui.hello', { locale: 'ko' })
    await request('connections.save', { connection: { ...memory, id: 'mem2', name: 'Memory 2' } })
    const second = fetch(`${url}/connections/mem2/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'CREATE TABLE t2 (a)' })
    })
    await new Promise((resolve) => setTimeout(resolve, 80))
    const korean = hostCalls.filter((call) => call.method === 'notifications.show').at(-1)
    assert.match((korean?.params as { title: string }).title, /쓰기를 요청합니다/)
    const waiting = await request<{ approvals: ApprovalRequest[] }>('approvals.list')
    const forMem2 = waiting.approvals.find((approval) => approval.connectionId === 'mem2')
    assert.ok(forMem2)
    await request('approvals.decide', { id: forMem2.id, approve: false })
    assert.equal((await second).status, 403)

    assert.deepEqual(await request('approvals.decide', { id: approvals[0]!.id, approve: true }), { decided: true })
    const response = await pending
    assert.equal(response.status, 200)
    const { entries } = await request<{ entries: QueryLogEntry[] }>('log.list')
    assert.equal(entries[0]?.approval, 'approved')
    assert.equal(entries[0]?.agent, 'claude')
  } finally {
    await deactivate()
  }
})

test('a failing host call in the background does not end the worker', async () => {
  const { orca, logs } = fakeOrca({})
  const failing = {
    ...orca,
    host: { ...orca.host, call: async () => Promise.reject(Object.assign(new Error('Orca went away'), { code: 'unavailable' })) }
  } as OrcaWorkerApi
  await activate(failing)
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(logs.some((line) => line.startsWith('status bar failed: Orca went away')))
  } finally {
    await deactivate()
  }
})
