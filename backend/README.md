# cportal-lrfe backend

Backend services for the Namibia land-records app in `../angular-app`: EDRMS intake (capture →
extract → verify) and the ERP land-records register (link → review → commit → audit).

ESM throughout (`"type": "module"`), Node ≥ 20, npm workspaces. Same open-source stack as
`cportal-be` — Fastify, Sequelize + Postgres, JWT, dotenv, mocha/chai/sinon — on current major
versions (Fastify 5; Fastify 4 and its JWT/proxy plugins have unpatched critical advisories).

## Layout

```
backend/
├── packages/common/        @lrfe/common — shared by every service (import, don't copy)
│   └── src/  config · errors · db · auth (JWT + permission guards) · events · app bootstrap
└── services/
    ├── gateway/            :3500  single /api entry point for the browser; proxies to services
    ├── identity/           :3501  sign-in + MFA, sessions, users, roles, policies, access log
    ├── edrms/              :3502  sealed, versioned documents of record (S3 / local / memory storage)
    ├── bpm/                :3503  workflow engine: processes, task inbox, four-eyes approvals
    ├── intake/             :3504  capture, AI extraction (Gemini), field review, filing into edrms
    ├── land-records/       :3505  land records: filed documents per parcel, reviewed versions, seals
    ├── audit/              :3506  tamper-evident trail of every domain event, Merkle tree anchored on Cardano
    ├── extracts/           :3507  ownership extracts: the register of extracts issued for a record's owners
    └── search/             :3508  document search: follows intake's and edrms' document events (API-797)
packages/storage/                  @lrfe/storage — S3 / local / memory blob stores, signed file links
packages/search-index/             @lrfe/search-index — the search index: fields, analysers from the country pack, alias, queries
packages/record-contract/          @lrfe/record-contract — the calls a product's record service answers, their client and contract test (CB-4)
packages/domain-pack/              @lrfe/domain-pack — what a domain pack holds, and its check (CB-3)
domains/land/                      @lrfe/domain-land — the land registry's pack: documents, roles, workflows, record kind, wording
domains/shipping/                  @lrfe/domain-shipping — the shipping pack, empty for now
```

`land-records` and `domains/*` are product code; everything else here is shared by every product.
`LRFE_DOMAIN` (`land` when not set) chooses the pack of an install. Layout, the record contract,
the fixed names and how to add a product: [`../docs/architecture/products.md`](../docs/architecture/products.md).

Stored files are to be encrypted with keys protected by OpenBao. Settings per service
(`EDRMS_ENCRYPTION` / `INTAKE_ENCRYPTION` = `off` (default) | `bao` | `fake`; with `bao`: `BAO_ADDR`,
`BAO_ROLE_ID`, `BAO_SECRET_ID_FILE`, `BAO_KEY_NAME`, default `edrms-files` / `intake-files`); edrms
(API-638) and intake (API-639) read them. Design and decisions in
[`packages/storage/README.md`](packages/storage/README.md); installing OpenBao in
[`scripts/README.md`](scripts/README.md#openbao-installation-rules); storage research in
[`docs/storage_integrations.md`](docs/storage_integrations.md).

**land-records** (epic API-642): a parcel's record built from filed edrms documents (each pinned to
its version and seal), owners and extent suggested from the deeds, checks, review by a second person
through the bpm process `land-record-review`, sealed and chained versions, flags when edrms corrects
a linked document (`edrms.document.amended` over NATS). Design and API in
[`services/land-records/README.md`](services/land-records/README.md); the frontend's Land record
screen (`#/link`) and the review in the task inbox use it.

