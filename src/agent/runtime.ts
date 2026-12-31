// Finds a program that can run mcp/orca-db-mcp.mjs. `process.execPath` is not enough: newer Orca
// runs plugin workers in its own ahead-of-time compiled Bun binary, which only answers Orca's
// commands ("Unknown command: ...") and cannot run a script. So the candidates are tried for real.
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export type RuntimeInput = {
  execPath?: string
  /** `process.versions`; a `bun` entry means `execPath` is Orca's compiled binary, not Node. */
  versions?: Record<string, string | undefined>
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** Programs that may run a script, best first; only ones that exist. */
export function runtimeCandidates(input: RuntimeInput = {}): string[] {
  const { execPath = process.execPath, versions = process.versions, env = process.env, home = homedir(), platform = process.platform } = input
  const found: string[] = []
  if (versions.bun === undefined) {
    found.push(execPath)
  }
  // The desktop app runs as plain Node with ELECTRON_RUN_AS_NODE=1; Orca's own `orca` CLI does the same.
  const resources = env.ORCA_APP_RESOURCES_PATH
  if (resources) {
    if (platform === 'darwin') {
      found.push(path.join(resources, '..', 'MacOS', 'Orca'))
    } else {
      const names = platform === 'win32' ? ['Orca.exe'] : ['orca-ide', 'orca', 'Orca']
      found.push(...names.map((name) => path.join(resources, '..', name)))
    }
  }
  const node = platform === 'win32' ? 'node.exe' : 'node'
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter((dir) => path.isAbsolute(dir))
  if (platform !== 'win32') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin')
    dirs.push(path.join(home, '.volta', 'bin'), path.join(home, '.local', 'share', 'mise', 'shims'), path.join(home, '.asdf', 'shims'))
  }
  found.push(...dirs.map((dir) => path.join(dir, node)))
  return [...new Set(found)].filter(isExecutable)
}

/** Whether `program` really runs the MCP server script: `--check` answers on stdout and exits 0. */
export function canRunServer(program: string, mcpServerPath: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 10_000): Promise<boolean> {
  const clean: NodeJS.ProcessEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' }
  delete clean.BUN_OPTIONS
  delete clean.NODE_OPTIONS
  return new Promise((resolve) => {
    execFile(program, [mcpServerPath, '--check'], { env: clean, timeout: timeoutMs, windowsHide: true }, (error, stdout) =>
      resolve(error === null && stdout.trim() === 'orca-db-mcp ok')
    )
  })
}

/** The first candidate that runs the server, or null when none does. */
export async function findRuntime(mcpServerPath: string, input: RuntimeInput = {}): Promise<string | null> {
  for (const candidate of runtimeCandidates(input)) {
    if (await canRunServer(candidate, mcpServerPath, input.env)) {
      return candidate
    }
  }
  return null
}
