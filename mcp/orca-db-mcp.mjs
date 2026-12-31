#!/usr/bin/env node
// A stdio MCP server that gives an agent three tools over the DB Connector gateway:
// list_connections, describe_schema and run_query. It needs ORCA_DB_GATEWAY_URL and
// ORCA_DB_GATEWAY_TOKEN, which the plugin sets on every agent Orca launches. Plain Node, no
// dependencies: JSON-RPC 2.0 messages, one per line, on stdin and stdout.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

export const SERVER_INFO = { name: 'orca-db-connector', version: '0.7.1' }
const PROTOCOL_VERSION = '2025-06-18'

export const TOOLS = [
  {
    name: 'list_connections',
    description:
      'Lists the database connections saved in Orca DB Connector that agents may use. Each has an id to pass to describe_schema and run_query, an environment label, whether it is marked dangerous, agentWrites: "always" (writes run at once) or "ask" (the person approves each write in Orca), and credentialSource ("password" or "aws-secrets-manager"; never the secret itself).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'describe_schema',
    description: 'Lists the tables and views of a connection with their columns, types, nullability and primary keys.',
    inputSchema: {
      type: 'object',
      properties: { connection: { type: 'string', description: 'Connection id from list_connections' } },
      required: ['connection'],
      additionalProperties: false
    }
  },
  {
    name: 'run_query',
    description:
      'Runs SQL on a connection and returns columns and rows as JSON. Read statements (SELECT, WITH, SHOW, EXPLAIN, DESCRIBE, PRAGMA) run in a read-only session. A write runs inside a transaction and, unless the connection allows agent writes at once, waits until the person approves it in Orca (this call blocks, possibly for minutes, and fails with not_permitted or timeout when refused). Rows are capped by max_rows and the plugin setting; the result says when it was truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: { type: 'string', description: 'Connection id from list_connections' },
        sql: { type: 'string', description: 'The SQL to run' },
        max_rows: { type: 'integer', minimum: 1, description: 'Return at most this many rows' }
      },
      required: ['connection', 'sql'],
      additionalProperties: false
    }
  }
]

/** Where the plugin's worker writes the gateway address and token for sessions without the env. */
export function defaultDiscoveryFile(env = process.env) {
  return env.ORCA_DB_DISCOVERY_FILE || path.join(env.ORCA_DB_STATE_DIR || path.join(homedir(), '.orca-db-connector'), 'gateway.json')
}

function readDiscovery(file) {
  try {
    const json = JSON.parse(readFileSync(file, 'utf8'))
    return typeof json?.url === 'string' && typeof json?.token === 'string' ? { url: json.url, token: json.token } : null
  } catch {
    return null
  }
}

/**
 * Resolves the gateway from ORCA_DB_GATEWAY_URL/TOKEN, else from the discovery file, at each call:
 * the server starts with the agent even while the plugin's worker is down, and a call then says
 * so. After a 401 or a refused connection (the worker restarted) it re-reads the file and retries once.
 */
export function createGatewayClient(
  env = process.env,
  fetchImpl = fetch,
  { discoveryFile = defaultDiscoveryFile(env), agentName = () => env.ORCA_DB_AGENT } = {}
) {
  const fromEnv =
    env.ORCA_DB_GATEWAY_URL && env.ORCA_DB_GATEWAY_TOKEN ? { url: env.ORCA_DB_GATEWAY_URL, token: env.ORCA_DB_GATEWAY_TOKEN } : null
  let gateway = fromEnv ?? readDiscovery(discoveryFile)
  const noGateway = () =>
    new Error(
      `the DB Connector gateway is not running: ${discoveryFile} is missing. Enable the DB Connector plugin in Orca (its worker writes that file while it runs), then try again.`
    )
  const send = async (method, route, body) => {
    const agent = agentName()
    return fetchImpl(`${gateway.url.replace(/\/$/, '')}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${gateway.token}`,
        'content-type': 'application/json',
        ...(agent ? { 'x-orca-agent': agent } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  }
  return async function call(method, route, body) {
    gateway ??= readDiscovery(discoveryFile)
    if (gateway === null) {
      throw noGateway()
    }
    let response
    try {
      response = await send(method, route, body)
    } catch (error) {
      // A worker restart moves the gateway to a new port.
      const fresh = readDiscovery(discoveryFile)
      if (fresh === null || fresh.url === gateway.url) {
        throw fresh === null ? noGateway() : error
      }
      gateway = fresh
      response = await send(method, route, body)
    }
    if (response.status === 401) {
      const fresh = readDiscovery(discoveryFile)
      if (fresh !== null && (fresh.url !== gateway.url || fresh.token !== gateway.token)) {
        gateway = fresh
        response = await send(method, route, body)
      }
    }
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`gateway answered ${response.status}: ${text.slice(0, 200)}`)
    }
    if (!response.ok) {
      const error = json?.error ?? {}
      throw new Error(`${error.code ?? response.status}: ${error.message ?? text}`)
    }
    return json
  }
}

