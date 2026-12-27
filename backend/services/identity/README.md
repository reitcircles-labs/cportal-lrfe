# identity service

Sign-in with MFA, sessions, users, roles, security policies and the admin access log, on port
3501. The browser reaches it through the gateway (`/api/auth`, `/api/users`, …). The API and the
design decisions are described in the [backend README](../../README.md#identity-api-via-gateway);
every endpoint with its parameters and access rule is in [docs/openapi.yaml](docs/openapi.yaml)
(`npm run docs:serve` in backend/ to browse it).

## Running

```bash
cd backend
npm run dev:identity               # or `npm run dev` for all services
npm run seed:identity              # optional: create the schema, roles and admin without starting the service
npm test -w @lrfe/identity         # no database needed
```

Settings come from `services/identity/.env` (copy `backend/.env_example`):

| Setting | Meaning |
|---|---|
| `PORT` | 3501 |
| `IDENTITY_STORE` | `postgres`, or `memory` (no database, data lost on restart) |
| `DB_CONNECTION_STRING`, `DB_SYNC` | Postgres; `DB_SYNC=true` creates the `identity` schema and tables on start |
| `JWT_SECRET` | signs access tokens; must be the same in every service |
| `BOOTSTRAP_ADMIN_NAME`, `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` | the first administrator (see below) |
| `SEED_DEMO_PASSWORD` | when set, creates the domain pack's fictitious demo users with this password (the land pack has 14) |
| `SETUP_CODE_TTL_HOURS` | how long an administrator's one-time setup code works, in hours (default 72; CB-102) |
| `SETUP_CODE_FILE` | where the setup codes given at start (first administrator, demo users) are written, mode 0600 (default `./tmp/setup-codes.txt`; CB-102) |
| `SEED_DEMO_MFA_KEY` | end-to-end tests only, refused unless `NODE_ENV=test`: the demo users are created with their authenticators set up, each secret derived from this key (`demoMfaSecret` in `src/seed.js`); those users (and only they) may also reuse an authenticator code, as the parallel tests sign them in within one 30 s step (CB-104) |
| `IDENTITY_MFA_ENCRYPTION` | `off` (default), `bao` or `fake` (tests): the users' 2FA secrets encrypted in the database, see [below](#2fa-secrets-encrypted-in-the-database); with `bao`: `BAO_ADDR`, `BAO_ROLE_ID`, `BAO_SECRET_ID_FILE`, `BAO_KEY_NAME` (default `identity-mfa`). The compose install sets `bao` |
| `COOKIE_SECURE` | `false` only while serving over plain `http://localhost` |
| `IDENTITY_INVITE_URL_BASE` | start of the link in invitation emails: the address users open the app at, e.g. `https://lr.example.com/#/invite` |
| `IDENTITY_EXPOSE_INVITE_LINKS` | dev only: also show the invitation link to the admin (needed while email is not set up) |
| `MAIL_TRANSPORT`, `MAIL_FROM`, `SMTP_*` | invitation email, see [Email](#email-invitations) |
| `LRFE_ORG_NAME`, `LRFE_ORG_SUBTITLE` | the organisation, as "name · subtitle" in invitation emails and as the authenticator app's entry; set but empty = left out; not set = the domain pack's texts (shipping: "Shipping Registry", CB-48), else "Deeds Registry · Republic of Namibia" (`orgFromEnv` and `orgDefaultsOf` in `@lrfe/common`). `LRFE_ORG_NAME` also names the default organisation when it is created, see [Organisations](#organisations) |
| `IDENTITY_OFFICES` | the offices created on an empty database: `CODE=Name;CODE=Name`; set but empty = none; not set = the domain pack's (land: Namibia's two). The containers pass `LRFE_OFFICES` |

## First sign-in

**The bootstrap administrator** (`BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD`) is created
**once**, when the service starts and the database has **no users at all**. After that the
`BOOTSTRAP_ADMIN_*` settings are ignored: changing `BOOTSTRAP_ADMIN_PASSWORD` later does **not**
change the admin's password. Use the reset command below instead.

When it creates the administrator, identity writes a **one-time setup code** for them, once, to the
file `SETUP_CODE_FILE` (default `tmp/setup-codes.txt` in its working directory; the compose install:
`/data/identity/setup-codes.txt`, read with `docker compose exec identity cat <file>`), readable only
by its user: `Setup code for <email>: XXXX-XXXX (…)`. Never on its console or in its log, which says
only where the file is. The password alone never sets up an
authenticator (CB-102): at the first sign-in the administrator enters this code at "Enter your setup
code", then scans the QR code. The seed script (`npm run seed -w @lrfe/identity`), run by hand,
prints it on its own terminal instead. Lost or expired: `reset-password --reset-mfa` (below) prints a new one.

**Demo users** are created when `SEED_DEMO_PASSWORD` is set: any of the domain pack's that don't exist yet
get that password (existing users are never changed), and each active one gets a one-time setup code,
written once to the same file as the administrator's. For example `p.hamutenya@deeds.gov.na`
(administrator), `d.garoeb@deeds.gov.na` (scan operator + reviewer), `a.mwandingi@deeds.gov.na`
(reviewer), from the land pack; the full list is in `backend/domains/land/src/identity/demo-users.js`.
They are fictitious and share one password, so
never enable them where real staff can sign in. A pack may also have **demo organisations**
(`identity.demoOrganisations`, CB-48: the shipping pack's five, from the carrier to the buyer):
with the demo users, each is created when no organisation has its code, with one office of its
code and name (type external) when no office has that code, and a demo user that names it is put
into it and its office; the others join the default organisation. Nothing is renamed on a restart.

## Offices

Every user except system administrators belongs to an office: a registry office or an external
body (e.g. the Office of the Auditor-General). Administrators manage them under **Administration →
Offices** (permission "Manage offices"):

- **Code** (2 to 5 letters, e.g. `WDH`): unique and permanent, because it will appear in batch and
  document numbers. Name, type, address and contact can be edited.
- **Suspended** offices take no new invitations, and their pending invitations cannot be resent.
  Their users and work are unchanged. Offices are never deleted.
- **Inviting** requires an active office; only system administrators can be "National" (no office).
  **Users → Manage → Change office** moves a user.

**Default offices.** When the database has no offices and `IDENTITY_OFFICES` is not set, identity
creates the domain pack's offices. The land pack's are Namibia's two deeds offices (`offices` in
`backend/domains/land/src/identity/index.js`), as listed by the Directorate of Deeds
Registration in October 2026: `WDH` Deeds Registry · Windhoek, which registers land everywhere except
Rehoboth, and `REH` Deeds Registry · Rehoboth, for Rehoboth town, constituency and the surrounding
farmland. Rehoboth's address is left blank to fill in. Once any office exists, nothing is added
again. (The Registration of Deeds in Rehoboth Act 1976 was repealed by the Deeds Registries Act 2015,
in force since April 2021; confirm with the Registrar whether the Rehoboth office remains separate.)

## Organisations

Every user and every office belongs to an organisation. An install starts with one, the **default
organisation**; a product with outside parties (carriers, banks) adds more. Administrators with the
permission "Manage organisations" add, rename, suspend and reactivate them through the API
(`/organisations`); organisations are never deleted and their code never changes.

- **Default organisation.** At every start, identity creates it when the database has none, named
  after `LRFE_ORG_NAME` (not set: the domain pack's `identity.defaultOrganisation`, "Shipping
  Registry" for shipping, else "Deeds Registry") with a code made of the name's initials (e.g.
  `DR`), and records its id in the setting `organisations.default`. Every office and user without an
  organisation is put into it, so an existing install is upgraded with its data kept. It is never
  renamed afterwards from the setting.
- **The platform operator takes no part in a record (CB-48).** The default organisation is not
  among the organisations the record service may name (`GET /organisations/active`), and its
  standing (`GET /organisations/:id/standing`) says `operator: true`.
- **New users and offices.** An invitation may name an organisation; otherwise the user joins the
  office's organisation, else the inviter's, else the default one. A new office joins the default
  organisation unless one is given. A suspended organisation takes neither. The shipping app's
  onboarding screens (CB-43) invite a person into the organisation's first active office, and
  first add one (the organisation's name, type external) when it has none, with the organisation's
  code, or, when another office has it, the first free code of the same letters (`NML` → `NMLA`).
- **Suspended** organisations: their users cannot sign in (the same refusal as a suspended account)
  and their open sessions end; the users' own accounts are not changed, so reactivating the
  organisation lets them in again. The organisation of the last active administrators cannot be
  suspended.
- **In the token (CB-20).** The access token carries the claim `org`, the user's organisation id;
  a refresh takes it again from the current user. Services read it with `organisationOf(request)`
  or `actorOf(request)` from `@lrfe/common`. Service tokens and tokens issued before CB-20 have no
  `org` and keep working until they expire.
- **Standing, for the record service (CB-34).** `GET /organisations/:id/standing` answers the
  domain pack's record service only (its service token: `land-records`, or `shipping-records` on a
  shipping install) with `{id, status, name}` and nothing else; 404 for an organisation that does
  not exist. The shipping record service asks it before a B/L goes to an organisation, and for the
  names of the organisations a B/L names, which its parties see (CB-42).
- **Active organisations, for the record service (CB-44).** `GET /organisations/active` answers
  the same service only with `{organisations: [{id, code, name}]}`, the Active organisations sorted
  by name: on a shipping install, whom a carrier's clerk may name as the shipper or consignee of a
  new B/L. The administrators' `GET /organisations` is unchanged.

## Roles and permissions from the domain pack

The platform's permissions (dashboard, capture, verification, audit, administration), its
separation-of-duty rules `sod1` and `sod4` and the system administrator role are in
`src/catalogue.js`. The product's permission groups, permissions, roles, rules, default offices and
demo users come from the `identity` section of the domain pack chosen by `LRFE_DOMAIN` (CB-3), and
its `wording.identity` names the system in the invitation email ("land records system") and may
reword the platform's entries. With the land pack the catalogue is the one installs have always had;
with the shipping pack identity has only the system administrator. Role and permission ids are
stored in databases and tokens and never change.

## Email (invitations)

When an administrator invites a user (or clicks **Resend invite**), identity emails them the
activation link. The user is created even if the email fails; the admin sees whether it was
sent and, if not, why (wrong password, server unreachable, …), and the access log records it.
The link is a one-time credential: it is never written to logs or events.

Set in `services/identity/.env`, then restart identity. At start-up identity logs whether the
mail server accepted the connection and login (`email: … accepted the connection`).

| Setting | Meaning |
|---|---|
| `MAIL_TRANSPORT` | `smtp` to send; `file` (development) to write each email as an `.eml` file into `MAIL_FILE_DIR` (default `./tmp/mail`); `none` (default) to send nothing |
| `MAIL_FROM` | sender, e.g. `"Deeds Registry <noreply@reitcircles.com>"` (quote it); must be allowed to send through the SMTP server |
| `MAIL_REPLY_TO` | optional reply address, e.g. a support mailbox |
| `SMTP_HOST`, `SMTP_PORT` | the mail server; 587 (or 2525) upgrades to TLS, 465 is TLS from the start |
| `SMTP_USER`, `SMTP_PASSWORD` | the SMTP login (keep out of the repository: `.env` is git-ignored) |
| `SMTP_REQUIRE_TLS` | `true` (default): refuse to send over an unencrypted connection. `false` only for a relay on the same machine |
| `SMTP_HELO_NAME` | the name this server introduces itself with; set it to its FQDN, `cserver.reitcircles.com` (the hostname `rc-cardano` is not one, and Google refuses the placeholder used instead) |
| `SMTP_FAMILY` | `4` to always connect over IPv4 (needed for an IP-allowlisted relay: this server also has IPv6 and would otherwise sometimes use it); empty for either |
| `IDENTITY_INVITE_URL_BASE` | the app's address as users reach it, so the link in the email works for them |

### Choosing the mail server

`reitcircles.com` already authorises **Google Workspace** and **Elastic Email** to send its mail
(its SPF record), so either delivers well without DNS changes. Nothing has to be "registered" for
the app itself; it only needs an SMTP server that accepts it. In order of preference:

| Option | Credentials in `.env` | Who sets it up |
|---|---|---|
| A. Google Workspace **SMTP relay**, allowed by this server's IP (recommended) | none | Workspace administrator, once |
| B. A Google Workspace mailbox with an **app password** | mailbox + app password | the mailbox owner |
| C. Elastic Email | SMTP user + password | Elastic Email account owner |
| D. Postfix on this server | none | server administrator (sudo) and DNS |

#### A. Google Workspace SMTP relay (recommended)

The Workspace administrator allows this server's IP address once; the app then sends without any
password, so there is nothing to leak, rotate or break when a mailbox password changes.

1. In the Google **Admin console**: **Apps → Google Workspace → Gmail → Routing → SMTP relay
   service → Configure** (or **Add another rule**):
   - **Allowed senders:** *Only addresses in my domains*
   - **Authentication:** tick *Only accept mail from the specified IP addresses*, **Add IP range**:
     `95.216.13.114` (this server, `cserver.reitcircles.com`)
   - **Encryption:** tick *Require TLS encryption*
   - **Save.** It can take up to about an hour to take effect.
2. In `services/identity/.env`:
   ```ini
   MAIL_TRANSPORT=smtp
   MAIL_FROM="Deeds Registry <noreply@reitcircles.com>"   # must be an address in the domain
   SMTP_HOST=smtp-relay.gmail.com
   SMTP_PORT=587
   SMTP_HELO_NAME=cserver.reitcircles.com   # Google refuses a greeting without a real host name
   SMTP_FAMILY=4                            # the rule lists the IPv4 address; this server also has IPv6
   # no SMTP_USER / SMTP_PASSWORD: Google recognises the server by its IP address
   ```
3. Restart identity and check its log for `email: SMTP smtp-relay.gmail.com:587 over IPv4 accepted
   the connection and login`. Then invite yourself (another address) to test.
4. Before inviting real users, set `IDENTITY_INVITE_URL_BASE` to the address they open the app at.
   The default `http://localhost:4200/#/invite` only works for someone using the app through the
   SSH tunnel (`scripts/remoteConnect.sh`).

If the server ever moves to another IP address, update the relay rule. (Instead of `SMTP_FAMILY=4`
you can also add the server's IPv6 address, `2a01:4f9:2a:d87::2`, to the rule.)

This setup was tested on 1 October 2026: the relay accepted mail from this server over IPv4.

#### B. Google Workspace mailbox with an app password

Google no longer accepts a mailbox's normal password over SMTP ("less secure apps" are switched off
for Workspace); an **app password** is a 16-character password Google generates for one mailbox.

1. Use a dedicated mailbox, e.g. `noreply@reitcircles.com` (it needs a Workspace licence), not a
   person's account.
2. Turn on **2-Step Verification** for that mailbox. The administrator must allow it: Admin console
   → **Security → Authentication → 2-step verification**.
3. Signed in as that mailbox, open **https://myaccount.google.com/apppasswords**, enter a name
   (e.g. `cportal-lrfe identity`) and click **Create**. Copy the 16 characters: Google shows them
   only once.
4. In `services/identity/.env`:
   ```ini
   MAIL_TRANSPORT=smtp
   MAIL_FROM="Deeds Registry <noreply@reitcircles.com>"   # the same mailbox
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_USER=noreply@reitcircles.com
   SMTP_PASSWORD=abcdefghijklmnop                         # the app password, without spaces
   ```
5. Restart identity and check the log line as above.

Notes: if the app-passwords page says the setting is not available, 2-Step Verification is off or
the administrator does not allow app passwords. **Changing the mailbox's password revokes its app
passwords**: email then stops (the admin sees "refused the SMTP username or password") until a new
one is created.

#### C. Elastic Email

`SMTP_HOST=smtp.elasticemail.com`, `SMTP_PORT=2525`, `SMTP_USER` and `SMTP_PASSWORD` from the
account's SMTP settings, `MAIL_FROM` a verified sender address.

#### D. Postfix on this server

Possible, but needs a server administrator: start Postfix (installed, stopped), set the server's
reverse DNS to `cserver.reitcircles.com` (Hetzner console; it is the generic
`static.114.13.216.95.clients.your-server.de` today), add the server's IP to the `reitcircles.com`
SPF record and set up DKIM signing; otherwise mail lands in spam. Then `SMTP_HOST=127.0.0.1`,
`SMTP_PORT=25`, `SMTP_REQUIRE_TLS=false`, no user.

### Checking and troubleshooting

| What the admin or the log shows | Meaning and fix |
|---|---|
| `email: … accepted the connection and login` (identity log at start-up) | Working |
| `email: not configured (MAIL_TRANSPORT=none)` | Set `MAIL_TRANSPORT=smtp` and the settings above |
| "refused the SMTP username or password" | Wrong user or app password, or the app password was revoked (B); with the relay (A) leave `SMTP_USER` empty |
| "could not be reached" | Wrong `SMTP_HOST`/`SMTP_PORT`, or outbound mail ports blocked |
| "refused this server's greeting (421 at EHLO)" | The server introduced itself without a real host name: set `SMTP_HELO_NAME` to the FQDN |
| "refused the address: 550-5.7.1 Invalid credentials for relay [address]" with the relay (A) | The relay does not recognise the address the server connected from: set `SMTP_FAMILY=4` (or add the IPv6 address to the rule), check the IP in the rule, or wait up to an hour after changing it |
| "does not offer an encrypted connection (STARTTLS)" | Wrong port or host; use 587 or 465 |
| "refused the address" / "refused the message" | The sender in `MAIL_FROM` is not allowed (relay: must be in your domain; mailbox: must be that mailbox), or the relay rule does not list this server's IP |
| The email arrives, but the link does not open | `IDENTITY_INVITE_URL_BASE` is not the address users reach the app at |

A user who did not get the email: fix the setting, restart identity, then **Users → the user →
Resend invite** (earlier links stop working).

Development without a mail server: `MAIL_TRANSPORT=file` and open the `.eml` files from `tmp/mail`.

## Serving the app over HTTPS (nginx)

Users need the app at a real `https://` address: invitation emails link to it
(`IDENTITY_INVITE_URL_BASE`), and Gmail drops invitations whose link points to `localhost`
(tested 1 October 2026). [`scripts/nginx-cportal-lrfe.conf`](scripts/nginx-cportal-lrfe.conf)
serves the app at **https://cserver.reitcircles.com** (port 443):

- the built Angular app from `/var/www/cportal-lrfe`;
- everything under `/api/` passed to the gateway on `127.0.0.1:3500`; the backend services stay
  on `127.0.0.1` and are not reachable from outside;
- the existing Let's Encrypt certificate for `cserver.reitcircles.com` (already used by the sites
  on ports 5070 and 5090); security headers; uploads up to 55 MB; long-term caching of build files,
  never of `index.html`.

Tested: the site file passes `nginx -t`, and served through it (on a test port with a test
certificate) the sign-in and invitation pages load and `/api` reaches the gateway.

### Installing (needs sudo)

From the repository root, with the backend running (`npm run dev` in `backend/`):

```bash
# 1. build the app and copy it where nginx serves it from
(cd angular-app && npm run build)
sudo mkdir -p /var/www/cportal-lrfe
sudo rsync -a --delete angular-app/dist/land-registry/browser/ /var/www/cportal-lrfe/

# 2. install the site and reload nginx
sudo cp backend/services/identity/scripts/nginx-cportal-lrfe.conf /etc/nginx/sites-available/cportal-lrfe
sudo ln -s /etc/nginx/sites-available/cportal-lrfe /etc/nginx/sites-enabled/cportal-lrfe
sudo nginx -t && sudo systemctl reload nginx
```

3. **Open port 443** in the server's firewall if it is closed (Hetzner Cloud firewall or `ufw`).
4. In `services/identity/.env`:
   ```ini
   IDENTITY_INVITE_URL_BASE="https://cserver.reitcircles.com/#/invite"
   COOKIE_SECURE=true          # the sign-in cookie is only sent over HTTPS
   ```
   then restart identity. With `COOKIE_SECURE=true`, developers using `http://localhost:4200`
   through the SSH tunnel can still sign in with Chrome or Firefox (they treat `localhost` as
   secure); Safari may not keep the sign-in, so use Chrome or Firefox there, or the HTTPS address.
5. **Check:**
   ```bash
   curl -sI https://cserver.reitcircles.com/ | head -1          # HTTP/2 200
   curl -s https://cserver.reitcircles.com/api/auth/me           # {"status":"Unauthorized",...}: /api reaches the backend
   ```
   then open https://cserver.reitcircles.com and sign in. Invite yourself: the link in the email
   should now open directly.

**Certificate renewal.** The site only reads the certificate files, so renewals apply after the
next `sudo systemctl reload nginx` (certbot usually does that itself). Check how renewal works with
`sudo certbot certificates`. The site file also contains a commented-out block redirecting
`http://` to `https://`; enable it only if certbot does not need port 80 itself (renewal
"standalone").

### Updating after a change to the app

```bash
(cd angular-app && npm run build)
sudo rsync -a --delete angular-app/dist/land-registry/browser/ /var/www/cportal-lrfe/
```

No nginx reload is needed. Backend changes need only the services restarted. If you change the
site file, copy it again and run `sudo nginx -t && sudo systemctl reload nginx`.

The services must keep running for the site to work: `npm run dev` in a tmux session is fine for
a test server; a production server would run them as system services (systemd) or in containers (see
`deploy/README.md`).

## Setting up MFA (the 6-digit code)

MFA is required by default (**Admin → Security policies**). Nobody generates codes for users:
each user links an authenticator app to their account once, and the app produces the codes from
then on. The password alone never links one (CB-102): it takes a second proof.

- **New users** set it up while accepting the invitation: after choosing the password, the same
  page shows the QR code (steps 2 to 4 below), and the account is active once the app's code is
  accepted.
- **Anyone else without an authenticator** (after a **Reset 2FA**, or when MFA becomes required)
  needs a **one-time setup code** from an administrator: **Users → Give setup code** (or **Reset
  2FA**), shown once to the administrator, who gives it in person or by phone, never by email. It
  works once, for `SETUP_CODE_TTL_HOURS` (default 72) hours; a new code voids the earlier one.

1. Sign in with email and password, then enter the setup code at **"Enter your setup code"**
   (capitals and the dash are optional).
2. The screen shows **"Set up your authenticator"** with a **QR code**.
3. In an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, Authy,
   1Password): **Add account → Scan a QR code**, and point the camera at the screen.
   - Signing in on the phone itself? Tap **"On this phone? Open it in the authenticator app instead"**.
   - Camera not possible? Open **"Can't scan? Type the setup key instead"**: choose **Enter a setup
     key** in the app, type (or **Copy**) the key, and choose **time-based** if asked.

   The QR code is drawn in the browser; the secret is not sent anywhere else.