**audit** (epic API-652, being built): a hash-chained audit trail from the durable events, a growing
Merkle tree over every land record version, document version and trail checkpoint, its root
anchored on Cardano hourly, proofs anyone can check, sign-off, findings and evidence packs. Done so
far: the trail, the tree, the Cardano adapter (own node through Ogmios, or Blockfrost; the wallet key
in OpenBao), hourly anchoring followed to confirmation, the backfill of earlier seals, proofs with
the offline verifier, sign-off and findings (sod2), and evidence packs. Design,
and how anchoring and its timeouts work, in [`services/audit/README.md`](services/audit/README.md);
setting it up (node, wallet, faucet, `npm run anchor:test`, `npm run audit:backfill`) in
[`install.md`](install.md#4b-cardano-node-for-the-audit-service-optional).

Planned next: **search**.

## Running

Setting up a server (PostgreSQL on localhost only, one `.env` per service, the shared JWT secret,
checks): [`install.md`](install.md).

```bash
npm install
cp .env_example services/identity/.env     # edit; see the comments in the file
cp .env_example services/gateway/.env

# All eight services + the API docs (http://localhost:3510) in one terminal
# (watch mode, each reads its own .env; Ctrl+C stops all)
npm run dev
npm run dev -- identity gateway            # only some of them (add `docs` for the API docs)
# With encryption (IDENTITY_MFA_ENCRYPTION / EDRMS_ENCRYPTION / INTAKE_ENCRYPTION=bao in their .env, settings printed by
# `npm run bao -- --dev`), npm run dev also starts OpenBao; those services wait for it at startup
# Testing from a laptop: forward the ports over SSH, see scripts/README.md (remoteConnect.sh)

# Quickest: no database, seeded with the 14 demo users; documents stored in ./tmp
IDENTITY_STORE=memory SEED_DEMO_PASSWORD='demo-password-2026' npm run dev:identity
EDRMS_STORE=memory EDRMS_STORAGE=local npm run dev:edrms
BPM_STORE=memory npm run dev:bpm
INTAKE_STORE=memory npm run dev:intake     # extraction uses the mock model unless EXTRACTION_PROVIDER=gemini
RECORDS_STORE=memory npm run dev:land-records
AUDIT_STORE=memory npm run dev:audit       # sees other services' events only with EVENT_BUS_DRIVER=nats
EXTRACTS_STORE=memory npm run dev:extracts
EVENT_BUS_DRIVER=nats npm run dev:search   # receives intake's and edrms' document events over NATS only
npm run dev:gateway

# With Postgres from docker compose (published on localhost:5433;
# DB_CONNECTION_STRING=postgres://lrfe:lrfe@localhost:5433/lrfe)
docker compose up -d postgres
npm run db:setup                           # every service's schema and tables (or DB_SYNC=true per service)
npm run seed:identity                      # creates schema "identity", tables, roles, admin
npm run reencrypt-mfa-secrets              # after rotating the key of the 2FA secrets: see services/identity/README.md
npm run reset-password -- admin@deeds.gov.na [--reset-mfa]   # lost password or phone (prints a setup code): see services/identity/README.md
npm run dev:identity
```

`docker-compose.yml` here holds only these development helpers (PostgreSQL, and NATS with
`docker compose up -d nats`). The whole application in containers (the web app, every service,
the image built from `Dockerfile`), as installed at a site: [`../deploy/README.md`](../deploy/README.md).

Its compose project is `lrfe-dev`. It was `lrfe` before, a name the site install now uses: data kept
in the old volumes `lrfe_pgdata` and `lrfe_natsdata` does not appear here. Move what you need, then
remove them (`docker volume rm lrfe_pgdata lrfe_natsdata`), so that a site install on the same
machine does not pick them up.

`npm run db:setup` (`scripts/db-setup.js`) sets up every service's schema and tables in one step,
in whatever database `DB_CONNECTION_STRING` names, also an existing server where a DBA has created
the schemas first (`../deploy/README.md`, "An existing PostgreSQL server"). It is safe to run again:
it only adds what is missing. The containers run it before the services start, which then run with
`DB_SYNC=false`; a service started with `DB_SYNC=true` still does the same for its own schema.

Tests (no database or network needed): `npm test` at the root, or `npm test -w @lrfe/identity`.

## API docs (OpenAPI / Swagger)

Every service has `docs/openapi.yaml`; **`services/gateway/docs/openapi.yaml` lists every endpoint
the browser can call, at its `/api/...` path** (start there when debugging the frontend).

```bash
npm run docs:serve     # Swagger UI on http://localhost:3510 (also started by `npm run dev`)
                       # in the containers: the profile docs (../deploy/README.md, "API docs")
npm run docs           # regenerate the files after changing routes
npm run docs:check     # fails if a file is out of date (for CI)
```

The files are generated by `scripts/openapi.js` from the routes themselves (paths, parameters,
request bodies, required permissions) plus each service's `docs/endpoints.js` (summaries and
descriptions). The generator refuses to run while a route has no entry there or a route without
a guard does not say who may call it, so a new endpoint cannot go undocumented. Response bodies
are described in words, not as schemas. To try a protected endpoint in Swagger UI: call
`POST /api/auth/login` (and `/api/auth/mfa`), copy `accessToken`, then **Authorize**.

