#!/usr/bin/env bun
/**
 * Live security verifier for any Remy Secrets deployment.
 * Proves unauthenticated denial, forged-token rejection, HTTP security headers,
 * and (optionally) cross-project token isolation.
 *
 * Usage:
 *   bun scripts/verify-security.ts --url https://secrets.example.com
 *
 *   TOKEN_A=<sig_...> bun scripts/verify-security.ts \
 *     --url https://secrets.example.com \
 *     --project-a remy-data \
 *     --project-b shared \
 *     --forbidden-key CLOUDFLARE_API_TOKEN
 */

function arg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag)
  return idx >= 0 ? process.argv[idx + 1] : undefined
}

const baseUrl = (arg('--url') ?? process.env.REMY_SECRETS_URL ?? '').replace(/\/+$/, '')
if (!baseUrl) {
  console.error('Usage: bun scripts/verify-security.ts --url https://secrets.example.com [--project-a <p> --project-b <p> --forbidden-key <k>]')
  process.exit(1)
}

const projectA = arg('--project-a')
const projectB = arg('--project-b')
const forbiddenKey = arg('--forbidden-key')
const tokenA = process.env.TOKEN_A

let passed = 0
let failed = 0

function check(name: string, ok: boolean, detail: string) {
  if (ok) {
    passed++
    console.log(`  PASS  ${name} (${detail})`)
  } else {
    failed++
    console.error(`  FAIL  ${name} (${detail})`)
  }
}

console.log(`Verifying security posture of ${baseUrl}\n`)

// 1. Health endpoint responds
{
  const res = await fetch(`${baseUrl}/health`, { redirect: 'manual' })
  check('GET /health responds 200', res.status === 200, `HTTP ${res.status}`)
}

// 2. Unauthenticated API access is denied (401)
for (const path of [
  '/api/v0/projects',
  '/api/v0/projects/shared/environments/production/secrets',
  '/api/v0/projects/shared/environments/production/secrets/download?format=json',
]) {
  const res = await fetch(`${baseUrl}${path}`, { redirect: 'manual' })
  check(`Unauthenticated GET ${path} denied`, res.status === 401, `HTTP ${res.status}`)
}

// 3. Unauthenticated dashboard redirects to /login (302)
{
  const res = await fetch(`${baseUrl}/dash`, { redirect: 'manual' })
  const loc = res.headers.get('location') ?? ''
  check('Unauthenticated GET /dash redirects to /login', res.status === 302 && loc.includes('/login'), `HTTP ${res.status} -> ${loc}`)
}

// 4. Forged bearer token is rejected (401)
{
  const forged = 'sig_' + '0'.repeat(64)
  const res = await fetch(`${baseUrl}/api/v0/projects/shared/environments/production/secrets/download?format=json`, {
    headers: { Authorization: `Bearer ${forged}` },
    redirect: 'manual',
  })
  check('Forged sig_ bearer token rejected', res.status === 401, `HTTP ${res.status}`)
}

// 4b. Password signup is disabled in production (400/403/404)
{
  const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'attacker@example.invalid',
      password: 'NotARealPassword123!',
      name: 'Security Probe',
    }),
    redirect: 'manual',
  })
  check('Email/password signup disabled in production', res.status === 400 || res.status === 403 || res.status === 404, `HTTP ${res.status}`)
}

// 5. Security headers on /login
{
  const res = await fetch(`${baseUrl}/login`, { redirect: 'manual' })
  const hsts = res.headers.get('strict-transport-security') ?? ''
  const xfo = res.headers.get('x-frame-options') ?? ''
  const xcto = res.headers.get('x-content-type-options') ?? ''
  const rp = res.headers.get('referrer-policy') ?? ''
  const pp = res.headers.get('permissions-policy') ?? ''

  if (baseUrl.startsWith('https://')) {
    check('Strict-Transport-Security header set', hsts.includes('max-age='), hsts || 'missing')
  }
  check('X-Frame-Options: DENY', xfo.toUpperCase() === 'DENY', xfo || 'missing')
  check('X-Content-Type-Options: nosniff', xcto.toLowerCase() === 'nosniff', xcto || 'missing')
  check('Referrer-Policy: no-referrer', rp.toLowerCase() === 'no-referrer', rp || 'missing')
  check('Permissions-Policy restricts sensors', pp.includes('camera=()') && pp.includes('microphone=()'), pp || 'missing')
}

// 6. Optional live cross-project token isolation check
if (tokenA && projectA && projectB && forbiddenKey) {
  const res = await fetch(
    `${baseUrl}/api/v0/projects/${encodeURIComponent(projectB)}/environments/production/secrets/download?format=json`,
    { headers: { Authorization: `Bearer ${tokenA}` } },
  )
  if (res.status === 401 || res.status === 403) {
    check(`Token for '${projectA}' cannot read '${projectB}'`, true, `HTTP ${res.status}`)
  } else if (res.status === 200) {
    const data = (await res.json()) as Record<string, unknown>
    const leaked = Object.prototype.hasOwnProperty.call(data, forbiddenKey)
    check(
      `Token for '${projectA}' cannot read '${projectB}/${forbiddenKey}'`,
      !leaked,
      leaked ? `LEAKED ${forbiddenKey}!` : `scoped to '${projectA}' only (${Object.keys(data).join(', ')})`,
    )
  } else {
    check(`Token isolation probe for '${projectA}' -> '${projectB}'`, false, `unexpected HTTP ${res.status}`)
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
