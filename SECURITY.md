# Security

Remy Secrets is designed to hold production credentials on the public internet without relying on third-party hosted auth or weak defaults. Every guarantee below is enforced in code and verifiable against any live instance.

## Security Model

1. **Encryption at rest (AES-256-GCM)**
   - Every secret value is encrypted with AES-256-GCM and a fresh random IV per write before it touches Cloudflare D1 (`app/src/db.ts`).
   - The `ENCRYPTION_KEY` lives exclusively in Cloudflare Worker encrypted secrets — never in D1, never in `wrangler.json`, and never in git.
   - Secret history is append-only (`secret_event`), providing a complete audit trail of who set or deleted every key and when.

2. **Double-gated human sign-in**
   - Human access uses standard OpenID Connect (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`) with `client_secret_basic` (no third-party auth proxy).
   - `ADMIN_EMAILS` enforces an explicit email allowlist on **both** `user.create.before` and `session.create.before` (`app/src/db.ts`), blocking unapproved signups and logins even if an upstream IdP issues a token.
   - When paired with [Remy ID](https://github.com/joeblew999/remy-id), the OAuth client is marked **Staff only** (`staffOnly: true`) and fronted by Cloudflare Turnstile, rejecting non-staff accounts before they ever reach Remy Secrets.

3. **Least-privilege machine tokens**
   - API tokens (`sig_...`) are scoped to a **single project** (and optionally a subset of environments).
   - Server-side `requireSecretsApiAuth` (`app/src/db.ts`) always resolves secrets against the authenticated token's `projectId`, so a token for project A can never read or write secrets in project B.
   - Only SHA-256 hashes of API tokens are stored in D1; raw tokens are shown once at creation and stored locally in the OS Keychain (never in git).
   - With `fnox` (`provider.lua`), tokens are loaded with `env = false` so the vault token itself is never exposed to child processes.

4. **Edge & transport hardening**
   - `workers_dev = false` disables the default `*.workers.dev` route so traffic cannot bypass custom-domain Cloudflare rules.
   - Every HTTP response includes hardened security headers (`app/src/app.tsx`):
     - `Strict-Transport-Security: max-age=31536000; includeSubDomains` (on HTTPS)
     - `X-Frame-Options: DENY`
     - `X-Content-Type-Options: nosniff`
     - `Referrer-Policy: no-referrer`
     - `Permissions-Policy: camera=(), microphone=(), geolocation=()`
   - Recommended Cloudflare WAF/rate-limit rule on your zone: block bursts against `<your-host>/api/*` (e.g. 30 requests / 10 s per IP).

## Prove It Against Any Live Instance

Do not take this document on faith — run the automated security verifier against any live deployment:

```sh
bun scripts/verify-security.ts --url https://secrets.example.com
```

To also prove cross-project token isolation live (that a token for project A cannot read project B):

```sh
TOKEN_A=<project-a-token> \
  bun scripts/verify-security.ts \
  --url https://secrets.example.com \
  --project-a my-app \
  --project-b shared \
  --forbidden-key CLOUDFLARE_API_TOKEN
```

What `scripts/verify-security.ts` verifies:
1. Unauthenticated requests to `/api/v0/projects`, `/secrets`, and `/secrets/download` return **HTTP 401**.
2. Unauthenticated requests to `/dash` redirect (**HTTP 302**) to `/login`.
3. Forged `sig_...` bearer tokens return **HTTP 401**.
4. All 5 HTTP security headers (`Strict-Transport-Security`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`) are present with strict values.
5. (When `--project-a` / `--project-b` / `TOKEN_A` are provided) A project-scoped token cannot read secrets from another project.

In addition, GitHub Actions CI (`.github/workflows/app-ci.yml`) runs unit and integration tests on every push (`app/src/oidc.test.ts`, `app/src/app.test.ts`, `scripts/test-fnox-plugin.ts`), proving `ADMIN_EMAILS` rejection, security headers, encryption, approvals, and real `fnox` integration.
