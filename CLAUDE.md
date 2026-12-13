# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

RideShare Genesis: a human-centred, explainable ridesharing platform for
Kenya (matatu/PSV and taxi drivers post routes, riders book seats ahead of
time). Every match comes with a **Decision DNA** breakdown — a transparent,
weighted explanation of *why*, not a black-box score.

## Three implementations, one app

This is an npm workspaces monorepo (`backend`, `frontend`, `worker`) with a
deliberate **dual-backend** structure:

- **`worker/`** — Cloudflare Workers (Hono + D1 + Durable Objects). **This is
  the only thing actually deployed to production** (ridesharegenesis.app),
  via Cloudflare Workers Builds (Git-integrated CI/CD that deploys
  automatically on push — see `worker/README.md`'s "Cloudflare Workers
  Builds" table for the dashboard settings, which this repo does not
  control). It also serves the built frontend as static assets from the
  same origin.
- **`backend/`** — Node/Express + better-sqlite3 + Socket.IO. The reference
  implementation for local dev and Docker/self-hosted deployment. Never
  deployed as the real app.
- **`frontend/`** — React + Vite SPA, shared by both backends (points at
  whichever via `VITE_API_URL`; `/api` in dev, proxied through Vite to
  `backend`, or same-origin when served by `worker`).

**Every real feature must be implemented in both `backend/` and `worker/`,
kept logically identical.** This has been the norm throughout the project's
history — when adding or changing a feature, check for its counterpart in
the other runtime and mirror the change. The two use different folder
conventions: `backend/src/<feature>/{repository.js,routes.js}` vs.
`worker/src/routes/<feature>.js` (+ `worker/src/lib/<feature>.js` for
provider clients / shared logic). `backend/` is the one with full test
coverage (`backend/tests/*.test.js`, run with `node --test`); `worker/`
mostly has to be verified by syntax-checking (`node --check`) and, for
anything touching real request/response behavior, a live `wrangler dev`
smoke test against local D1 (`npx wrangler d1 migrations apply DB --local`
then `npx wrangler dev`) — there's no automated test harness for most of
`worker/`'s routes.

