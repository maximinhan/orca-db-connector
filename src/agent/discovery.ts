// Files the worker keeps under ~/.orca-db-connector while it runs:
// - gateway.json: the gateway's URL and token, where the MCP server finds the gateway;
// - bin/orca-db-mcp: the launcher the manifest's `contributes.mcpServers` entry runs. A manifest
//   cannot name the plugin's own install folder, so it runs a fixed path under $HOME, and the
//   worker points that path at this install's MCP server and a program that runs it (runtime.ts).
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export type GatewayDiscovery = {
  url: string
  token: string
  /** ms since the epoch when this worker started the gateway. */
  startedAt: number
  mcpServerPath: string
}

/** `ORCA_DB_STATE_DIR` exists for tests; the manifest's launcher path assumes the default. */
export function stateDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.ORCA_DB_STATE_DIR || path.join(home, '.orca-db-connector')
}

export function defaultDiscoveryPath(dir = stateDir()): string {
  return path.join(dir, 'gateway.json')
}

export function launcherPath(dir = stateDir()): string {
  return path.join(dir, 'bin', 'orca-db-mcp')
}

/** Writes the file readable by this user only. */
export function writeDiscoveryFile(file: string, discovery: GatewayDiscovery): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, `${JSON.stringify(discovery, null, 2)}\n`, { mode: 0o600 })
}

export function removeDiscoveryFile(file: string): void {
  rmSync(file, { force: true })
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The POSIX shell launcher. `runtime` runs the MCP server (null: none known yet); when it is gone,
 * such as after Orca moved, a `node` on the agent's PATH does.
 */
export function launcherScript(runtime: string | null, mcpServerPath: string): string {
  const server = shellQuote(mcpServerPath)
  return [
    '#!/bin/sh',
    '# Written by the Orca DB Connector worker at every start; edits are overwritten.',
    'unset BUN_OPTIONS',
    // Orca's app binary runs as plain Node with this set; a real node ignores it.
    ...(runtime === null ? [] : [`if [ -x ${shellQuote(runtime)} ]; then`, `  ELECTRON_RUN_AS_NODE=1 exec ${shellQuote(runtime)} ${server} "$@"`, 'fi']),
    'if command -v node >/dev/null 2>&1; then',
    `  exec node ${server} "$@"`,
    'fi',
    "echo 'orca-db: found no program to run the MCP server. Install Node.js 18 or newer, or restart Orca.' >&2",
    'exit 127',
    ''
  ].join('\n')
}

/** Writes the launcher (owner-only, executable). Windows has no `sh`, so nothing is written there. */
export function writeLauncher(file: string, runtime: string | null, mcpServerPath: string, platform = process.platform): boolean {
  if (platform === 'win32') {
    return false
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  // Renamed into place: an agent may be starting the old one right now.
  const staging = `${file}.${process.pid}.tmp`
  writeFileSync(staging, launcherScript(runtime, mcpServerPath), { mode: 0o700 })
  chmodSync(staging, 0o700)
  renameSync(staging, file)
  return true
}
