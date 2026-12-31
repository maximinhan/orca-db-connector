import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { defaultDiscoveryPath, launcherPath, launcherScript, stateDir, writeLauncher } from './discovery.ts'

test('paths default under the home directory', () => {
  assert.equal(stateDir({}, '/home/me'), '/home/me/.orca-db-connector')
  assert.equal(stateDir({ ORCA_DB_STATE_DIR: '/x' }, '/home/me'), '/x')
  assert.equal(defaultDiscoveryPath('/s'), '/s/gateway.json')
  assert.equal(launcherPath('/s'), '/s/bin/orca-db-mcp')
})

test('the launcher quotes paths and runs the server with the given Node', () => {
  assert.match(launcherScript("/Apps/O'rca/orca", '/p/mcp.mjs'), /exec '\/Apps\/O'\\''rca\/orca' '\/p\/mcp\.mjs' "\$@"/)

  const dir = mkdtempSync(path.join(tmpdir(), 'orca-db-launcher-'))
  try {
    const server = path.join(dir, 'my server.mjs')
    writeFileSync(server, "console.log(JSON.stringify({ args: process.argv.slice(2), electron: process.env.ELECTRON_RUN_AS_NODE }))\n")
    const file = launcherPath(dir)
    assert.equal(writeLauncher(file, process.execPath, server), true)
    assert.equal(statSync(file).mode & 0o777, 0o700)
    // The manifest runs it through `sh -c 'exec "$HOME/…"'`; run it the same way.
    const out = execFileSync('sh', ['-c', `exec "${file}" --flag`], { encoding: 'utf8' })
    assert.deepEqual(JSON.parse(out), { args: ['--flag'], electron: '1' })
    assert.equal(writeLauncher(path.join(dir, 'win'), process.execPath, server, 'win32'), false)
    assert.match(readFileSync(file, 'utf8'), /^#!\/bin\/sh/)

    // The program is gone (Orca moved): a node on PATH takes over; without one it says what to do.
    writeLauncher(file, path.join(dir, 'gone'), server)
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }
    assert.deepEqual(JSON.parse(execFileSync(file, ['x'], { encoding: 'utf8', env })).args, ['x'])
    assert.throws(() => execFileSync('/bin/sh', [file], { env: { PATH: dir }, stdio: 'pipe' }), /Install Node\.js/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