**Migration convention differs by runtime.** `backend/` uses real numbered
files in `database/migrations/`, registered in order in
`backend/src/db/migrate.js`'s `MIGRATIONS` array (tracked in a
`schema_migrations` table, each runs once). `worker/` self-provisions:
every route module that needs a table/column calls its own
`ensureXTable`/`ensureXColumns` function (`CREATE TABLE IF NOT EXISTS` /
`ALTER TABLE ADD COLUMN` wrapped in try/catch swallowing "duplicate
column") so new code works against the already-existing deployed D1
database with no separate migration step — `worker/migrations/*.sql` files
also exist alongside this, for documentation and for provisioning a fresh
environment, but the self-provisioning is what actually runs in production.
When adding a column/table in `worker/`, write both.

## Commands

```bash
# Install (root, installs all three workspaces)
npm install

# Dev servers
npm run dev:backend              # http://localhost:4000
npm run dev:frontend             # http://localhost:5173 (Vite proxies /api to :4000)
cd worker && npx wrangler dev    # local Workers/D1/Durable Objects emulation (Miniflare)

# Backend tests (the only workspace with a real test suite)
npm run test:backend             # == npm test --workspace backend == node --test tests/*.test.js
cd backend && node --test tests/paymentSettlement.test.js                       # single file
cd backend && node --test --test-name-pattern="cash" tests/*.test.js            # pattern match (flag must precede the glob)

# Worker: no automated harness for most routes; it has its own small test file
# (assistant logic) and a syntax-check "lint"
cd worker && npm test             # node --test test/*.test.js
cd worker && node --check src/routes/payments.js   # syntax check a changed file

# Frontend
npm run build:frontend            # production build sanity check (== vite build)
cd frontend && npm run lint       # eslint src --ext .jsx,.js

# Root aggregate (note: covers backend + frontend only, NOT worker)
npm run lint                      # backend's node --check + frontend's eslint
npm test                          # == npm run test:backend only

# Worker deploy (manual; Cloudflare Workers Builds also auto-deploys on push)
npm run deploy:worker             # builds frontend for this target into worker/public, then wrangler deploy
```

CI (`.github/workflows/ci.yml`) runs `test:backend`, `build:frontend`, and a
`wrangler versions upload --dry-run` that mirrors the Cloudflare Workers
Builds pipeline exactly (to catch a Root Directory/Build/Deploy command
drift in ~30s instead of only on Cloudflare's own check). **It does not run
`worker/`'s own test file or any lint on `worker/`** — run those by hand
when touching `worker/` code.

## Payments: methods, commission, and the settlement window

The three payment modals actually offered to a rider are **Card** (Stripe),
**Wallet**, and **Cash** — see the Wallet/Payouts section below for the
first two. `card`/`mobile_money` sandbox methods and the standalone
per-ride M-Pesa STK-push flow still exist in `providers.js`/`payments.js`
for backward compatibility but aren't surfaced as new choices; mobile money
is reached today by topping up the Wallet instead.

- **Cash** — synchronous authorize+capture (confirmed in person); the only
  method that moves real money with no platform involvement at all — the
  fare goes straight to the driver.
- **Wallet** — a real ledger debit (see below), synchronous, instant, no
  third-party round-trip. The only method a rider can both fund and spend
  without ever leaving the app.
- **Stripe** — a separate two-step flow (`POST /payments/stripe/intent` then
  `POST /payments/stripe/:paymentId/confirm`) because card collection and
  3D Secure don't fit the synchronous contract. Configured with a test-mode
  key in production — wired up, but no real card is charged yet.
- **M-Pesa** — STK push + an async callback *or* a poll fallback
  (`GET /payments/mpesa/:paymentId/status`). Unconfigured (no secrets) in
  production, so it doesn't appear as a direct per-ride option; the same
  STK-push machinery is what powers Wallet top-up instead.

**Never trust a client report or an unsigned callback as proof of
payment.** Daraja has no callback-signing mechanism, so
`POST /payments/mpesa/callback` treats the posted body only as a "go check
now" signal and re-verifies with `queryStkPushStatus` before capturing —
never decides CAPTURED/FAILED from the callback's own `ResultCode`. Stripe
confirmation re-fetches the PaymentIntent from Stripe directly rather than
trusting what the frontend reports. This is the one thing to never regress
when touching payment code.

**Never expose a payment's provider `reference` to a rider or driver.** For
M-Pesa it's the CheckoutRequestID the callback above checks a forged
request against — leaking it (which happened once; see git history around
the "M-Pesa payment-fraud" fix) lets whoever captures it forge their own
callback. Every payment response must go through `serializePayment()`
(`backend/src/payments/routes.js` / `worker/src/routes/payments.js`), never
a raw DB row. Admin-facing responses (dispute resolution, admin screens)
are a separate, already-trusted surface and don't need this.

**Commission** is computed once per payment at capture time
(`commissionRateForBooking`: platform rate from the `commission_rate_pct`
platform setting → lowered to a Pro Driver subscription's rate if active →
zeroed during a new driver's grace period) and stored on the payment row
(`commission_rate`/`commission_amount`), so changing the platform rate
later never rewrites history.

**Cash commission collection and the settlement window.** For a cash ride,
Genesis never holds rider or driver funds (see `/trust` copy) — the fare
goes straight to the driver. Instead, cash commission is debited from a
driver's Wallet balance (see below), and that debit itself is **deferred**
behind a confirm-or-auto-settle window (`payments.settlement_status`:
`pending` → `confirmed`/`disputed`/`reversed`; see
`backend/src/payments/settlement.js` / `worker/src/lib/paymentSettlement.js`)
— modelled on the escrow/pending-balance pattern marketplaces like Vinted
use. A captured payment settles on whichever comes first: the passenger
confirms (`POST /bookings/:id/confirm-completion`, only valid once the
booking's state machine — `REQUESTED → MATCHED → BOOKING_REQUESTED →
CONFIRMED → IN_PROGRESS → COMPLETED`, see
`backend/src/bookings/stateMachine.js` — has reached `COMPLETED`), a filed
dispute freezes it until an admin resolves it, or the window elapses and a
daily cron sweep (`sweepDuePayments`, called from `worker/`'s `scheduled`
export alongside the owner digest) settles it automatically.
**Timestamps compared against this window must use SQLite's own
`datetime('now', ...)`/`CURRENT_TIMESTAMP`, never
`new Date().toISOString()`** — the two formats don't compare correctly as
plain text (a literal `"T"` always sorts after a space), which silently
breaks same-calendar-day comparisons. A dispute resolved as refunded
*after* a payment already settled must credit the commission back
(`creditBackCommission`) or claw back the credited driver earning
(`clawbackEarning` — see below), not just relabel the row — a refund must
never leave a stale debit or a stale earning credit.

For Card/Wallet payments (the platform actually received the money), this
same settlement moment is also when the driver's **payout** balance gets
credited — see the Wallet/Payouts section below.

A new driver's **grace period** (first N rides or N days, whichever ends
first — commission-free) is computed live from a join over
`payments`/`bookings`/`journeys` every time it's checked, never a stored
counter — avoids counter-drift bugs entirely.

## Wallet and driver payouts: two deliberately separate ledgers

**Wallet** (`driver_balances`/`driver_balance_entries`/`balance_topups`,
`backend/src/driverBalance/` / `worker/src/routes/driverBalance.js` — the
tables predate the name and are generic to any user, not just drivers) is
spend-only app credit: any registered user tops it up by Card or mobile
money (`GET /driver-balance/me`, `POST /driver-balance/checkout/stripe`,
`POST /driver-balance/checkout/mpesa`) and spends it on rides
(`debitWalletForRide`) or, for a driver, on cash-ride commission
(`debitForCashCommission` — the original, still-current use of this
ledger). **It is never withdrawable to cash, for anyone, by design** — this
is what keeps "top up by any means, usable by every registered profile"
from turning Genesis into a custodial e-money holder. A Wallet-paid ride's
dispute refund credits straight back into the rider's Wallet
(`creditWalletRefund`) — instant, no provider call, since the money never
left the platform's own ledger.

**Driver payouts** (`driver_payout_balances`/`driver_payout_entries`/
`driver_payouts`, `backend/src/driverPayouts/` /
`worker/src/lib/driverPayouts.js` + `worker/src/routes/driverPayouts.js`)
is the separate, *withdrawable* ledger: real earnings (fare minus
commission) a driver is owed from a Card- or Wallet-paid ride, since those
are the two methods where the platform actually received the rider's
money. Settlement credits this ledger instead of the Wallet
(`creditEarning`); a late dispute refund claws it back
(`clawbackEarning`). A fresh credit sits in `pending` for
`payout_hold_days` (default 14, admin-configurable, same null-trap pattern
as every other setting) before a daily sweep (`sweepMaturedEarnings`,
alongside `sweepDuePayments` in the `scheduled` export) matures it into
`available`. **Keeping this a separate ledger from the Wallet is what
makes "Wallet is spend-only, payouts are the only way real money leaves"
actually true** — crediting earnings into the same balance a rider can
spend would make that balance withdrawable in practice, not just in name.

**`creditEarning`/`clawbackEarning` only ever fire for a method that is
verified live, never just "captured successfully"** (`isLiveMoneyMethod`
in `settlement.js`/`paymentSettlement.js`): `card_stripe` only when
`STRIPE_SECRET_KEY` starts with `sk_live_`, `wallet` only when Stripe is
live *or* M-Pesa is (`MPESA_ENV === 'production'` with all four secrets
set — `mpesaEnabled()` alone isn't enough, since that's true for Safaricom's
own sandbox credentials too). This is load-bearing, not defensive
dressing: Stripe runs with a **test-mode** key in production today (see
above), and a captured test-mode payment reports success from Stripe's
own API without moving a single real shilling. Before this check existed,
anyone could pay a confederate driver with a Stripe test card or a
Wallet balance topped up the same way, let the ride settle, and withdraw
the "earning" as a real M-Pesa/bank transfer — minting real money from a
payment that moved none. Never credit a payout off "the capture
succeeded" alone; always ask whether the processor backing it is actually
live right now.

**Withdrawal requests and the double-withdrawal race.** `POST
/driver-payouts` reserves funds with a single conditional
`UPDATE ... SET available = available - ?, reserved = reserved + ?
WHERE available >= ?` — the fix for "two withdrawals at once clearing the
hold": the WHERE clause re-checks the row's *current* state atomically, so
a second concurrent request that raced past a stale read still loses
against the first request's already-applied decrement (`result.changes`/
`result.meta.changes` comes back 0, and it's rejected). This is a genuine
TOCTOU risk in `worker/` specifically, since D1 queries are real network
round-trips two requests can interleave around — verified live with two
truly concurrent `fetch`es against a running `wrangler dev`, not just a
single-threaded simulation. Withdrawal is **KYC-gated**: `getStatus(...)
.status !== 'verified'` (the existing driver-verification system) blocks
the request — nothing here verifies government ID documents (no vendor is
wired up), but it does mean money can't leave the platform for an account
whose license/insurance photos were never reviewed by an admin at all.

**The payout destination (mobile-money or bank account number) is
encrypted at rest**, never plain text — `backend/src/utils/cryptoBox.js` /
`worker/src/lib/cryptoBox.js`, AES-256-GCM keyed off `PAYOUT_ENCRYPTION_KEY`
(hashed down to 32 bytes, so any string works as the secret). Only
`destination_last4` is ever returned by an ordinary API response, including
to the payout's own owner; the full value comes back only from
`GET /admin/driver-payouts/:id/reveal`, and that call is itself audited
(`driver_payout.destination_revealed`) so a lookup is traceable even when
it's never followed by an actual payment.

**Admin actions that move real money or approve a driver's identity
require a real per-admin sign-in, not the shared break-glass `ADMIN_TOKEN`.**
`worker/src/lib/adminAuth.js`'s `requireRealAdmin` is `requireAdmin` plus
one more check: it refuses `principal.kind === 'break_glass'` outright.
This gates driver-payouts' `/reveal`, `/pay`, and `/reject`, and
`driver-verification`'s `/:id/approve`/`/:id/reject` — before this, anyone
holding the one shared token could approve any driver's documents, with
"who reviewed this" captured as a free-text field they could type anything
into. `resolvedBy`/`reviewedBy` is now always the real admin's own account
id, never free text. Lower-stakes admin actions (viewing the payout queue,
toggling verification enforcement) stay on ordinary `requireAdmin`, where
break-glass access is still the intended design.

## Admin auth: two different models, on purpose

`worker/` has a full **Admin Team** system (`worker/src/lib/adminTeam.js`):
an Owner pinned by `user_id` in `platform_settings` (never by email, so
nobody becomes Owner by registering an address), `admin_members` with
per-area (analytics/drivers/support/users/finance/config) read/write roles,
admin sessions signed with a secret derived from `JWT_SECRET` plus a
suffix (`::genesis-admin-session::v1`) so an ordinary app JWT can never be
replayed as an admin session, session-version bumping for instant
revocation, a D1-backed per-account lockout after 5 failed attempts, and a
legacy shared `ADMIN_TOKEN` break-glass header for the data screens.
`backend/` has none of this — just a simple `req.user.role === 'admin'`
check. This is a known, accepted gap (not a bug to casually "fix" by
porting one system into the other) — treat worker's Admin Team as the real
model and backend's role flag as a simplified stand-in for local dev.

## Platform settings: the `getSetting` null trap

`getSetting(key)` (`backend/src/governance/platformSettings.js` /
`worker/src/lib/platformSettings.js`) returns `null` — not `undefined` —
when a key has never been explicitly set. `Number(null)` is `0`, which
`Number.isFinite` happily accepts, so `Number.isFinite(Number(stored)) ?
Number(stored) : fallback` silently returns `0` instead of the intended
fallback whenever nothing is stored. Always check `stored !== null` first:
`stored !== null && Number.isFinite(Number(stored)) ? Number(stored) :
fallback`. This exact bug has bitten the grace-period and commission-rate
code before — every settings read in this codebase follows the
null-checked pattern; match it.

Each allowed settings key is an explicit allowlist (`SETTINGS` in
`worker/src/routes/platformSettings.js`, `PLATFORM_SETTINGS` in
`backend/src/governance/routes.js`, kept in sync) — adding a new
admin-configurable value means adding it to both, plus a label in
`worker/src/routes/admin/screens/config.js`'s `SETTING_META` if it should
show up in the admin dashboard.

## Testing gotcha: the DB singleton binds at first import

`backend/src/db/connection.js` resolves its SQLite file path **once**, the
first time anything imports it in a process. `buildTestApp()`
(`backend/tests/helpers/testApp.js`) sets `DATABASE_FILE` before building
the app, but if a test file has a **static top-level** `import` of a module
that transitively imports `db/connection.js` (e.g. `journeys/repository.js`)
before calling `buildTestApp()`, that import already ran and bound the
whole process to the real default DB file — not the test's isolated one.
Any test that needs a module only after `buildTestApp()` has run (most
settings/repository reads inside a test body) must use a dynamic
`await import(...)` there instead of a static import at the top of the
file. Several existing tests do this explicitly for exactly this reason —
follow that pattern for new ones.

## i18n split

Short global chrome strings (nav, footer, homepage hero) live in
`frontend/src/i18n/translations.js` as flat `'key.subkey'` maps for `en`
and `sw` (Swahili/Sheng as spoken in Nairobi, not formal textbook
Kiswahili). Longer, page-specific bilingual copy — the `/matatu`, `/taxi`,
`/ride` landing pages — lives in a local `CONTENT`-shaped object inline in
that page's own file instead (see `frontend/src/pages/Landing.jsx`).
Follow whichever convention matches the kind of string you're adding; don't
mix a long page-specific block into the global file.

## Honesty constraints that are also engineering constraints

- Payment-method copy anywhere in the app must match what's actually
  configured: cash is the only method moving real money in production
  today; say so consistently rather than implying Stripe/M-Pesa are fully
  live. `/trust` is the source of truth for current wording.
- Environmental impact figures (`backend/src/utils/impact.js` /
  `worker/src/lib/impact.js`) are **estimates** from published per-km
  emission factors, not measured outcomes — every figure ships with its
  methodology stated alongside it; never present one as a measured claim.
- Driver Pro subscriptions are currently paused for new sign-ups
  (pilot-phase product decision) — `/pro` shows existing-subscriber status
  only. This is a frontend-only pause; the subscription/commission-discount
  backend logic is untouched and fully functional if re-enabled.

## Mobile-first

Check every frontend change at 360px width — this is a real constraint that
has caught real overflow bugs (a `datetime-local` input inside a flex
column, a fixed-width QR image), not a generic reminder.
