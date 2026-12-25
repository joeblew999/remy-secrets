#!/usr/bin/env bun
/**
 * Contract test proving every root package.json script is documented in README.md,
 * every command in README.md's Repo Commands table exists in package.json, and
 * key CLI/verification commands work cleanly.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  name: string
  scripts: Record<string, string>
}
const readme = readFileSync(join(root, 'README.md'), 'utf8')

let failed = 0
function assert(name: string, ok: boolean, detail = '') {
  if (ok) {
    console.log(`  PASS  ${name}${detail ? ` (${detail})` : ''}`)
  } else {
    failed++
    console.error(`  FAIL  ${name}${detail ? ` (${detail})` : ''}`)
  }
}

console.log('Checking package.json <-> README.md command contract\n')

assert('package.json name is remy-secrets', pkg.name === 'remy-secrets', pkg.name)

// Extract `pnpm <cmd>` cells from the Contributor commands table in README.md
const tableScripts = new Set<string>()
for (const line of readme.split('\n')) {
  const m = line.match(/^\|\s*`pnpm\s+([a-z0-9:_-]+)(?:\s+[^`]*)?`\s*\|/i)
  if (m) tableScripts.add(m[1]!)
}

// 1. Every script in README table must exist in package.json
for (const name of tableScripts) {
  assert(`README command 'pnpm ${name}' exists in package.json`, Object.prototype.hasOwnProperty.call(pkg.scripts, name))
}

// 2. Every script in package.json (except internal aliases build:app) must be documented in README
const internalAliases = new Set(['build:app', 'build:cli'])
for (const name of Object.keys(pkg.scripts)) {
  if (internalAliases.has(name)) continue
  assert(`package.json script '${name}' is documented in README.md`, tableScripts.has(name))
}

// 3. Smoke-check CLI scripts parse args and respond cleanly without crashing
for (const script of ['scripts/verify-security.ts', 'scripts/migrate-from-fnox.ts']) {
  const proc = Bun.spawnSync(['bun', script], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  const out = proc.stderr.toString('utf8') + proc.stdout.toString('utf8')
  assert(`${script} prints Usage when invoked without required flags`, proc.exitCode === 1 && out.includes('Usage:'))
}

console.log(`\nCommand contract check: ${failed === 0 ? 'ALL PASS' : `${failed} FAILED`}`)
process.exit(failed === 0 ? 0 : 1)