## How the services fit together

- The browser only talks to the **gateway** (`/api/...`). The gateway strips the prefix and
  proxies; it does **not** check tokens.
- **`/api/public/...`** is the only part meant for anyone without a sign-in: today only
  `GET /api/public/extracts/:token` (the public check of an ownership extract, API-693), forwarded
  to the extracts service without the caller's `Authorization` or cookies, and rate-limited per
  client address (`PUBLIC_RATE_LIMIT_MAX` requests per `PUBLIC_RATE_LIMIT_WINDOW_MS`, by default
  10 a minute; the count is kept in memory, per gateway instance). Anything else under it is 404.
  Request logs show its path with `<token>` in place of the token (`createBaseApp` in
  `@lrfe/common` does this for every service given a `logger`).
- **Sign-in is limited per client address** at the gateway (CB-101): `POST /api/auth/login`,
  `/api/auth/mfa` and `/api/auth/setup-code` (CB-102) each `SIGN_IN_RATE_LIMIT_MAX` requests per `SIGN_IN_RATE_LIMIT_WINDOW_MS` (by
  default 60 a minute, 60000 ms), `/api/auth/refresh` `REFRESH_RATE_LIMIT_MAX` (by default 600) in the
  same window; 429 above, counted in memory per gateway instance. Identity limits code guessing per
  user: `MFA_MAX_WRONG_CODES_PER_CHALLENGE` (default 5) wrong codes void a sign-in challenge (401);
  `MFA_LOCKOUT_WRONG_CODES` (default 10) wrong codes within `MFA_LOCKOUT_WINDOW_MINUTES` (default 15)
  lock the user's code step for `MFA_LOCKOUT_MINUTES` (default 15; 429 "Too many wrong codes, try
  again in N minutes"). A successful sign-in clears the count; the counts are in identity's memory
  (a restart clears them); wrong codes and lockouts go to the access log. The e2e stack raises the
  gateway limits (its tests share one address).
- **The password alone never sets up an authenticator** (CB-102). A user without one enters a
  one-time setup code an administrator gave (`POST /users/:id/mfa-reset` or `/setup-code`, which
  answer with it once) before the QR step; new users set it up while accepting the invitation. The
  code is XXXX-XXXX without look-alike characters, stored only as a hash bound to the user, used up
  when the authenticator is set up, voided by a newer one, and valid for `SETUP_CODE_TTL_HOURS`
  (default 72) hours; wrong setup codes count towards the lockout above. It is never logged: the
  only codes given outside the admin screens are the first administrator's and the demo users' at
  their creation, written to the file `SETUP_CODE_FILE` (mode 0600; identity's log says only where
  it is), and the seed and `reset-password --reset-mfa` scripts', on their own terminal. The e2e stack seeds its demo users with their
  authenticators set up (`SEED_DEMO_MFA_KEY`, honoured only with `NODE_ENV=test`).
- **Every service verifies the JWT and checks permissions itself** (`app.authenticate`,
  `app.requirePerm(...)` from `@lrfe/common`), with the shared `JWT_SECRET`. The frontend's
  route guards are only for display. Guards are registered as `onRequest` hooks, so an
  unauthenticated request is refused before its body is parsed or validated.
