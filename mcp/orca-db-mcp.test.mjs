// Spawns the MCP server against a gateway running in this process over a temporary SQLite file.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ApprovalQueue } from '../src/approvals/queue.ts'
import { SecretsManager } from '../src/aws/secrets-manager.ts'
import { DbService, DEFAULT_SETTINGS } from '../src/db/service.ts'
import { sqliteDriver } from '../src/drivers/sqlite.ts'
import { QueryLog } from '../src/log/query-log.ts'
import { startGateway } from '../src/gateway/server.ts'
import { agentFromClientInfo, createGatewayClient, handleMessage, TOOLS } from './orca-db-mcp.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const dir = mkdtempSync(path.join(tmpdir(), 'orca-db-mcp-'))
const connection = { id: 'local', name: 'Local', driver: 'sqlite', host: '', port: 0, database: path.join(dir, 'a.db'), user: '', environment: 'test', agent: true, agentWrites: 'ask', dangerous: false, credentials: { source: 'password' } }
let gateway
const queryLog = new QueryLog()

before(async () => {
  const client = await sqliteDriver.connect(connection, null, { readOnly: false, connectTimeoutMs: 1000, queryTimeoutMs: 1000 })
  await client.query('CREATE TABLE t (n INTEGER PRIMARY KEY, s TEXT)', { maxRows: 1 })
  await client.query("INSERT INTO t VALUES (1, 'a'), (2, 'b')", { maxRows: 1 })
  await client.close()
  gateway = await startGateway({
    service: new DbService({
      getConnection: async (id) => (id === 'local' ? connection : null),
      password: async () => null,
      settings: async () => DEFAULT_SETTINGS,
      approvals: new ApprovalQueue({ timeoutMs: 1000 }),
      log: queryLog,
      secrets: new SecretsManager({ cli: null })
    }),
    listConnections: async () => [connection],
    agentAccess: async () => 'read-only',
    version: 'test'
  })
})

after(async () => {
  await gateway.close()
  rmSync(dir, { recursive: true, force: true })
})

function startServer() {
  const child = spawn(process.execPath, [path.join(here, 'orca-db-mcp.mjs')], {
    env: { ...process.env, ORCA_DB_GATEWAY_URL: gateway.url, ORCA_DB_GATEWAY_TOKEN: gateway.token },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  lines.on('line', (line) => {
    const message = JSON.parse(line)
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  let nextId = 1
  return {
    request(method, params) {
      const id = nextId++
      return new Promise((resolve) => {
        pending.set(id, resolve)
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    close() {
      child.stdin.end()
      return new Promise((resolve) => child.once('exit', resolve))
    }
  }
}

test('initialize, list tools, call tools over stdio', async () => {
  const server = startServer()
  const init = await server.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.0' } })
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.equal(init.result.serverInfo.name, 'orca-db-connector')
  server.notify('notifications/initialized')

  const tools = await server.request('tools/list')
  assert.deepEqual(tools.result.tools.map((tool) => tool.name), ['list_connections', 'describe_schema', 'run_query'])

  const list = await server.request('tools/call', { name: 'list_connections', arguments: {} })
  assert.equal(list.result.structuredContent.connections[0].id, 'local')
  assert.equal(list.result.structuredContent.connections[0].agentWrites, 'ask')

  const schema = await server.request('tools/call', { name: 'describe_schema', arguments: { connection: 'local' } })
  assert.equal(schema.result.structuredContent.tables[0].name, 't')

  const query = await server.request('tools/call', { name: 'run_query', arguments: { connection: 'local', sql: 'SELECT * FROM t ORDER BY n', max_rows: 1 } })
  assert.deepEqual(query.result.structuredContent.rows, [{ n: 1, s: 'a' }])
  assert.equal(queryLog.list()[0]?.agent, 'claude', 'the log names the agent from clientInfo')
  assert.equal(query.result.structuredContent.truncated, true)
  assert.match(query.result.content[0].text, /"n": 1/)

  const refused = await server.request('tools/call', { name: 'run_query', arguments: { connection: 'local', sql: 'DELETE FROM t' } })
  assert.equal(refused.result.isError, true)
  assert.match(refused.result.content[0].text, /not_permitted/)

  const unknown = await server.request('nope')
  assert.equal(unknown.error.code, -32601)
  assert.equal((await server.request('ping')).result !== undefined, true)
  const exit = await server.close()
  assert.equal(exit, 0)
})

test('names the agent from the MCP client', async () => {
  assert.equal(agentFromClientInfo({ name: 'claude-code' }), 'claude')
  assert.equal(agentFromClientInfo({ name: 'codex-mcp-client' }), 'codex')
  assert.equal(agentFromClientInfo({ name: 'My Client!' }), 'my-client-')
  assert.equal(agentFromClientInfo(undefined), null)
  const session = {}
  await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'gemini-cli' } } }, async () => ({}), session)
  assert.equal(session.agent, 'gemini')
})

test('handleMessage validates requests and tool arguments', async () => {
  const call = async () => ({ ok: true })
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, call), null)
  assert.equal((await handleMessage({ foo: 1 }, call)).error.code, -32600)
  const missing = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_query', arguments: { connection: 'x' } } }, call)
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /sql is required/)
  assert.equal(TOOLS.length, 3)
})

test('finds the gateway through the discovery file and follows a new token after 401', async () => {
  const file = path.join(dir, 'gateway.json')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(file, JSON.stringify({ url: gateway.url, token: 'stale-token', startedAt: 1, mcpServerPath: 'x' }))
  const call = createGatewayClient({}, fetch, { discoveryFile: file })
  // The file has a stale token: the first call gets 401, the client re-reads the file and retries.
  writeFileSync(file, JSON.stringify({ url: gateway.url, token: gateway.token, startedAt: 2, mcpServerPath: 'x' }))
  const health = await call('GET', '/health')
  assert.equal(health.ok, true)

  writeFileSync(file, JSON.stringify({ url: gateway.url, token: 'wrong', startedAt: 3, mcpServerPath: 'x' }))
  const wrong = createGatewayClient({}, fetch, { discoveryFile: file })
  await assert.rejects(wrong('GET', '/health'), /unauthorized/)

  await assert.rejects(createGatewayClient({}, fetch, { discoveryFile: path.join(dir, 'nope.json') })('GET', '/health'), /gateway is not running/)
})

test('starts without a gateway and explains it on each call', async () => {
  const missing = path.join(dir, 'missing.json')
  const call = createGatewayClient({}, fetch, { discoveryFile: missing })
  await assert.rejects(call('GET', '/connections'), /gateway is not running/)

  const child = spawn(process.execPath, [path.join(here, 'orca-db-mcp.mjs')], {
    env: { PATH: process.env.PATH, ORCA_DB_DISCOVERY_FILE: missing },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const lines = createInterface({ input: child.stdout })
  const answer = new Promise((resolve) => lines.once('line', (line) => resolve(JSON.parse(line))))
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_connections', arguments: {} } })}\n`)
  const result = (await answer).result
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /gateway is not running/)
  child.stdin.end()
  assert.equal(await new Promise((resolve) => child.once('exit', resolve)), 0)
})
