// Registers the orca-db MCP server in Claude Code's user settings, so every Claude Code session
// on this machine has the tools, however it was started. The server finds the gateway through
// the discovery file, so the registration carries no token. On macOS and Linux it names the
// launcher, whose path never changes; an older registration that names one plugin version's
// folder is replaced.
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { ClaudeSetupResult } from '../protocol.ts'

export const MCP_SERVER_NAME = 'orca-db'

/** What Claude Code runs: the launcher, or on Windows a runtime with the server script. */
export type McpServerCommand = { command: string; args: string[]; env?: Record<string, string> }

export type ClaudeSetupInput = {
  server: McpServerCommand
  env?: NodeJS.ProcessEnv
  home?: string
  timeoutMs?: number
}

/** The `claude mcp add` arguments, shared by the command we run and the one we print. */
export function claudeMcpAddArgs({ command, args, env = {} }: McpServerCommand): string[] {
  // `--env` is variadic and would swallow the server name, so the name comes first and `--` ends the option.
  const pairs = Object.entries(env).map(([key, value]) => `${key}=${value}`)
  return ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', MCP_SERVER_NAME, ...(pairs.length > 0 ? ['--env', ...pairs] : []), '--', command, ...args]
}

function quote(value: string): string {
  return /^[A-Za-z0-9_./:=@-]+$/.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`
}

export function claudeMcpAddCommand(server: McpServerCommand): string {
  return ['claude', ...claudeMcpAddArgs(server)].map(quote).join(' ')
}

/** Finds the `claude` CLI: on PATH, then where its installers usually put it. */
export function findClaudeCli(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const names = process.platform === 'win32' ? ['claude.cmd', 'claude.exe', 'claude'] : ['claude']
  const dirs = [
    ...(env.PATH ?? '').split(path.delimiter).filter(Boolean),
    path.join(home, '.claude', 'local'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin'
  ]
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      try {
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // keep looking
      }
    }
  }
  return null
}

type Registered = { command?: unknown; args?: unknown; env?: unknown }

/** The user-scope entry in Claude Code's settings file, or null when there is none to read. */
export function readRegistration(env: NodeJS.ProcessEnv = process.env, home = homedir()): Registered | null {
  try {
    const file = path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json')
    const entry = (JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }).mcpServers?.[MCP_SERVER_NAME]
    return typeof entry === 'object' && entry !== null ? entry : null
  } catch {
    return null
  }
}

function registeredArgs(entry: Registered): string[] {
  return Array.isArray(entry.args) ? entry.args.map(String) : []
}

function isSame(entry: Registered, server: McpServerCommand): boolean {
  return entry.command === server.command && JSON.stringify(registeredArgs(entry)) === JSON.stringify(server.args)
}

/** Whether this plugin made the entry (any version): it runs our script or our launcher. */
function isOurs(entry: Registered): boolean {
  return [String(entry.command ?? ''), ...registeredArgs(entry)].some((part) => /(?:^|[\\/])orca-db-mcp(?:\.mjs)?$/.test(part))
}

export async function registerClaudeMcpServer(input: ClaudeSetupInput): Promise<ClaudeSetupResult> {
  const { server, env = process.env, home = homedir() } = input
  const command = claudeMcpAddCommand(server)
  const cli = findClaudeCli(env, home)
  if (cli === null) {
    return { ok: false, message: 'The claude CLI was not found on this machine. Run the command below in a terminal.', command }
  }
  const run = (args: string[]): Promise<{ ok: boolean; output: string }> =>
    new Promise((resolve) => {
      execFile(cli, args, { timeout: input.timeoutMs ?? 30_000, windowsHide: true, env }, (error, stdout, stderr) =>
        resolve({ ok: error === null, output: `${stdout}\n${stderr}`.trim() || (error?.message ?? '') })
      )
    })

  const existing = readRegistration(env, home)
  if (existing !== null && isSame(existing, server)) {
    return { ok: true, message: `${MCP_SERVER_NAME} is already registered in Claude Code (user scope).`, command }
  }
  if (existing !== null && !isOurs(existing)) {
    return {
      ok: false,
      message: `Claude Code already has another server named ${MCP_SERVER_NAME} (${String(existing.command)}). Remove it with \`claude mcp remove --scope user ${MCP_SERVER_NAME}\`, then register again.`,
      command
    }
  }
  if (existing !== null) {
    const removed = await run(['mcp', 'remove', '--scope', 'user', MCP_SERVER_NAME])
    if (!removed.ok) {
      return { ok: false, message: `Could not replace the old registration: ${removed.output}`, command }
    }
  }
  const added = await run(claudeMcpAddArgs(server))
  if (!added.ok) {
    if (existing !== null) {
      await run(['mcp', 'add-json', '--scope', 'user', MCP_SERVER_NAME, JSON.stringify(existing)])
    }
    return { ok: false, message: added.output, command }
  }
  return {
    ok: true,
    message:
      existing === null
        ? `${MCP_SERVER_NAME} registered in Claude Code (user scope).`
        : `${MCP_SERVER_NAME} pointed at an older version of this plugin; its registration in Claude Code now follows updates.`,
    command
  }
}