- Access token claims: `{ typ: 'access', sub, name, email, roles, perms, sid }`, valid 15 min.
- Each service owns one Postgres schema (`identity`, later `edrms`, `intake`, …) and never reads
  another service's tables.
- Services publish domain events (`identity.user.invited`, `edrms.document.filed`, …) through
  `createEventBus()`. With `EVENT_BUS_DRIVER=nats` (what `npm run dev` and docker compose use)
  they go over NATS (`NATS_URL`, subjects `lrfe.<type>`) to every service; with `log` (the default)
  they are logged and stay in the service. A service that cannot reach NATS logs a warning and keeps
  working.
- **Durable events (API-613).** A service on PostgreSQL writes each event to its own `outbox` table
  in the same database transaction as the change (`events.atomic(fn)`; repositories' transactions
  join it). A relay publishes unsent rows to the JetStream stream `LRFE` (subjects `lrfe.>`, on disk,
  kept `EVENT_STREAM_MAX_AGE_DAYS`, default 30, applied when the stream is created), with the event
  id as message id so a retry within the stream's 2-minute de-duplication window is not stored twice. A committed change therefore always produces its event, also across a NATS outage
  or a restart; a rolled-back change never does. `events.consume(type, handler, { durable })` reads
  the stream with a durable consumer that catches up after downtime and redelivers what failed
  (handlers must be idempotent). Broadcast-only events (`{ durable: false }`, the session
  revocation) go to `lrfe-live.<type>` and are never stored. The `outbox` table is created with
  `DB_SYNC`; memory stores publish as before. On PostgreSQL, `atomic` makes a change and its
  history rows one transaction whatever the driver; only with `nats` are events kept in the outbox.
  Sent outbox rows are not pruned yet (follow-up).
- Ending a session before its access tokens expire: identity publishes `identity.session.revoked`
  (a user suspended, a session signed out) and every service refuses the matching tokens until they
  would have expired (`createRevocationList`, passed to `authPlugin`). Normal sign-in, refresh and
  the idle timeout are not involved.
- Service-to-service calls use short-lived service tokens (`signServiceToken(app, 'intake')`,
  guarded by `app.requireService('intake')`). User tokens never pass a service guard, and
  service tokens never pass a user guard.

## Identity API (via gateway)

| Method & path | Permission | Purpose |
|---|---|---|
| `POST /api/auth/login` `{email, password}` | public | → signed in, or `{next: 'mfa' \| 'mfa-enroll', challenge, secret?, otpauthUrl?}` |
| `POST /api/auth/mfa` `{challenge, code}` | public | TOTP step; enrols on first use |
| `POST /api/auth/refresh` | refresh cookie | new access token, rotates the cookie |
| `POST /api/auth/logout` | refresh cookie | ends the session |
| `POST /api/invitations/accept` `{token, password}` | public | activate an invited account |
| `GET /api/auth/me` | signed in | user, roles, perms, home route, timeout/four-eyes policy |
| `GET /api/catalogue` · `GET /api/roles` | signed in | permission groups/labels, the six roles |
| `GET /api/users` · `POST /api/users` | `admin.users` | list (with SoD conflicts) · invite |
| `PUT /api/users/:id/roles` | `admin.users` | assign roles |
| `POST /api/users/:id/suspend` · `/reactivate` · `/mfa-reset` · `/invitation` | `admin.users` | account actions (`{reason}` optional) |
| `PUT /api/roles/permissions` `{matrix: {roleId: [perm]}}` | `admin.roles` | edit the permission matrix |
| `GET /api/policies` | `admin.policies` or `admin.users` | policies + SoD rules |
| `PUT /api/policies` `{policies, sod: [{id, on}]}` | `admin.policies` | save |
| `GET /api/access-log?kind=&limit=&offset=` | `admin.users` | admin access log |

Sign-in responses: `{ accessToken, expiresIn, me }`; the refresh token is set as an httpOnly,
`SameSite=Strict` cookie `lrfe_rt` on path `/api/auth`, never exposed to JavaScript.