4. Type the 6-digit code the app shows (it changes every 30 seconds). You are signed in.
5. Every later sign-in asks for the app's current code.

After the setup a best-effort email "A new authenticator was added to your account" goes to the
user (a mail failure never stops the sign-in), so someone who did not add it can tell an
administrator.

**Wrong codes (CB-101):** after 5 wrong codes in one sign-in the user enters the password again;
10 wrong codes within 15 minutes lock the user's code step for 15 minutes, even with the right code
("Too many wrong codes, try again in N minutes"). A successful sign-in clears the count. Wrong
codes and each lockout appear in the access log; wrong setup codes count too. The numbers are settings
(`MFA_MAX_WRONG_CODES_PER_CHALLENGE`, `MFA_LOCKOUT_WRONG_CODES`, `MFA_LOCKOUT_WINDOW_MINUTES`,
`MFA_LOCKOUT_MINUTES`); the counts are kept in memory, so restarting identity clears them.

**Lost phone:** an administrator clicks **Reset 2FA** on the user's row and confirms: the old
authenticator stops working, the user is signed out everywhere, and the administrator is shown a
one-time setup code to give them. For the only administrator, see below.

**Local development only:** MFA can be switched off under Admin → Security policies.

## 2FA secrets encrypted in the database

With `IDENTITY_MFA_ENCRYPTION=bao` (CB-124) `mfaSecret` and `pendingMfaSecret` are stored encrypted
(`src/mfa-secrets.js`): each with its own AES-256-GCM data key, wrapped by the OpenBao key
`identity-mfa`, which only identity may use; the key ring is that of the stored files
([`packages/storage`](../../packages/storage/README.md)). The stored form is
`enc:v1:<key name>:<iv>:<ciphertext and tag>:<wrapped data key>`, at most 255 characters. The user's
id is authenticated with it, so a value copied to another account is refused.

