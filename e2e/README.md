# End-to-end tests

The web app and the backend together, driven in a real browser by [Playwright](https://playwright.dev).
Each run starts its own stack, everything in memory, so it always begins from the same known state
and never touches a real database, bucket, AI or mail server.

## Running

First time only:

```bash
cd e2e
npm install
npm run install-browser     # downloads Playwright's Chromium (see "Ubuntu 20.04" below)
```

Then:

```bash
npm test                    # starts the stack, runs every test, stops the stack (about two minutes)
npm run test:postgres       # the same on PostgreSQL instead of memory (see "On PostgreSQL")
npm run test:shipping       # the shipping product's backend, API only (see "The shipping run")
npm run report              # opens the HTML report of the last run
npx playwright test tests/sign-in.spec.ts       # one file
npx playwright test -g "rev \(a.mwandingi\)"    # tests whose title matches
```

**Following a run** (API-813): every run writes `e2e/.progress/progress.log` as it goes: when the
stack is up, one line per finished test (`ok`, `FAILED` with the first line of its error, `skip`),
errors outside the tests (a stack that does not start) and the totals at the end. Watch it from
another terminal with `tail -f e2e/.progress/progress.log`. Each run starts it afresh;
`E2E_PROGRESS_FILE` writes it elsewhere. A run's whole output can go next to it:
`npm test > .progress/full.log 2>&1`. A `--reporter` option replaces the progress file, so leave it
out.

A failing test keeps a screenshot, a video and a **trace** under `test-results/`. The trace is a
step-by-step recording of the page, the network and the console:
`npx playwright show-trace test-results/<test>/trace.zip` (or open it from the report).

**Ports.** The test stack uses 3600 (gateway), 3601–3604 (identity, edrms, bpm, intake), 3605
(NATS), 3609 (land-records), 3610 (audit) and 4300 (the web app), so it runs next to `npm run dev` (3500–3506, 4200). If a test port is busy the run
stops instead of testing whatever is there. Other ports: `E2E_API_PORT=3700 E2E_WEB_PORT=4400 npm test`.

**Keeping the stack up** between runs (faster while writing tests):

```bash
node stack/start-backend.mjs                                         # terminal 1
cd ../angular-app && npx ng serve --port 4300 --proxy-config ../e2e/stack/proxy.e2e.mjs   # terminal 2
E2E_REUSE=1 npx playwright test                                      # terminal 3, as often as needed
```

Tests that change data then see what earlier runs left behind; restart the stack for a clean one.

## Screenshots for Jira

Tests can take named screenshots at their checkpoints, to attach to the Jira ticket they cover:

```bash
npm run evidence -- API-606            # one ticket; several: npm run evidence -- API-606 API-609
```

This runs only the tests tagged with those tickets, with screenshots on, and lists what it took:
`evidence/<ticket>/NN-<title>.png`, numbered in order, plus `manifest.json` with each title, the
test and the commit it was taken on ("+ uncommitted changes" when the tree was not clean). The folder
is gitignored and replaced on every run. Ordinary `npm test` runs take no screenshots.

In a test, tag it with its tickets and call `evidence()` (from `support/evidence.ts`) where a
screenshot shows what the step proves:

```ts
test('…', { tag: ['@API-606'] }, async ({ page }) => {
    …
    await evidence(page, 'API-606', 'Auditor: integrity of version 1.0 verified');
});
```

Scroll the element that matters into view first (`locator.scrollIntoViewIfNeeded()`); full-page
screenshots come out garbled because the app's sidebar and top bar are fixed. The screens show only
the test stack's fictitious data.

## On PostgreSQL

`npm run test:postgres` (or `E2E_DB=postgres` with any Playwright command) runs the same services on
PostgreSQL, with documents stored as files, instead of in memory. The stack creates a private,
throwaway PostgreSQL instance under `.stack/pg` with the server binaries already on the machine
(`PG_BIN`, or the newest `/usr/lib/postgresql/<version>/bin`), on port 3606, TCP only, and stops and
removes it at the end. It never touches another database on the machine. No Docker needed.

`E2E_PG_DIR=<folder>` as well keeps that database between runs, in that folder instead of
`.stack/pg`: created on the first run, reused after, never removed, with statement statistics
(`pg_stat_statements`) on. It is for the load tests and their test register
([backend/scripts/scale](../backend/scripts/scale/README.md)), not for the Playwright tests, which
expect an empty database.

`E2E_STORE_DIR=<folder>` (with `E2E_PG_DIR`; it needs the default `E2E_BAO=real`) keeps the stored
files and the OpenBao that encrypts them as well: OpenBao's data in `<folder>/bao`, the files in
`<folder>/files`, a directory encrypted by the ext4 file system (fscrypt, as the search engine's
directory of an install, [deploy/README.md](../deploy/README.md) part H) with a key wrapped by that
OpenBao. The stack creates it on the first run and unlocks it once OpenBao is up; the file system
needs the feature `encrypt` (`tune2fs -O encrypt`, once, with root). It is for the test register
with its files (API-810); `python3 backend/scripts/scale/files_dir.py --store <folder> --bao
http://127.0.0.1:3607 lock|status` locks it or says where it stands.

## Against the containers

`npm run test:docker` (or `E2E_DOCKER=1` with any Playwright command) runs the same tests against
the application in containers, as a site runs it ([deploy/README.md](../deploy/README.md)). It
builds the images from this checkout as it is (`deploy/scripts/build.sh --worktree e2e`; several
minutes the first time), starts them with `deploy/docker-compose.yml` plus
`deploy/docker-compose.e2e.yml` (the demo users, emails written to `.stack/mail`, the canned AI, the
test blockchain, a PostgreSQL that does not wait for the disk) as the compose project `lrfe-e2e`, on
the same ports, and removes the containers and their volumes at the end; their logs stay in
`.stack/containers.log` until the next run. The web app is the nginx container, the data in
PostgreSQL. `E2E_DOCKER_VERSION=<version>` tests images already built or loaded from a bundle
instead. Needs Docker with the compose plugin, and a user allowed to use it; `deploy/.env` is never
read.

## With stored files encrypted

Every run stores its files (API-795) and 2FA secrets (CB-124) encrypted, as a site does by default:

- **In memory** (`npm test`): `E2E_BAO=fake`, in-memory keys instead of OpenBao (nothing sent anywhere),
  for the edrms records, intake's scans, the extract PDFs and the 2FA secrets (`*_ENCRYPTION=fake`).
- **On PostgreSQL** (`npm run test:postgres`): `E2E_BAO=real`, a throwaway OpenBao for the run (the
  backend's `scripts/bao.js --dev` on port 3607, data in `.stack/bao`, stopped and removed with the stack):
  it creates the keys, policies and AppRoles, and identity, edrms, intake and extracts encrypt with it, each logged in
  with its own AppRole. The first run downloads OpenBao into `backend/.tools/`.
- **In containers** (`npm run test:docker`): `E2E_BAO=docker`, the compose file's OpenBao in development
  mode (in memory, unsealed, a test root token; `deploy/docker-compose.e2e.yml`), prepared by
  `openbao-setup` before the services start.

`E2E_BAO` set by hand overrides the default (`fake`, `real` or `off`; `off` stores plain files, only on
purpose).

`tests/encryption.spec.ts` (@API-640) checks it: a filed record opens as the original (its SHA-256
matches the sealed version) and passes **Check integrity**; with `real`, each service's AppRole may use
only its own key; on PostgreSQL (files in folders) and in containers (files in the services' volumes),
every stored file is ciphertext.

## With the automatic cross-check on

`E2E_JEV=fake` (with any Playwright command, also together with `E2E_DB=postgres`) switches the
intake cross-check on with the fake judge: fixed answers, nothing sent anywhere. Every document then
goes through the cross-check; the same tests must pass. Without it, the cross-check is off, as it is
by default on every system.

## In CI

`.github/workflows/tests.yml` runs the backend unit tests, the API docs check and this suite on
every pull request and push to main; nightly (01:00 UTC) and on demand it also runs the suite on
PostgreSQL. A failed run keeps the HTML report and the screenshots, videos and traces as artifacts.

## The shipping run

`npm run test:shipping` (CB-28; `E2E_DB=postgres` for PostgreSQL) starts the stack with
`E2E_DOMAIN=shipping`: every service gets `LRFE_DOMAIN=shipping`, and shipping-records runs on the
API port + 13 instead of land-records. No web app is started. `playwright.shipping.config.ts` runs
the specs in `tests-shipping/` through the gateway, one worker; they sign the shipping pack's demo
users in themselves. A land run (`npm test`) is unchanged.

## What the stack is

`stack/start-backend.mjs` starts the six services with in-memory stores, the AI replaced by its
canned answer (`EXTRACTION_PROVIDER=mock`), emails written to `.stack/mail/` and the 14 fictitious
demo users seeded (identity's `DEMO_USERS`), and a NATS server of its own as the event bus between
the services (`backend/scripts/nats.js`; the first run downloads it into `backend/.tools/`). Each service runs in an empty folder under `.stack/`,
so it does **not** read your `backend/services/<name>/.env`. Playwright also starts a second
`ng serve` on port 4300 whose proxy points at the test gateway (`stack/proxy.e2e.mjs`).

No anchoring runs: there is no blockchain. Tests that need batches on the Anchorings screens make
them up through the audit service's test-only route (`AUDIT_TEST_ANCHORINGS`, see the audit README,
section 10), after every test that expects nothing on the blockchain yet.

## What is tested

| File | What |
|---|---|
| `tests/auth.setup.ts` | Runs first: enrols every demo user's authenticator (MFA is on by default) and keeps the secrets in `.auth/totp.json` |
| `tests/sign-in.spec.ts` | Sign-in screen for each role (lands on the role's home), wrong password, wrong code, suspended and invited users, first-time authenticator setup, reload keeps the session, sign-out ends it |
| `tests/screens-by-role.spec.ts` | Each role × each screen: the menu shows exactly the allowed screens; an allowed screen opens with its title, with no server errors and no 403 from its own API calls; a forbidden one shows "Access denied" |
| `tests/api-by-role.spec.ts` | Each role × each protected endpoint, at the API: refused with 403 without the permission, let through with it; 401 without a token; service-only endpoints refuse user tokens |
| `tests/deed-workflow.spec.ts` | One deed from scan to sealed record, passed between people: the scan operator uploads it, a reviewer corrects a field, accepts the rest and files it, the records officer sees it (without audit or correction rights), the auditor checks its integrity, a reviewer requests a correction, a second reviewer approves it from the task inbox (the requester does not get the task), and the auditor checks version 2.0 |
| `tests/administration.spec.ts` | As the system administrator: add, edit, suspend and reactivate an office; invite a user who activates the account from the email (read from `.stack/mail/`) and signs in for the first time; role changes decide what the user can open; a duty conflict is flagged before and after saving; a suspended user is signed out and refused until reactivated; policies and the permission matrix are saved, take effect and are put back. Each checked in the access log. |
| `tests/edge-cases.spec.ts` | The less travelled paths: a reviewer rejects a document (the scan operator sees why); two reviewers on one document (the second can look, not change, until the first leaves); a correction rejected by the approver (reason required, record unchanged) or withdrawn by the requester; a TIFF refused at capture; the same scan captured twice; a deed already in the EDRMS flagged and refused; the service refusing to file an unreviewed document |
| `tests/land-record.spec.ts` | The land-record flow, in order on one record: the sample documents in `angular-app/docs/samples/` are filed (the reviewer types in T 4521/2019's values, as the canned AI reads every deed as T 2210/2008); the records officer creates Erf 1873 from T 2210/2008, adds the matching documents, takes the suggested owners and extent, sees the chain of title and 5/5 checks and submits it; the registrar returns it from the task inbox with a comment; the officer fixes and resubmits; the registrar approves it (version 1); the officer changes it, the registrar sees the difference and approves version 2; the history shows both versions with verified seals; a correction to T 4521/2019 (requested and approved by two reviewers) flags the record. Also: the registrar can read and comment but not edit. Then the Anchorings screens (API-698): the side menu link for a records officer, a made-up failed batch and its confirmed replacement, "Is it on the blockchain?" for Erf 1873 and its deed, one batch with Open audit for the auditor and the registrar but not the records officer, and the failed batch. Then the whole audit flow (API-615): a new registrar approves version 3, and once moved to auditing is refused its sign-off (sod2); the auditor finds Erf 1873 in the Audit list, sees the trail's chain intact from capture to commit, verifies an entry, checks each version and signs off v1–v3; after the next test batch the exported evidence pack passes the offline verifier |
| `tests/encryption.spec.ts` | Stored files encrypted: see "With stored files encrypted" |

**Sample scan.** `support/deed.ts` draws a fictitious deed of transfer as a one-page PDF in the
browser, so no binary file is kept in the repository. Its wording matches the intake service's canned
AI answer (T 2210/2008, Erf 1873, Klein Windhoek), so the reviewer's fields agree with the scan.

The roles run as one demo user per role plus the two demo users with two roles (`scan+rev`,
`rev+aud`), whose permissions are the union.

### Where the expectations come from

The matrices are not written out by hand; they are read from the application, so a change to a role,
screen or endpoint is tested without editing the tests (`support/catalogue.ts`):

| Expectation | Source |
|---|---|
| Roles, their permissions and home screens | `backend/services/identity/src/catalogue.js` |
| Users | `DEMO_USERS` in `backend/services/identity/src/seed.js` |
| Screens: path, permission, title | `angular-app/projects/land-registry/src/app/app.routes.ts` (read as text; an unreadable route fails the run) |
| Endpoints and their permission rules | `backend/services/gateway/docs/openapi.yaml`, generated from the route guards |

Because the API matrix reads the generated docs, its first test runs `npm run docs:check` and fails
if they are out of date: after changing a route, run `npm run docs` in `backend/`.

The API matrix sends only GETs with a role that is allowed (they cannot change anything) and sends
writes only with roles that must be refused, so it leaves the stack's data as it was.

## Writing tests

- Sign in with `signInAs(page, email, path)` from `support/auth.ts`: the API sign-in with the
  authenticator code, then the page opens already signed in. Sessions cannot be saved and reused
  between tests (Playwright's `storageState`): the refresh token changes on every use and the
  server ends a session whose old token comes back.
- A code is accepted once (CB-104). The seeded demo users are exempt (`SEED_DEMO_MFA_KEY`, test
  only), so `codeFor` is enough for them; a user created during a test signs in with
  `await freshCodeFor(secret)`, which gives a code not used yet and waits for the next 30 s step
  when it has to.
- Don't wait with `waitForLoadState('networkidle')`: a scan shown in the PDF viewer is a request that
  never finishes in the headless browser. Use `trackApi(page)` from `support/api-idle.ts`, which
  waits for the app's API calls only.
- A test that needs a document at a later step gets one from `support/intake.ts`:
  `readyDocument()` (read by the canned AI, waiting for review) or `filedDocument()` (in the EDRMS).
  Each gets its own deed number (`sampleDeed()`): the EDRMS files each deed once, and the canned AI
  reads the number from the file name (`deed-T4821-2008-….pdf`).
- A test that needs a fresh user (so it does not change a demo user other tests rely on) creates one
  with `createUser(adminApi, roles)` from `support/admin.ts`: invited, activated from the email and
  enrolled in MFA through the API.
- An open bug can be pinned with a test marked `test.fail(true, 'API-…: …')`: it stays green while
  the bug is there and turns red ("expected to fail, but passed") once fixed, the cue to remove the mark.
- Find elements the way a user does: `getByRole`, `getByLabel`, `getByText`. Add a `data-testid` to
  the Angular template only where that is ambiguous.
- Each test signs in again, often as the same user in the same 30-second window. That works because
  identity does not yet block a reused code (the TODO in `verifyMfa`). When it does, the tests need
  one sign-in per user and worker, shared through a fixture.

## Ubuntu 20.04

Playwright no longer ships a Chromium build for Ubuntu 20.04. `npm run install-browser` downloads the
Ubuntu 22.04 build instead (`PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu22.04-x64`), which runs on
20.04. On a newer system `npx playwright install chromium` is enough. If neither works, the official
Docker image `mcr.microsoft.com/playwright` has everything.