### Decisions worth knowing

- **Roles are fixed**: the six roles in `services/identity/src/catalogue.js` (mirrors the
  frontend). They cannot be created or deleted; only their permissions are editable.
- **Segregation of duties is reported, not blocked, at role assignment** (like the demo's
  warning badge). Enforcement belongs at action time in the services that own the action
  (e.g. land-records refuses to let the finalizer sign off the same record).
- **Lock-out guard**: no change (roles, suspension, matrix) may leave zero active users holding
  `admin.roles`. Nobody can change their own roles or status.
- **Sessions**: idle timeout and maximum session age (`maxSessionAge`, whole hours 1–168,
  default 12, counted from sign-in: CB-100) come from the security policy and are enforced on
  refresh; a session over either is ended and logged as "Session expired". Refresh
  tokens rotate on every use; replaying an old one revokes the session. Suspending a user
  revokes all their sessions. Permission changes reach a user at their next refresh (≤ 15 min).
- **MFA**: TOTP (authenticator app), implemented with `node:crypto` against the RFC 6238
  vectors. When the policy requires MFA, users enrol at their next sign-in.
- **Passwords**: scrypt; minimum 12 characters; set by the user when accepting an invitation.

## EDRMS API (via gateway)

A document is created once — by **filing**, which only the intake service can do after metadata
review — and is never deleted. Every version is immutable and **sealed**: a SHA-256 over the
content hash plus the fields and record metadata that version asserts. Corrections are
**amendments**: a new major version with a mandatory reason; earlier versions stay readable.

| Method & path | Who | Purpose |
|---|---|---|
| `POST /api/documents` (multipart: `meta` JSON **first**, then `file`) | intake service token | file a reviewed document → `EDR-NA-<year>-<nnnnnn>`, v1.0. Idempotent on `meta.sourceId` (201 new / 200 existing) |
| `GET /api/documents?q=&docType=&batchId=&field.<key>=<value>&limit=&offset=` | read* | list/filter, e.g. `field.property=Erf 1873, Klein Windhoek` |
| `GET /api/documents/lookup?edrmsNo=` / `instrumentRef=` / `sourceId=` | read* | find one document |
| `GET /api/documents/:id` | read* | document, current fields and version history (for a user, each version's anchoring status from the audit service) |
| `GET /api/documents/:id/versions/:n` | read* | one version's fields, metadata, hash, seal |
| `GET /api/documents/:id/content?version=` | read* | short-lived viewer URL (S3 presigned, or a signed `/api/document-content/...` link) |
| `POST /api/documents/:id/amendments` | **bpm service only** | apply an approved change `{reason, expectedVersion, changes: [{k, v}], recordMetadata?, actor, approvedBy}`; users request changes through bpm (below) |
| `GET /api/documents/:id/versions/:n/verify` | `audit.view` (or the audit service) | re-hash stored content and recompute the seal: `{intact, contentIntact, sealIntact}` |
| `GET /api/document-catalogue` | signed in | document types and the ISO 23081 record-metadata fields |

\* read = a user with any of `capture.view`, `verify.view`, `record.view`, `audit.view`, or the
intake / land-records / audit / search service.

### Decisions worth knowing

- **Instrument references are unique** (`T 2210/2008`, `A 412/2007`), normalized from the
  document's own `deedNo` / `sgNo` field, so the same deed can't be filed twice — including
  via an amendment that changes the number.
- **EDRMS numbers are gap-free per year**: allocated inside the same transaction that inserts
  the record, so a failed filing doesn't consume a number.
- **Content is streamed, never buffered**: hashed while it is written to storage (default upload
  limit 200 MB, `EDRMS_MAX_FILE_MB`). If the record can't be committed, the stored object is
  deleted. The gateway drops `Expect: 100-continue` so large uploads proxy cleanly.
- **One storage key per version** (`edrms/<documentId>/v<n>/<file>`), as in cportal-be. An
  amendment that only corrects fields reuses the previous version's content object.
- **Links to land records live in land-records**, not here — edrms doesn't know about erven.
- **Record metadata (ISO 23081)** is filled at filing: business function "Deeds registration",
  capturer and reviewer as agents, retention `permanent` / `retain`. Ported whitelist from
  cportal-be; unknown keys are rejected.
- **Amendments are four-eyes**: requester (`actor`) and approver (`approvedBy`) must differ,
  and both are sealed into the new version.
- Dropped from cportal-be on purpose: check-out/check-in (review locking belongs to intake) and
  admin purge (records of the deeds registry are not deleted).

## BPM (workflow) API (via gateway)

A persisted, token-based process engine ported from `cportal-be/services/bpm` (node types:
start, humanTask, serviceTask, exclusiveGateway, parallelGateway, join, multiInstanceTask,
miEnd, end; conditions in JsonLogic). Domain services keep their own data; bpm decides **who
does what, in which order**, and calls the owning service (via connectors, with a bpm service
token) when a step is due.

Process definitions are deployed at boot: the platform's JSON files in
`services/bpm/src/definitions/` and the product's from the domain pack (`workflows.definitions`,
e.g. `domains/land/src/workflows/land-record-review.js`). The pack also says who acknowledges the
audit workflows (`workflows.auditAcknowledgers`). Unchanged definitions are skipped; a changed
one becomes a new version, and running instances keep the version they started on.