- **At start** identity waits up to a minute for the vault, then encrypts every plain secret, before
  it takes requests. Running it again changes nothing.
- **A secret that cannot be read** (the vault is away, the value was altered, is another user's, or is
  plain while encryption is on) gives 503 "Two-factor sign-in is temporarily unavailable. Try again
  later." It is not counted as a wrong code; the reason is in the log. The secret is opened before the
  limits on wrong codes are checked, so parallel guesses cannot slip under them.
- **After rotating the key** older secrets stay readable. `npm run reencrypt-mfa-secrets` (from
  `backend/`) encrypts every secret again under the newest key version, also while identity runs; it
  prints how many, or the user whose secret it could not open.
- **Switched off again**, encrypted secrets cannot be read: those users get the 503 until it is `bao`
  again or an administrator resets their 2FA.
- **Development:** `npm run bao -- --dev` makes the key and prints the settings for `.env`.
- Installing, upgrading, backups: [`deploy/README.md`](../../../deploy/README.md), parts D and F.

## The admin cannot sign in

The password in `.env` does not work (it was changed after the admin was created), or the
authenticator from the admin's first sign-in is lost. From `backend/`:

```bash
npm run reset-password -- admin@deeds.gov.na --from-env --reset-mfa
```

This sets the admin's password to `BOOTSTRAP_ADMIN_PASSWORD`, clears the old authenticator and
prints a one-time setup code. Then sign in with that password, enter the code and set up MFA as
above. If the authenticator still works and
only the password is wrong, leave out `--reset-mfa`.

