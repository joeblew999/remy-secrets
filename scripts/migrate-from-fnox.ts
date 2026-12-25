#!/usr/bin/env bun
/**
 * Migrate one or more repos' secrets from their current fnox provider (e.g. Bitwarden/NodeWarden)
 * into a Remy Secrets instance, verify 1-to-1 SHA-256 parity, and optionally rewrite each repo's
 * fnox.toml to use the remy-secrets fnox Lua plugin.
 *
 * Never prints secret values. Never deletes or modifies anything in the source vault.
 *
 * Usage:
 *   bun scripts/migrate-from-fnox.ts \
 *     --url https://secrets.example.com \
 *     --org <org_id> \
 *     --user <user_id> \
 *     --d1 <d1_database_name> \
 *     --repos /path/to/repo1,/path/to/repo2 \
 *     [--rewrite]
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const TOKEN_SERVICE = 'sigillo-token'

interface CliArgs {
  url: string
  orgId: string
  userId: string
  d1Name: string
  wranglerDir: string
  repos: string[]
  rewrite: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag)
    return idx >= 0 ? argv[idx + 1] : undefined
  }
  const url = (get('--url') ?? process.env.REMY_SECRETS_URL ?? '').replace(/\/+$/, '')
  const orgId = get('--org') ?? ''
  const userId = get('--user') ?? ''
  const d1Name = get('--d1') ?? 'sigillo-db'
  const wranglerDir = resolve(get('--wrangler-dir') ?? join(import.meta.dir, '..', 'app'))
  const reposRaw = get('--repos') ?? ''
  const rewrite = argv.includes('--rewrite')

  if (!url || !orgId || !userId || !reposRaw) {
    console.error(
      'Usage: bun scripts/migrate-from-fnox.ts --url <url> --org <orgId> --user <userId> --repos <dir1,dir2,...> [--d1 sigillo-db] [--rewrite]',
    )
    process.exit(1)
  }

  return {
    url,
    orgId,
    userId,
    d1Name,
    wranglerDir,
    repos: reposRaw.split(',').map((r) => resolve(r.trim())).filter(Boolean),
    rewrite,
  }
}

function sha256(val: string): string {
  return createHash('sha256').update(val).digest('hex')
}

function ulidLike(): string {
  // 26-char Crockford Base32 monotonic-ish ID compatible with ULID columns
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  let time = Date.now()
  let out = ''
  for (let i = 0; i < 10; i++) {
    out = alphabet[time % 32] + out
    time = Math.floor(time / 32)
  }
  const rand = randomBytes(16)
  for (let i = 0; i < 16; i++) {
    out += alphabet[rand[i]! % 32]
  }
  return out
}

function readKeychainToken(account: string): string | null {
  const proc = Bun.spawnSync(
    ['security', 'find-generic-password', '-s', TOKEN_SERVICE, '-a', account, '-w'],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  if (proc.exitCode !== 0) return null
  const token = proc.stdout.toString('utf8').trim()
  return token || null
}

function resolveFnoxBinary(): string | null {
  const which = Bun.spawnSync(['which', 'fnox'], { stdout: 'pipe', stderr: 'pipe' })
  if (which.exitCode !== 0) return null
  const bin = which.stdout.toString('utf8').trim()
  if (!bin) return null
  // Resolve symlinks (e.g. mise shims) so macOS Keychain ACL matches the real binary
  const real = Bun.spawnSync(['realpath', bin], { stdout: 'pipe', stderr: 'pipe' })
  return real.exitCode === 0 ? real.stdout.toString('utf8').trim() : bin
}

function writeKeychainToken(account: string, token: string): void {
  const fnoxBin = resolveFnoxBinary()
  const trustArgs = fnoxBin ? `-T ${fnoxBin} -T /usr/bin/security` : '-T /usr/bin/security'
  // Pass via stdin (`security -i`) so the token never appears in process args, and pre-trust fnox
  // so macOS Keychain does not pop up an access prompt for every newly migrated project.
  const cmd = `add-generic-password -U -s ${TOKEN_SERVICE} -a ${account} -w ${token} ${trustArgs}\n`
  const proc = Bun.spawnSync(['security', '-i'], {
    stdin: new TextEncoder().encode(cmd),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0) {
    throw new Error(`Failed to store keychain token for ${account}: ${proc.stderr.toString('utf8')}`)
  }
}

function sqlQuote(v: string): string {
  return `'${v.replaceAll("'", "''")}'`
}

function d1Query(args: CliArgs, sql: string): Array<Record<string, unknown>> {
  const proc = Bun.spawnSync(
    ['pnpm', 'exec', 'wrangler', 'd1', 'execute', args.d1Name, '--remote', '--json', '--command', sql],
    { cwd: args.wranglerDir, stdout: 'pipe', stderr: 'pipe', env: process.env },
  )
  if (proc.exitCode !== 0) {
    throw new Error(`D1 query failed: ${proc.stderr.toString('utf8') || proc.stdout.toString('utf8')}`)
  }
  const parsed = JSON.parse(proc.stdout.toString('utf8')) as Array<{ results?: Array<Record<string, unknown>> }>
  return parsed[0]?.results ?? []
}

function ensureProjectAndToken(args: CliArgs, projectName: string, envNames: string[]): string {
  const existing = d1Query(
    args,
    `SELECT id FROM project WHERE org_id = ${sqlQuote(args.orgId)} AND name = ${sqlQuote(projectName)} LIMIT 1;`,
  )
  let projectId = existing[0]?.id as string | undefined
  if (!projectId) {
    projectId = ulidLike()
    const now = Date.now()
    d1Query(
      args,
      `INSERT INTO project (id, org_id, name, created_at, updated_at) VALUES (${sqlQuote(projectId)}, ${sqlQuote(args.orgId)}, ${sqlQuote(projectName)}, ${now}, ${now});`,
    )
    console.log(`  + created project '${projectName}' (${projectId})`)
  }

  for (const envName of envNames) {
    const existingEnv = d1Query(
      args,
      `SELECT id FROM environment WHERE project_id = ${sqlQuote(projectId)} AND slug = ${sqlQuote(envName)} LIMIT 1;`,
    )
    if (!existingEnv[0]?.id) {
      const envId = ulidLike()
      const now = Date.now()
      d1Query(
        args,
        `INSERT INTO environment (id, project_id, name, slug, created_at, updated_at) VALUES (${sqlQuote(envId)}, ${sqlQuote(projectId)}, ${sqlQuote(envName)}, ${sqlQuote(envName)}, ${now}, ${now});`,
      )
      console.log(`  + created environment '${projectName}/${envName}'`)
    }
  }

  let token = readKeychainToken(projectName)
  if (!token) {
    const raw = randomBytes(32).toString('hex')
    token = `sig_${raw}`
    const hashedKey = sha256(token)
    const prefix = raw.slice(0, 12)
    const tokenId = ulidLike()
    const now = Date.now()
    d1Query(
      args,
      `INSERT INTO api_token (id, name, project_id, prefix, hashed_key, created_by, created_at) VALUES (${sqlQuote(tokenId)}, ${sqlQuote(`fnox (${projectName})`)}, ${sqlQuote(projectId)}, ${sqlQuote(prefix)}, ${sqlQuote(hashedKey)}, ${sqlQuote(args.userId)}, ${now});`,
    )
    writeKeychainToken(projectName, token)
    console.log(`  + minted API token for '${projectName}' and saved to macOS Keychain (${TOKEN_SERVICE}/${projectName})`)
  }
  return token
}

interface SecretEntry {
  envVar: string
  provider: string
  valueKey: string
}

function parseFnoxSecrets(tomlText: string): {
  shared: SecretEntry[]
  project: SecretEntry[]
  hasProjectProvider: boolean
} {
  const shared: SecretEntry[] = []
  const project: SecretEntry[] = []
  let inSecrets = false
  let hasProjectProvider = /\[providers\.project\]/.test(tomlText)

  for (const rawLine of tomlText.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      inSecrets = line === '[secrets]'
      continue
    }
    if (!inSecrets) continue
    const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*\{(.+)\}/)
    if (!m) continue
    const envVar = m[1]!
    const body = m[2]!
    const provMatch = body.match(/provider\s*=\s*"([^"]+)"/)
    const valMatch = body.match(/value\s*=\s*"([^"]+)"/)
    if (!provMatch || !valMatch) continue
    const entry: SecretEntry = { envVar, provider: provMatch[1]!, valueKey: valMatch[1]! }
    if (entry.provider === 'shared') shared.push(entry)
    else if (entry.provider === 'project') project.push(entry)
  }

  return { shared, project, hasProjectProvider }
}

function readCurrentFnoxValues(repoDir: string, keys: string[]): Record<string, string> {
  if (keys.length === 0) return {}
  // Read values in-process via fnox exec -> JSON over stdout (never logged).
  const script = `const keys = JSON.parse(process.argv[1]); const out = {}; for (const k of keys) { if (process.env[k] !== undefined && process.env[k] !== '') out[k] = process.env[k]; } process.stdout.write(JSON.stringify(out));`
  const proc = Bun.spawnSync(['fnox', 'exec', '--', 'bun', '-e', script, JSON.stringify(keys)], {
    cwd: repoDir,
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  })
  if (proc.exitCode !== 0) {
    throw new Error(`fnox exec failed in ${repoDir}: ${proc.stderr.toString('utf8')}`)
  }
  return JSON.parse(proc.stdout.toString('utf8')) as Record<string, string>
}

async function downloadSecrets(url: string, project: string, envName: string, token: string): Promise<Record<string, string>> {
  const resp = await fetch(
    `${url}/api/v0/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/secrets/download?format=json`,
    { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } },
  )
  if (!resp.ok) {
    throw new Error(`Download failed for ${project}/${envName}: HTTP ${resp.status} ${await resp.text()}`)
  }
  return (await resp.json()) as Record<string, string>
}

async function putSecret(url: string, project: string, envName: string, token: string, name: string, value: string): Promise<void> {
  const resp = await fetch(
    `${url}/api/v0/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(envName)}/secrets`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ name, value }),
    },
  )
  if (!resp.ok) {
    throw new Error(`Set secret ${project}/${envName}/${name} failed: HTTP ${resp.status} ${await resp.text()}`)
  }
}

async function syncGroup(
  url: string,
  project: string,
  envName: string,
  token: string,
  entries: SecretEntry[],
  currentValues: Record<string, string>,
): Promise<void> {
  if (entries.length === 0) return
  const remoteBefore = await downloadSecrets(url, project, envName, token)
  let written = 0
  let skippedMissing = 0
  let unchanged = 0

  for (const entry of entries) {
    const val = currentValues[entry.envVar]
    if (val === undefined) {
      skippedMissing++
      console.log(`  - ${project}/${envName}/${entry.valueKey}: not set in source vault (skipped)`)
      continue
    }
    if (remoteBefore[entry.valueKey] !== undefined && sha256(remoteBefore[entry.valueKey]!) === sha256(val)) {
      unchanged++
      continue
    }
    await putSecret(url, project, envName, token, entry.valueKey, val)
    written++
    console.log(`  + synced ${project}/${envName}/${entry.valueKey} (sha256:${sha256(val).slice(0, 12)})`)
  }

  // Verify 1-to-1 SHA-256 parity
  const remoteAfter = await downloadSecrets(url, project, envName, token)
  for (const entry of entries) {
    const val = currentValues[entry.envVar]
    if (val === undefined) continue
    const actual = remoteAfter[entry.valueKey]
    if (actual === undefined || sha256(actual) !== sha256(val)) {
      throw new Error(`Parity check FAILED for ${project}/${envName}/${entry.valueKey}`)
    }
  }
  console.log(`  ✓ verified ${project}/${envName}: ${written} written, ${unchanged} already matched, ${skippedMissing} unset`)
}

function rewriteFnoxToml(tomlText: string, url: string, projectName: string, hasShared: boolean, hasProject: boolean): string {
  // Strip old NodeWarden header comments and [providers.shared] / [providers.project] blocks
  const lines = tomlText.split('\n')
  const kept: string[] = []
  let skippingBlock = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) {
      if (
        trimmed === '[plugins]' ||
        trimmed === '[providers.sigillo_keychain]' ||
        trimmed === '[providers.shared]' ||
        trimmed === '[providers.project]'
      ) {
        skippingBlock = true
        continue
      }
      skippingBlock = false
    }
    if (skippingBlock) continue
    // Drop old NodeWarden header banner lines
    if (
      trimmed.startsWith('# ── NodeWarden') ||
      trimmed.includes('live in NodeWarden') ||
      trimmed.includes('folder "Shared"') ||
      trimmed.includes('folder "Projects/') ||
      trimmed.includes('folder "Remy Sport/') ||
      trimmed.includes('mise run vault:set') ||
      trimmed.startsWith('# ──────────')
    ) {
      continue
    }
    // Drop any previous REMY_SECRETS_*_TOKEN lines so rewrite is idempotent
    if (/^REMY_SECRETS_(SHARED|PROJECT)_TOKEN\s*=/.test(trimmed)) continue
    kept.push(line)
  }

  // Trim leading blank lines
  while (kept.length > 0 && kept[0]!.trim() === '') kept.shift()

  const header: string[] = [
    `# Secrets live in Remy Secrets (${url}); only their names are here.`,
    `#   provider "shared"  = project "shared" / env "production"`,
  ]
  if (hasProject) {
    header.push(`#   provider "project" = project "${projectName}" / env "production"`)
  }
  header.push(
    `# Run commands with secrets injected: fnox exec -- <command>`,
    '',
    '[plugins]',
    'remy-secrets = "joeblew999/remy-secrets"',
    '',
    '[providers.sigillo_keychain]',
    'type = "keychain"',
    `service = "${TOKEN_SERVICE}"`,
    '',
  )

  if (hasShared) {
    header.push(
      '[providers.shared]',
      'type = "lua"',
      'plugin = "remy-secrets"',
      `options = { url = "${url}", project = "shared", env = "production", token = { secret = "REMY_SECRETS_SHARED_TOKEN" } }`,
      '',
    )
  }
  if (hasProject) {
    header.push(
      '[providers.project]',
      'type = "lua"',
      'plugin = "remy-secrets"',
      `options = { url = "${url}", project = "${projectName}", env = "production", token = { secret = "REMY_SECRETS_PROJECT_TOKEN" } }`,
      '',
    )
  }

  // Inject hidden token bindings right under [secrets]
  const outLines: string[] = [...header]
  let injectedTokens = false
  for (const line of kept) {
    outLines.push(line)
    if (!injectedTokens && line.trim() === '[secrets]') {
      if (hasShared) {
        outLines.push(`REMY_SECRETS_SHARED_TOKEN = { provider = "sigillo_keychain", value = "shared", env = false }`)
      }
      if (hasProject) {
        outLines.push(`REMY_SECRETS_PROJECT_TOKEN = { provider = "sigillo_keychain", value = "${projectName}", env = false }`)
      }
      injectedTokens = true
    }
  }

  return `${outLines.join('\n').trimEnd()}\n`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const sharedToken = ensureProjectAndToken(args, 'shared', ['production'])

  for (const repoDir of args.repos) {
    const fnoxPath = join(repoDir, 'fnox.toml')
    if (!existsSync(fnoxPath)) {
      console.log(`skip ${repoDir} (no fnox.toml)`)
      continue
    }
    const projectName = basename(repoDir)
    console.log(`\n=== ${projectName} ===`)
    const originalToml = readFileSync(fnoxPath, 'utf8')
    const parsed = parseFnoxSecrets(originalToml)
    const allKeys = [...parsed.shared, ...parsed.project].map((e) => e.envVar)

    const beforeValues = readCurrentFnoxValues(repoDir, allKeys)
    await syncGroup(args.url, 'shared', 'production', sharedToken, parsed.shared, beforeValues)

    if (parsed.project.length > 0 || parsed.hasProjectProvider) {
      const projectToken = ensureProjectAndToken(args, projectName, ['production'])
      await syncGroup(args.url, projectName, 'production', projectToken, parsed.project, beforeValues)
    }

    if (args.rewrite) {
      const nextToml = rewriteFnoxToml(
        originalToml,
        args.url,
        projectName,
        parsed.shared.length > 0,
        parsed.project.length > 0 || parsed.hasProjectProvider,
      )
      writeFileSync(fnoxPath, nextToml)
      // Verify live fnox provider test & SHA-256 parity after rewrite
      if (parsed.shared.length > 0) {
        const t = Bun.spawnSync(['fnox', 'provider', 'test', 'shared'], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' })
        if (t.exitCode !== 0) throw new Error(`fnox provider test shared failed in ${projectName}: ${t.stderr.toString('utf8')}`)
      }
      if (parsed.project.length > 0 || parsed.hasProjectProvider) {
        const t = Bun.spawnSync(['fnox', 'provider', 'test', 'project'], { cwd: repoDir, stdout: 'pipe', stderr: 'pipe' })
        if (t.exitCode !== 0) throw new Error(`fnox provider test project failed in ${projectName}: ${t.stderr.toString('utf8')}`)
      }
      const afterValues = readCurrentFnoxValues(repoDir, allKeys)
      for (const k of Object.keys(beforeValues)) {
        if (!afterValues[k] || sha256(afterValues[k]!) !== sha256(beforeValues[k]!)) {
          throw new Error(`Post-rewrite fnox exec parity FAILED for ${projectName}/${k}`)
        }
      }
      console.log(`  ✓ rewrote fnox.toml & verified live fnox exec parity (${Object.keys(beforeValues).length} secrets)`)
    }
  }
}

await main()