| Method & path | Who | Purpose |
|---|---|---|
| `GET /api/processes` | signed in | available processes, who may start them, their variables schema |
| `POST /api/processes/:key/instances` `{variables}` | the definition's `start.perm` (or listed services) | start; the definition's precheck may reject it up front |
| `GET /api/process-instances?definitionKey=&businessKey=&status=&mine=` | signed in | list (e.g. "is a change already open for this document?") |
| `GET /api/process-instances/:id` | signed in | variables, tasks and full history |
| `POST /api/process-instances/:id/cancel` `{reason?}` | requester or `managePerm` | withdraw; open tasks are cancelled |
| `POST /api/process-instances/:id/retry` | `managePerm` | re-run the step that failed (e.g. edrms was down) |
| `GET /api/tasks` | signed in | my inbox: open tasks I may do + tasks I claimed (`overdue` flag) |
| `GET /api/tasks/:id` | eligible / involved | the task with its input (e.g. the before/after preview) |
| `POST /api/tasks/:id/claim` · `/release` | eligible | take / hand back |
| `POST /api/tasks/:id/complete` `{output: {outcome, comment?}}` | eligible / claimer | finish the task; the process moves on |

### Process: `document-amendment` — change to a filed document

1. A user with `verify.edit` starts it with `{documentId, expectedVersion, reason, changes}`.
   The precheck (edrms) rejects a stale version, unknown fields or a change that changes
   nothing, and stores a before/after **preview** for the approver. One open request per document.
2. **Approve** task for `verify.file`, **excluding the requester** (four-eyes); outcomes
   `approved` / `rejected` (a rejection needs a comment); due in 48 h.
3. Approved → bpm calls edrms, which creates the new major version sealed with requester and
   approver. If the record changed meanwhile, edrms answers 409, the instance goes to `error`,
   and it can be cancelled (or retried once resolved).

### Process: `audit-finding` — an auditor's finding (API-659)

1. Started by the audit service when an auditor raises a finding on a land record version or a
   document version (`POST /api/audit/findings`).
2. Two tasks at once, outcome `acknowledged`: one for the records officers (role `rec`) and one for
   the registrars (role `sup`), each showing the finding, who raised it and the record or document;
   due in 5 days. When both have acknowledged, the process ends.
3. The finding itself stays open in the audit service until a newer reviewed version resolves it or
   an auditor answers and closes it (resolved by agreement, or raised by mistake); then the audit
   service withdraws this process if it is still open. Design: [`services/audit/README.md`](services/audit/README.md) §5.

### Process: `audit-rereview` — changed since review (API-680)

