import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { canRunServer, findRuntime, runtimeCandidates } from './runtime.ts'

const SERVER = path.resolve(import.meta.dirname, '..', '..', 'mcp', 'orca-db-mcp.mjs')

test("skips Orca's compiled binary and picks a program that really runs the server", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-db-runtime-'))
  try {
    const script = (file: string, body: string) => {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `#!/bin/sh\n${body}\n`)
      chmodSync(file, 0o755)
      return file
    }
    // Orca 1.4.328 on macOS: the worker's own program answers only Orca's commands.
    const aot = script(path.join(dir, 'orca-runtime'), 'echo "Unknown command: $1" >&2; exit 1')
    const app = script(path.join(dir, 'Orca.app/Contents/MacOS/Orca'), `[ "$ELECTRON_RUN_AS_NODE" = 1 ] && exec '${process.execPath}' "$@"`)
    const input = {
      execPath: aot,
      versions: { node: '24.0.0', bun: '1.5.0' },
      env: { PATH: path.join(dir, 'bin'), ORCA_APP_RESOURCES_PATH: path.join(dir, 'Orca.app/Contents/Resources') },
      home: dir,
      platform: 'darwin' as const
    }
    assert.equal(runtimeCandidates(input).includes(aot), false)
    assert.equal(runtimeCandidates(input)[0], app)
    assert.equal(await canRunServer(aot, SERVER), false)
    assert.equal(await findRuntime(SERVER, input), app)

    // An app that does not run scripts is passed over for a node on PATH.
    script(app, 'exit 1')
    mkdirSync(path.join(dir, 'bin'))
    symlinkSync(process.execPath, path.join(dir, 'bin', 'node'))
    assert.equal(await findRuntime(SERVER, input), path.join(dir, 'bin', 'node'))

    // Older Orca: the worker is forked with Electron as Node, so its own program is first.
    assert.equal(runtimeCandidates({ ...input, execPath: process.execPath, versions: { node: '24.0.0' } })[0], process.execPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