## Resetting a password (and MFA) from the command line

For when nobody can sign in to do it from the admin screens, e.g. the admin's password or
authenticator is lost. Run from `backend/`:

```bash
npm run reset-password -- admin@deeds.gov.na                # asks for the new password twice (hidden)
npm run reset-password -- admin@deeds.gov.na --from-env     # uses BOOTSTRAP_ADMIN_PASSWORD from .env
npm run reset-password -- admin@deeds.gov.na --reset-mfa    # also reset the authenticator (prints a setup code)
npm run reset-password -- admin@deeds.gov.na --from-env --reset-mfa   # both: the usual admin fix
```

(From any directory: `npm run reset-password -w @lrfe/identity -- <email> [options]`. Without a
terminal, the password is read from the first line of stdin.)

It works directly on the database in `DB_CONNECTION_STRING`, so the service does not need to be
running. It:

- sets the new password (at least 12 characters, as in the app);
- ends the user's open sessions;
- with `--reset-mfa`, clears the enrolled authenticator and prints a one-time setup code (valid for
  `SETUP_CODE_TTL_HOURS`), with which the user sets up a new one at the next sign-in;
- records "Password reset" (and "MFA reset") in the access log, by "System (command line)".

It does not change the user's status or roles. It warns when the user still cannot sign in
(suspended, or invitation not yet accepted), and changes nothing for an unknown email or a short
password.