1. Started by the audit service, once per item, when a land record version or a document version in
   it no longer matches the blockchain: the land record changed since it was reviewed and submitted,
   so it cannot be audited as true.
2. Two tasks at once, outcome `acknowledged`, titled "Re-review: changed since review, …": one for the
   records officers (role `rec`) and one for the registrars (role `sup`); due in 5 days.
3. The records office then opens a new draft, corrects what changed and submits it for review. The
   audit cannot be signed off until a version committed after the change was found matches.
   Design: [`services/audit/README.md`](services/audit/README.md) §5.

### Engine additions over cportal-be

Assignment by permission (role permissions are editable), `exclude` rules (four-eyes),
declared `outcomes` and comment rules, due dates, a `precheck` before an instance exists, start
permissions per definition, JSON-schema validated variables, one open instance per business
key, `cancel` and `retry`, and a failed step parks its token instead of losing its place.

## Intake & extraction (via gateway, `/api/intake/...`)

```
upload ─▶ intake (staging store, job queue) ─▶ extraction worker ─▶ Gemini (PDF in, JSON out)
                                                  │ normalise + format checks + evidence checks
                                                  │ cross-checks against edrms (duplicate, prior title, chain, SG area)
                                                  │ weak result → re-read by the escalation model; disagreements flagged
                     review (field by field) ◀────┘
                     file ─▶ edrms v1.0, sealed, with the extraction's provenance
```

- **Extracted values are proposals.** They live in intake next to the reviewer's decision
  (`extracted`, `value`, `status` pending/accepted/edited, `evidence` page + quote, `checks`,
  `flag` ok/check/conflict/missing, `alt` from the other model). Only reviewed values are filed.
- **One schema per document type** (`src/doc-types.js`) generates the prompt, the JSON schema
  Gemini answers in, the validators and the review labels.
- **The model reads; the code checks.** Model self-confidence is not used. Flags come from format
  checks (11-digit IDs, deed-number pattern, dates in English/Afrikaans/German, m²/ha), from
  checking that each value's quoted evidence is really on the cited page, and from EDRMS
  cross-checks. Errors (bad ID length, duplicate instrument) block filing until corrected.
- **Cost control:** every model call is stored with tokens and cost (`src/extraction/pricing.js`:
  Gemini prices as of 2026-09-29; Jev, any version, $0.042 per 1M input tokens with output free,
  as of 2026-10-03); the worker pauses at `EXTRACTION_MONTHLY_BUDGET_USD`; `GET /usage` reports
  Jev next to Gemini. Filed records carry the cross-check (tool, model, version, calls, fields
  filed despite a flag) in their sealed provenance.
  Defaults: `gemini-3.1-flash-lite`, medium resolution, low thinking; escalation `gemini-3.1-pro-preview`.
- **Provider** is swappable (`src/extraction/providers.js`): Gemini Developer API (`GEMINI_API_KEY`)
  or Vertex AI (`GEMINI_VERTEX=true`, project, region); `mock` needs no key and costs nothing (default).
  **Check the connection** with the service's `.env`, no services or database involved:
  `cd services/intake && node scripts/gemini-check.mjs --ping` (free), or without `--ping` to read
  the testers' sample PDFs and compare every field with the expected values (about $0.02;
  `--file scan.pdf` for any document, `--escalate`, `--model`; see the script's header).
- **Jev** (TypeSafe, `src/extraction/jev.js`) can judge what Gemini read (epic API-618). Off by
  default: `JEV_ENABLED=true` with `TYPESAFE_API_KEY` (or `JEV_PROVIDER=fake`: fixed answers,
  nothing sent); `JEV_MODEL` (`jev-latest`), `JEV_TIMEOUT_MS` (5000), thresholds `JEV_FLAG_AT`
  (0.8) and `JEV_ESCALATE_AT` (0.9), measured on the sample documents with
  `node scripts/jev-check.mjs` (API-621; check again on real documents). Enabled without a key, or when Jev
  fails or is slow, documents are handled exactly as without Jev. Jev runs in the US: real deed
  text needs data-protection approval first.
  What it does (`src/extraction/crosscheck.js`): cross-checks each reading's fields against the
  transcription (warning from `JEV_FLAG_AT`); decides the second reading (only for a format error,
  an unrecognised type, or a doubt from `JEV_ESCALATE_AT`, instead of the 30% rule); where the two
  readings disagree, picks the value the text states. Every call is stored as a `crosscheck`
  extraction. Messages on screen never name Jev or a model.
