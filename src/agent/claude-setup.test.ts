import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { claudeMcpAddCommand, findClaudeCli, readRegistration, registerClaudeMcpServer } from './claude-setup.ts'

// Stands in for the claude CLI: keeps ~/.claude.json as the real one does and logs its calls.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const file = path.join(process.env.HOME, '.claude.json')
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
const servers = (config.mcpServers ??= {})
const args = process.argv.slice(2)
fs.appendFileSync(path.join(process.env.HOME, 'calls'), args[1] + '\\n')
if (args[1] === 'remove') delete servers['orca-db']
if (args[1] === 'add-json') servers['orca-db'] = JSON.parse(args.at(-1))
if (args[1] === 'add') {
  if (process.env.FAIL_ADD) { console.error('disk full'); process.exit(1) }
  if (servers['orca-db']) { console.error('MCP server orca-db already exists in user config'); process.exit(1) }
  const [command, ...rest] = args.slice(args.indexOf('--') + 1)
  servers['orca-db'] = { type: 'stdio', command, args: rest, env: {} }
}
fs.writeFileSync(file, JSON.stringify(config))
`
const launcher = { command: '/home/me/.orca-db-connector/bin/orca-db-mcp', args: [] }

function sandbox() {
  const home = mkdtempSync(path.join(tmpdir(), 'orca-db-claude-'))
  const cli = path.join(home, 'claude')
  writeFileSync(cli, FAKE_CLAUDE)
  chmodSync(cli, 0o755)
  const env: NodeJS.ProcessEnv = { PATH: home, HOME: home }
  return {
    home,
    cli,
    env,
    register: (entry: unknown) => writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { 'orca-db': entry, other: { command: 'x' } } })),
    calls: () => (existsSync(path.join(home, 'calls')) ? readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n') : []),
    done: () => rmSync(home, { recursive: true, force: true })
  }
}

test('prints the command to run by hand', () => {
  assert.equal(claudeMcpAddCommand(launcher), 'claude mcp add --scope user --transport stdio orca-db -- /home/me/.orca-db-connector/bin/orca-db-mcp')
  assert.equal(
    claudeMcpAddCommand({ command: 'C:/Orca/Orca.exe', args: ['C:/My Plugins/orca-db-mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } }),
    'claude mcp add --scope user --transport stdio orca-db --env ELECTRON_RUN_AS_NODE=1 -- C:/Orca/Orca.exe "C:/My Plugins/orca-db-mcp.mjs"'
  )
})

test('registers once, then leaves a current registration alone', async () => {
  const box = sandbox()
  try {
    assert.equal(findClaudeCli(box.env, box.home), box.cli)
    const first = await registerClaudeMcpServer({ server: launcher, env: box.env, home: box.home })
    assert.equal(first.ok, true, first.message)
    assert.equal(readRegistration(box.env, box.home)?.command, launcher.command)
    const again = await registerClaudeMcpServer({ server: launcher, env: box.env, home: box.home })
    assert.match(again.message, /already registered/)
    assert.deepEqual(box.calls(), ['add'])
  } finally {
    box.done()
  }
})

test('replaces a registration that names an older version of the plugin', async () => {
  const box = sandbox()
  try {
    box.register({ type: 'stdio', command: '/Applications/Orca.app/orca-runtime', args: ['/plugins/db/0.6.2/mcp/orca-db-mcp.mjs'], env: {} })
    const result = await registerClaudeMcpServer({ server: launcher, env: box.env, home: box.home })
    assert.equal(result.ok, true, result.message)
    assert.match(result.message, /older version/)
    assert.deepEqual(box.calls(), ['remove', 'add'])
    const config = JSON.parse(readFileSync(path.join(box.home, '.claude.json'), 'utf8'))
    assert.equal(config.mcpServers['orca-db'].command, launcher.command)
    assert.deepEqual([config.theme, config.mcpServers.other], ['dark', { command: 'x' }], 'other settings stay')
  } finally {
    box.done()
  }
})

test('puts the old registration back when the new one cannot be added', async () => {
  const box = sandbox()
  try {
    const old = { type: 'stdio', command: '/old/orca', args: ['/old/orca-db-mcp.mjs'], env: {} }
    box.register(old)
    const result = await registerClaudeMcpServer({ server: launcher, env: { ...box.env, FAIL_ADD: '1' }, home: box.home })
    assert.deepEqual([result.ok, result.message], [false, 'disk full'])
    assert.deepEqual(readRegistration(box.env, box.home), old)
  } finally {
    box.done()
  }
})

test("never touches someone else's server of the same name, and explains a missing CLI", async () => {
  const box = sandbox()
  try {
    box.register({ command: 'npx', args: ['-y', '@acme/orca-db'] })
    const result = await registerClaudeMcpServer({ server: launcher, env: box.env, home: box.home })
    assert.equal(result.ok, false)
    assert.match(result.message, /another server named orca-db/)
    assert.deepEqual(box.calls(), [])
  } finally {
    box.done()
  }
})