Anyone who can run this command can take over any account, so on a shared server limit who
has shell access and can read `.env`. Administrators who can sign in should use the admin
screens instead: **Users → Reset 2FA** (passwords are set by users themselves, when
they accept an invitation).

## Code

| Path | What |
|---|---|
| `src/identity.service.js` | sign-in, MFA, sessions, users, roles, policies |
| `src/routes.js` | HTTP API |
| `src/catalogue.js` | the fixed permissions, six roles and segregation-of-duties rules |
| `src/seed.js` | roles, policies, bootstrap admin, demo users (runs on every start; idempotent) |
| `src/reset-password.js`, `scripts/reset-password.js` | the reset command |
| `src/mfa-secrets.js`, `scripts/reencrypt-mfa-secrets.js` | 2FA secrets encrypted in the database (CB-124), and the command to encrypt them again |
| `src/setup-code.js` | one-time setup codes (CB-102): making, normalising, hashing, issuing, the console line |
| `src/code-guard.js` | the limits on guessing codes (CB-101) |
| `src/mailer.js` | outgoing email (SMTP / file / none) and the invitation email |
| `src/catalogue.js` | permissions, roles, duty rules, office types and the default offices |
| `scripts/nginx-cportal-lrfe.conf` | nginx site serving the app over HTTPS |
| `src/crypto.js`, `src/totp.js` | scrypt passwords, TOTP (RFC 6238) |
| `src/repo/` | Postgres (Sequelize) and in-memory stores |