- **Page text** (API-798): the AI's transcription is kept as a file beside the scan, encrypted like
  it (`INTAKE_ENCRYPTION`), never in the database; filing sends it to edrms, which stores it
  beside the PDF under `edrms-files`. Page text read by an older version is moved into files when
  the service starts; documents filed before get it in edrms with `npm run intake:backfill-text`
  (once; it adds only what is missing).
- **Worker** runs inside the service for local work, or alone (`npm run worker -w @lrfe/intake`,
  several in parallel — Postgres `SKIP LOCKED`). Retries with backoff; non-retryable errors fail at once.

| Method & path | Permission | Purpose |
|---|---|---|
| `GET /api/intake/batches` · `POST /api/intake/batches {source}` | read / `capture.scan` | batches with status counts · open a batch (`WDH-B001`…) |
| `POST /api/intake/batches/:id/documents` (multipart `file`: PDF/PNG/JPEG ≤ 50 MB) | `capture.scan` | capture; the same file twice → 409 with the existing id |
| `GET /api/intake/documents?batchId=&status=&q=` · `GET /api/intake/documents/:id` | read | queue · document with fields, checks, transcription, model calls |
| `GET /api/intake/documents/:id/reading` | the search service | the AI's reading for indexing: fields and page text (decrypted) |
| `GET /api/intake/documents/:id/file-link` · `GET /api/intake/files/:id?exp&sig` | read / signed | the staged file for the viewer |
| `POST .../claim` · `.../release` | `verify.edit` | review lock (30 min) |
| `PUT /api/intake/documents/:id/fields/:k {value}` or `{status: accepted\|pending}` | `verify.edit` | correct (normalised and re-checked) or accept a field |
| `POST .../accept-clean` · `POST .../extract {escalate?}` | `verify.edit` | accept all clean fields · read again (optionally with the stronger model) |
| `POST .../file` · `POST .../reject {reason}` | `verify.file` | file into edrms (409 lists what blocks it) · reject |
| `GET /api/intake/usage?month=YYYY-MM` | `audit.view` or `admin.policies` | model calls, tokens and cost by model |

read = `capture.view` or `verify.view`.

### Not done yet

- Intake: TIFF input (convert to PDF/PNG first); Gemini Batch API mode for back-scanning (half
  price); Vertex AI input over 15 MB (Cloud Storage); segregation-of-duties rule "scan operators
  cannot file what they capture" at filing; review assignment and rescans through bpm.
- BPM: replacing the **file** of a filed document (needs a staged upload that the approval can
  reference); escalation of overdue tasks; a transition spanning several rows is not one DB
  transaction (conditional updates prevent double completion; a crash mid-step needs `retry`).
- EDRMS: `provenance` on v1.0 (sealed; versions without it keep their old seal). Its column is
  added at boot by an idempotent `ALTER TABLE` until real migrations exist.
- EDRMS: page thumbnails / web-sized renditions for the viewer; full-text search (the search
  service will consume `edrms.document.filed` / `.amended`); legal-hold and disposition
  workflow beyond storing the metadata.
- Email beyond invitations (e.g. password-reset emails): only invitations are emailed (identity, `MAIL_TRANSPORT`).
  In dev, `IDENTITY_EXPOSE_INVITE_LINKS=true` returns it to the admin.
- National eID sign-in and the IP allow-list: stored as policy switches, not enforced.
- Login rate limiting, TOTP replay protection, an absolute
  session lifetime, and real migrations (`DB_SYNC` / `npm run seed:identity` use `sequelize.sync()`).
