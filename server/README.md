# Aaron's server (API)

Node 24 API behind the Netlify `/api/*` proxy. Tests: `npm test` (serial, 1.5 GB heap cap). Types: `npm run typecheck`.

## Sessions

- A login creates a session that lasts 30 days. The `alc_session` cookie is `HttpOnly`, `Secure`, `SameSite=Strict`, `Max-Age` 30 days.
- **Sliding.** When a valid session with less than 7 days left is used, its expiry is moved to now + 30 days and the response re-issues the `alc_session` cookie (same token, same flags, a fresh 30 days). With more than 7 days left nothing is written, so most requests stay read-only. Someone who uses the app at least once every 23 days is never logged out.
- The renewed cookie goes out even when the route itself then fails. A reply that sets the session cookie itself (login, logout) is left alone.
- An expired session gets 401 and is never extended. The app then sends the user to `/login` and returns them to the page they were on after they sign in.

## Login hardening

### `TRUSTED_DEVICE_SECRET`

Random secret of at least 32 characters (for example `openssl rand -base64 48`), set on the API service's environment. Never commit or print it.

- A successful login also sets an `alc_trusted` cookie: HMAC-SHA256 signed, bound to the user id, `HttpOnly`, `Secure`, `SameSite=Lax`, 180 days.
- A device with a valid cookie is not blocked by other people's failed attempts, so a stranger cannot lock the real users out. Its own failures are still recorded, and past 50 in 15 minutes it is stopped too.
- Every other device keeps the limits: 5 failed attempts per email and 20 per IP in 15 minutes.
- **Fails closed.** If the variable is missing or shorter than 32 characters, no cookie is issued, none is honored, and the normal limits apply to everyone. The boot log says `trusted devices: on` or `off`.
- Rotating the secret ends every device's trusted status; the next successful login re-issues it.

### `NETLIFY_PROXY_SECRET` (which client IP the per-IP limit uses)

Random secret of at least 32 characters (for example `openssl rand -base64 48`). Set the same value in two places: the API service's environment, and the app's Netlify site environment variables with the **Runtime** scope (Netlify reads it there for signed proxy rewrites). Never commit or print it.

- `netlify.toml` marks the `/api/*` rewrite `signed = "NETLIFY_PROXY_SECRET"`. Netlify then adds an `x-nf-sign` header to every proxied request: a JWS signed HS256 with the secret, with `iss: "netlify"` and an `exp` expiry.
- The API uses the visitor address Netlify sends in `x-nf-client-connection-ip` only when `x-nf-sign` is valid: HS256, made with this secret, `iss` is `netlify`, and `exp` has not passed.
- Every other request uses the TCP socket address. `X-Forwarded-For`, `X-Real-IP` and an unsigned `x-nf-client-connection-ip` are ignored, because anyone calling the API directly can set them to anything. Behind Railway's edge the socket address is the edge's own, so all unsigned callers share one per-IP bucket: 20 failed attempts in 15 minutes between them, however they rotate headers, and the 21st is refused before any password hashing.
- **IPv6 clients are keyed by their /64.** One home connection controls a whole /64 (2^64 addresses), so the limiter reduces every IPv6 address to its first 64 bits before counting. Addresses in the same /64 share one bucket; different /64s, IPv4 addresses and `::ffff:a.b.c.d` addresses keep their own. The stored `login_attempts.ip` is that prefix (for example `2001:db8:abcd:12::`), and `scripts/unlock-login.ts --ip` accepts any address in it.
- **Fails closed.** If the variable is missing or shorter than 32 characters, no request is trusted: every login is keyed by the socket address. Logins still work, but all of them share that one bucket until the secret is set. **Anyone can fill that shared bucket:** 20 bad logins from any one caller lock every unsigned login out for 15 minutes. Only trusted devices (see above) are exempt from the limits; they still log in while the bucket is full. The boot log's `features:` line says `proxySignature=on` or `off`.
- Set the variable on both sides before deploying. Netlify needs a new deploy to start signing. While only one side has it, requests are unsigned or unverifiable and share the one bucket, which blocks guessing but can be filled by anyone (see above).
- To rotate the secret, change it on both sides and redeploy the site. Until both agree, logins share the one bucket.
- `TRUSTED_PROXY_HOPS` is no longer read; a leftover value is ignored.

### Other limits

- Emails over 254 characters (and passwords over 1024) get a 400 before anything is stored or hashed.
- The client IP stored with each attempt must be an IPv4 or IPv6 address of at most 45 characters; anything else falls back to the socket address.
- `login_attempts` rows older than 24 hours are deleted on every login attempt.

### Unlocking a locked-out login

`scripts/unlock-login.ts` deletes the failed attempts that keep an email (and optionally an IP) locked out, and prints how many rows it deleted. Run it from PowerShell or Windows Terminal, through `railway run` so the database URL is injected (it reads `DATABASE_PUBLIC_URL`, then `DATABASE_URL`, like `set-password.ts`):

```
node scripts/unlock-login.ts <email> [--ip <address>] [--dry-run]
```

- `--dry-run` prints how many failed attempts would be cleared and deletes nothing. Use it first.
- `--ip <address>` also clears the failures recorded for that IP address.