export async function callTool(call, name, args = {}) {
  switch (name) {
    case 'list_connections':
      return call('GET', '/connections')
    case 'describe_schema':
      requireString(args, 'connection')
      return call('GET', `/connections/${encodeURIComponent(args.connection)}/schema`)
    case 'run_query': {
      requireString(args, 'connection')
      requireString(args, 'sql')
      const body = { sql: args.sql }
      if (Number.isInteger(args.max_rows) && args.max_rows > 0) {
        body.maxRows = args.max_rows
      }
      return call('POST', `/connections/${encodeURIComponent(args.connection)}/query`, body)
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

function requireString(args, key) {
  if (typeof args?.[key] !== 'string' || args[key] === '') {
    throw new Error(`${key} is required`)
  }
}

/** Orca's agent ids for the MCP clients that name themselves in `initialize`. */
const CLIENT_AGENT_IDS = { 'claude-code': 'claude', 'codex-mcp-client': 'codex', codex: 'codex', 'gemini-cli-mcp-client': 'gemini', 'gemini-cli': 'gemini' }

/** The agent name for the log: the client's own name from `initialize`, short and printable. */
export function agentFromClientInfo(clientInfo) {
  const name = typeof clientInfo?.name === 'string' ? clientInfo.name.trim().toLowerCase() : ''
  if (name === '') {
    return null
  }
  return CLIENT_AGENT_IDS[name] ?? name.replace(/[^a-z0-9._-]/g, '-').slice(0, 64)
}

/** Answers one JSON-RPC request; null for a notification (no answer). `session.agent` is set on initialize. */
export async function handleMessage(message, call, session = {}) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'invalid request' } }
  }
  const { id, method, params } = message
  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'invalid request' } }
  }
  if (id === undefined) {
    return null // notifications such as notifications/initialized
  }
  try {
    switch (method) {
      case 'initialize':
        session.agent = agentFromClientInfo(params?.clientInfo) ?? session.agent ?? null
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions:
              'Use list_connections first, then describe_schema to learn the tables, then run_query. Reads run at once. A write may wait for the person to approve it in Orca; tell them what you are about to change and why before you send it, and never retry a refused write.'
          }
        }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      case 'tools/call': {
        const name = params?.name
        try {
          const result = await callTool(call, name, params?.arguments ?? {})
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result } }
        } catch (error) {
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true } }
        }
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
    }
  } catch (error) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }
  }
}

export function serve(input = process.stdin, output = process.stdout, env = process.env) {
  const session = { agent: env.ORCA_DB_AGENT || null }
  const call = createGatewayClient(env, fetch, { agentName: () => session.agent })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let chain = Promise.resolve()
  lines.on('line', (line) => {
    if (line.trim() === '') {
      return
    }
    let message
    try {
      message = JSON.parse(line)
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`)
      return
    }
    chain = chain.then(async () => {
      const answer = await handleMessage(message, call, session)
      if (answer !== null) {
        output.write(`${JSON.stringify(answer)}\n`)
      }
    })
  })
  return new Promise((resolve) => lines.on('close', () => chain.then(resolve)))
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  // The plugin's worker asks this of each program that might run the server (src/agent/runtime.ts).
  if (process.argv.includes('--check')) {
    const usable = typeof fetch === 'function'
    process.stdout.write(usable ? 'orca-db-mcp ok\n' : 'this Node has no fetch\n')
    process.exit(usable ? 0 : 1)
  }
  if (process.argv.includes('--help')) {
    process.stdout.write(
      `orca-db-mcp: MCP server (stdio) for the Orca DB Connector plugin.\n` +
        `Finds the gateway through ORCA_DB_GATEWAY_URL and ORCA_DB_GATEWAY_TOKEN when set\n` +
        `or through ${defaultDiscoveryFile()} (written while the plugin's worker runs).\n` +
        `Tools: ${TOOLS.map((tool) => tool.name).join(', ')}\n`
    )
    process.exit(0)
  }
  await serve()
}
