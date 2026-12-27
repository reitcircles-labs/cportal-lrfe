# backend/scripts

| Script | Run with (from `backend/`) | What it does |
|---|---|---|
| `dev.js` | `npm run dev` | Starts NATS, all six services and the API docs in one terminal; the services use NATS as their event bus. Starts OpenBao first when edrms or intake encrypts with it (`EDRMS_ENCRYPTION` / `INTAKE_ENCRYPTION=bao`), or when `bao` is named |
| `nats.js` | `npm run nats` | Starts a local NATS server (port 4222, monitoring 8222, JetStream on); the first run downloads it into `backend/.tools/`, checked against the release's SHA-256 |
| `bao.js` | `npm run bao` (asks: development or production?) · `-- --dev` · `-- --prod` | Development: a local OpenBao vault on http://127.0.0.1:8200, data in `~/data/cportal-lrfe/openbao` (outside git); the first run downloads it into `backend/.tools/`, checked against the release's SHA-256, and initialises it. Production: refuses; see [OpenBao: installation rules](#openbao-installation-rules) |
| `cardano.js` | `npm run cardano` (asks: development or production?) · `-- --dev` · `-- --stop` · `-- --dev --foreground` · `-- --prod` | Development: a local Cardano preview node and Ogmios (http://127.0.0.1:1337) for the audit service's anchoring, run in the background under a supervisor that restarts them, data in `~/data/cportal-lrfe/cardano/preview` (outside git); the first run downloads both into `backend/.tools/`, checked against SHA-256. Production: refuses; see [Cardano node: installation rules](#cardano-node-installation-rules) |
| `cardano-status.js` | `npm run cardano:status`: how the local Cardano node is doing (sync, time left, disk, warnings; `--log [n]`, `--follow`). Reads only |
| `openapi.js` | `npm run docs` · `npm run docs:check` | Generates `services/<name>/docs/openapi.yaml` · checks they are up to date |
| `docs-server.js` | `npm run docs:serve` | Swagger UI for the API docs on http://localhost:3510 |
| `scale/generate.js` · `scale/load-test.js` | `npm run scale:generate -- --documents 50000` · `npm run scale:load` | A synthetic national-size test register in a PostgreSQL test stack, and the load tests against it (API-769); see [scale/README.md](scale/README.md) |
| `remoteConnect.sh` | `./scripts/remoteConnect.sh 4200 3510` **on your laptop** | Opens the server's ports on your laptop over SSH, to test the app remotely |

## remoteConnect.sh: test the app from your laptop

The app and the services listen on the server's `localhost` only (they are not open to the
internet). This script forwards the ports you name over one SSH connection, so
`http://localhost:<port>` on your laptop reaches the same port on the server.

### One-time setup on the laptop

1. Copy `remoteConnect.sh` to your laptop (it is not run on the server) and make it runnable:
   `chmod +x remoteConnect.sh`. macOS and Linux run it as it is; on Windows use Git Bash or WSL.
2. Put your SSH key on the laptop and make it private: `chmod 600 ~/.ssh/<key>`. The script
   refuses a key that other users can read.
3. Create the config file and fill it in:
   ```bash
   ./remoteConnect.sh --setup     # creates ~/.config/remote-connect/config (private to you)
   ```
   ```ini
   REMOTE=<user>@<server address>
   SSH_PORT=<ssh port>
   SSH_KEY=~/.ssh/<key>
   HOST_KEY=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPZ3VxFKj6iMNHAXNx1kYVkY6FswqZ6rrPfHEWIv5aBB
   ```
   Ask the server's administrator for `REMOTE`, `SSH_PORT` and your key; they are deliberately
   not in the repository. `HOST_KEY` above is the server's public host key. Its fingerprint is
   `SHA256:WCoYtQqsLIliPwfNolgul92sDCcuSgsJyC8zO6FMAH8` (ED25519); the administrator can confirm it
   with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server.

### Each time

1. **On the server**, start what you want to reach:
   ```bash
   cd backend && npm run dev                 # NATS + services + API docs (4222, 3500–3504, 3510)
   cd angular-app && npx ng serve            # the app (4200)
   ```
2. **On the laptop**, connect and keep the window open:
   ```bash
   ./remoteConnect.sh 4200 3510
   ```
   It prints the URLs to open, e.g. http://localhost:4200 (the app) and http://localhost:3510
   (the API docs). **Ctrl+C** disconnects.

### Which ports

| Port | What | Forward it when |
|---|---|---|
| **4200** | the app (`ng serve`) | always: this alone runs the app, since `ng serve` passes `/api` to the gateway on the server |
| 3510 | API docs (Swagger UI) | you want to browse or try the API |
| 3500 | gateway | you call the API directly (curl, Postman) |
| 3501–3504 | identity, edrms, bpm, intake | debugging one service directly |

### Options

```bash
./remoteConnect.sh 4200 3510              # several ports at once
./remoteConnect.sh 8080:4200              # LAPTOP_PORT:SERVER_PORT, when 4200 is already used on the laptop
SSH_KEY=~/keys/other ./remoteConnect.sh 4200             # override a config value for one run
DRY_RUN=1 ./remoteConnect.sh 4200 3510    # print the ssh command, do not connect
```

`REMOTE`, `SSH_PORT`, `SSH_KEY` and `HOST_KEY` set in the environment override the config file.
The config is only read as `KEY=VALUE` lines, never run as a script.

### What the script does to keep the connection safe

- **Forwards are bound to `127.0.0.1` on the laptop**, so nobody else on the same Wi-Fi or office
  network can use them, whatever the laptop's own ssh settings say (`GatewayPorts`).
- **They reach only the server's `127.0.0.1`**, i.e. the local services, not other machines.
- **The server's host key is pinned.** A first connection is not trusted blindly, and a changed
  key stops the connection (`Host key verification failed`) instead of being accepted.
- **Only the configured key is offered** (`IdentitiesOnly`); your ssh agent and X11 are not
  forwarded to the server.
- It refuses a key readable by other users, laptop ports below 1024 (which would need root),
  running as root, and server addresses containing unexpected characters.

### When it does not work

| Symptom | Cause and fix |
|---|---|
| `bind [127.0.0.1]:4200: Address already in use` and the script stops | That port is in use on the laptop (often a local `ng serve`). Stop it, or use another laptop port: `./remoteConnect.sh 8080:4200` |
| `No server configured` | Run `./remoteConnect.sh --setup` and fill in the config file |
| `SSH key not found` / `can be read by other users` | Check `SSH_KEY` in the config; `chmod 600` the key |
| `No HOST_KEY configured` | Add the `HOST_KEY` line from the setup above |
| **`Host key verification failed`** / `host key … has changed` | **Stop. Do not remove or replace the key**, even if ssh suggests it: either the server was reinstalled or someone is intercepting the connection. Ask the administrator for the current host key fingerprint and compare. |
| `Permission denied (publickey)` | Wrong key, or it is not authorised on the server |
| The page does not load, or "connection refused" in the ssh window | Nothing is running on that port on the server: start it (step 1) |
| The app loads but sign-in fails | The backend is not running on the server: `cd backend && npm run dev` |
| The connection drops after a while | The script notices within about a minute and exits; run it again |

The sign-in cookie works because the browser sees `http://localhost`, as in local development.
Use the app at `localhost`, not at the server's address.

## OpenBao: installation rules

OpenBao (the open-source fork of HashiCorp Vault) is the project's secrets vault: it will hold the
services' secrets and the keys that encrypt stored documents. These rules decide **who may run it,
where its data lives and how it is backed up**. `bao.js` installs it for development only; a
production installation is done by an administrator, following the production rules below.

### Development: `npm run bao -- --dev`

| What | Where / how |
|---|---|
| Program | OpenBao 2.7.1, downloaded on the first run into `backend/.tools/openbao-2.7.1/` (git-ignored), checked against the release's SHA-256 checksums |
| Runs as | Your own user. Fine for development only |
| Address | `http://127.0.0.1:8200` (`BAO_PORT` for another port), no TLS: reachable from this server only |
| Data | Integrated Raft storage in `~/data/cportal-lrfe/openbao` (`BAO_DATA_DIR`), outside git, folder `0700`, files `0600` |
| Unseal key and root token | `dev-init.json` in the data folder, written on the first start and used to unseal on later starts. **Development only:** never copy it elsewhere, never use this setup for real secrets |

Using the command line while it runs:

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN=$(node -p "require(process.env.HOME + '/data/cportal-lrfe/openbao/dev-init.json').rootToken")
.tools/openbao-2.7.1/bao status
```

Ctrl+C stops it. To start over on a development system, stop it and delete the data folder.

**With `npm run dev`:** once a service's `.env` has `IDENTITY_MFA_ENCRYPTION=bao`, `EDRMS_ENCRYPTION=bao` or
`INTAKE_ENCRYPTION=bao` (with the settings `bao.js` prints), `npm run dev` starts OpenBao first,
prefixed `bao │`, and stops it with the rest. An OpenBao already running on port 8200 (e.g. started
with `npm run bao -- --dev`) is used instead. Without any service on `bao`, OpenBao is not started.

**Startup check:** a service on `bao` logs in and requests one data key before it starts. While
the vault is starting or sealed it waits up to a minute, then exits with "OpenBao at … is sealed or
unreachable"; a wrong role or secret ID, or a key its policy does not allow, stops it at once
("startup check failed"). If the vault fails later, the service answers "The document store is
temporarily unavailable" (503) until it is back, and the intake reader pauses.

### Memory locking and swap

OpenBao 2.x never locks its memory: mlock was removed in OpenBao 2.0, and the `disable_mlock`
setting is obsolete (it only logs "unknown or unsupported field"). Vault's advice for integrated
storage was `disable_mlock = true` anyway. The consequence: **on a machine with swap, key material
can be written to swap.** Acceptable for development; in production use encrypted swap or no swap.

### Production rules

`npm run bao -- --prod` refuses to install. In production:

1. **Never run OpenBao as the same user as the portal.** Anything running as the same user (the
   services, a shell) could read OpenBao's data folder, configuration and process. An administrator
   creates a dedicated `openbao` user with no login shell, and runs OpenBao as a system service
   (systemd) under that user, started at boot.
2. **TLS on the listener**, with a certificate the services trust. Listen only where the services
   can reach it, never on the internet.
3. **Data folder owned by `openbao`, mode `0700`**, on an encrypted disk (LUKS). Swap encrypted or
   off (see above).
4. **Unseal keys split among named people** (Shamir, e.g. 5 shares, any 3 unseal), each kept by a
   different person, or automatic unsealing by a hardware security module (PKCS#11). Unseal keys are
   **never** stored with the data, the configuration or the backups. Write down who holds them and
   what to do after a restart (OpenBao starts sealed).
5. **Root token only for the initial setup**, then revoked; administrators and services get their
   own logins and policies. Turn on an audit device and keep its log with the portal's audit trail.

### Document encryption: keys, policies and AppRoles

The services encrypt stored files with keys protected by OpenBao (design:
[`packages/storage/README.md`](../packages/storage/README.md)), and identity the users' 2FA secrets
in the database. Each of these services has one transit key (KEK), one policy and one AppRole:

| Service | Transit key (KEK) | Policy allows | AppRole |
|---|---|---|---|
| identity (2FA secrets, CB-124) | `identity-mfa` | `transit/datakey/plaintext/identity-mfa`, `transit/decrypt/identity-mfa` | `identity` |
| edrms | `edrms-files` | `transit/datakey/plaintext/edrms-files`, `transit/decrypt/edrms-files` | `edrms` |
| intake | `intake-files` | `transit/datakey/plaintext/intake-files`, `transit/decrypt/intake-files` | `intake` |

**Development:** every `npm run bao -- --dev` checks and, where missing, creates all of this:
transit engine, keys (`aes256-gcm96`, not exportable), policies, AppRole login, roles (tokens 1 h,
at most 24 h, usable from 127.0.0.1 only). It keeps each service's role ID and secret ID in
`~/data/cportal-lrfe/openbao/approle/` (this user only; a secret ID is reused while it still logs
in) and prints the settings to copy into `services/identity/.env`, `services/edrms/.env` and
`services/intake/.env` (`IDENTITY_MFA_ENCRYPTION=bao` / `EDRMS_ENCRYPTION=bao` /
`INTAKE_ENCRYPTION=bao`, `BAO_ADDR`, `BAO_ROLE_ID`, `BAO_SECRET_ID_FILE`, `BAO_KEY_NAME`).

**Production:**

1. **An administrator creates them**, with their own login and an admin policy, never with the root
   token and never from a service. The same names and policies as above; keys never exportable.
2. **Bind each role to its service's server:** `secret_id_bound_cidrs` and `token_bound_cidrs` set
   to that server's address, so a stolen secret ID is useless elsewhere.
3. **Deliver the secret ID safely:** a file owned by the service's user, mode `0600`, outside the
   repository (`BAO_SECRET_ID_FILE`), or a one-time response-wrapped token that the service unwraps.
   Give secret IDs a lifetime (`secret_id_ttl`) and rotate them; the role ID can sit in the
   service's configuration.
4. **Rotation by a separate key-admin role**, which may rotate keys and re-wrap stored keys but
   **not decrypt**, so it never sees a data key:
   ```hcl
   # policy "key-admin"
   path "transit/keys/+/rotate" { capabilities = ["update"] }
   path "transit/rewrap/+"      { capabilities = ["update"] }
   path "transit/keys/+"        { capabilities = ["read"] }
   ```
   Rotating a KEK leaves files as they are; `rewrap` updates the wrapped keys in the services'
   databases (see the storage README, section 3).
5. **Never share a key or a role between services:** each could then open the other's files.

### Storage: why not the portal's PostgreSQL

OpenBao keeps its data in **integrated Raft storage on its own disk**, as OpenBao recommends: no
extra software, and OpenBao encrypts everything before writing it. OpenBao can also store its data
in PostgreSQL, but **not in the portal's database**: if that database fails, the vault fails with
it and nothing can be decrypted, not even from backups; and the portal's database administrators
would control the vault's storage (they could delete it, making every document unreadable). If
PostgreSQL is ever wanted, it must be a separate cluster with its own backups.

### Backups

| Do | Do not |
|---|---|
| `bao operator raft snapshot save <file>`: a consistent snapshot, taken while OpenBao runs | `tar.gz` of the live data folder: the database files are open and changing; the copy may not restore |
| Run it from cron with a token that may only take snapshots; check it with `bao operator raft snapshot inspect` | Keep the only copy on the same server |
| Copy snapshots off-site, ideally to storage that cannot be overwritten; keep a history (e.g. 30 daily, 12 monthly, 7 yearly) | Keep the unseal keys next to the snapshots: a snapshot with its unseal keys gives access to everything |
| Back up the configuration file and TLS certificates with the server's configuration | |
| **Restore drill**, e.g. monthly: restore the latest snapshot into a throwaway OpenBao (`bao operator raft snapshot restore <file>`), unseal it, decrypt a sample document | Assume a backup works before it has been restored |

```bash
# cron, e.g. 15 2 * * *  (production: runs as the openbao user, with TLS)
f=/var/backups/openbao/bao-$(date +%F).snap
bao operator raft snapshot save "$f" && bao operator raft snapshot inspect "$f" >/dev/null
```

### One node, and moving to three

`bao.js` runs a single node: no high availability. If OpenBao or its server is down, no document
can be stored or opened, and if the server is lost, only the off-site snapshots remain. Production
should run three OpenBao nodes (ideally across two sites); Raft lets nodes join the existing
cluster (`bao operator raft join`), so a single node can grow without starting over.

References: [OpenBao storage](https://openbao.org/docs/configuration/storage/),
[integrated storage (Raft)](https://openbao.org/docs/configuration/storage/raft/),
[mlock removal](https://openbao.org/docs/rfcs/mlock-removal).

## Cardano node: installation rules

The audit service anchors the root of its Merkle tree on Cardano (design:
[`services/audit/README.md`](../services/audit/README.md) §3). With `CARDANO_PROVIDER=ogmios` it
talks to a Cardano node through Ogmios; with `blockfrost` it uses Blockfrost's hosted API instead
and needs no node. This section is about the own node.

### Development: `npm run cardano -- --dev`

| What | Where / how |
|---|---|
| Programs | `cardano-node` 11.0.1 (with `cardano-cli`) and Ogmios 7.0.0, the pair Ogmios is tested with; downloaded on the first run into `backend/.tools/` (git-ignored). The node is checked against the release's SHA-256 sums, Ogmios against the SHA-256 pinned in `cardano.js` (Ogmios publishes none) |
| Runs as | Your own user. Fine for development only |
| Network | `preview` (`CARDANO_NETWORK=preprod` for the other test network); mainnet is refused |
| Node | A client only (`DiffusionMode: InitiatorOnly`, set in its configuration): it connects out to its peers and runs no server, so nothing on the internet can connect to it. The script also removes the metrics servers (Prometheus, EKG) from the copied configuration's tracing, so the node opens no port at all. Binding it to 127.0.0.1 is not possible: its outgoing connections would use that address too |
| Ogmios | http://127.0.0.1:1337 (`OGMIOS_PORT`), reachable from this server only |
| Data | `~/data/cportal-lrfe/cardano/preview` (`CARDANO_DATA_DIR`), folder `0700`: `db/` (the chain), `node.socket`, `config/` (the network's configuration, copied once from the release), `node.log`, `ogmios.log`, `supervisor.log`, `supervisor.json` (the running supervisor: pid, since, restarts) |
| In the background | `npm run cardano -- --dev` starts a supervisor detached from the terminal (its own session, like `nohup`/`setsid`) and returns; closing the terminal or the SSH session, or stopping `npm run dev`, leaves the node running. A second start says it already runs. `--foreground` runs the same supervisor in the terminal instead (Ctrl+C stops), for debugging |
| Restarts | The supervisor starts cardano-node again when it exits by itself (after 5 s, then 10 s, 20 s … up to 5 min; back to 5 s after a run of 10 minutes), and when it has had no new block for 10 minutes while Ogmios is connected (`CARDANO_STALL_MINUTES`): a hung node, or one that lost all its peers. It is stopped cleanly first, and by force only if it does not stop within 2 minutes. Ogmios is started again when it exits, or when it has been disconnected from the node (or not answering) for 3 minutes. Each restart is in `supervisor.log` and counted in `npm run cardano:status`. Losing single peers needs no restart: the node finds others by itself |
| Stop | `npm run cardano -- --stop`: the node shuts down cleanly (usually seconds, at most a few minutes), so the next start needs no check of its stored chain |
| Sync | From the start of the chain; progress is written every 30 seconds to `supervisor.log` ("syncing 42.13% (slot …)", then "in sync"). `npm run cardano:status` shows the supervisor, the sync, speed, time left, disk and recent warnings at any time; `-- --log 50` adds the node's last log lines, `-- --follow` follows its log |
| Restart after an unclean stop | When the node was killed (its process killed, the machine restarted, or before API-677 its terminal closed) rather than stopped cleanly, it first checks every chunk of its stored chain (preview: about 26,000 chunks, growing; it can take half an hour), may then replay the ledger, and only then opens its socket; Ogmios starts and syncing resumes from where it was. `npm run cardano:status` shows the phase, its progress and the time left ("the node is checking its stored chain: 48%, about 5 min left"), and `-- --follow` prints it once per percent. Stop it with `--stop` to avoid the check |

The first sync downloads the whole preview chain. On this server (8 cores, 31 GB of RAM) it took
**10 h 49 min** (10 October 2026, 10:10 to 20:59 UTC, from slot 0 to the tip at slot 125,009,920:
measured from `node.log`), and the data folder holds **16 GB** (the chain in `db/`; two days later
`node.log` is 56 MB and `ogmios.log` 8 MB: neither is rotated, so watch them). Preview grows, so a
new sync takes longer. Later starts continue where it stopped. To start over, stop it and delete
the data folder. The supervisor does not start on boot: after a restart of
the machine, run `npm run cardano -- --dev` again (production runs it as a system service, below).

**With `npm run dev`:** once the audit service's `.env` has `CARDANO_PROVIDER=ogmios`, `npm run dev`
starts the node and Ogmios too, in the background as above (a line prefixed `cardano │` says so);
Ctrl+C on `npm run dev` leaves them running. If they already run, or Ogmios already answers on its
port (a node started separately), that one is used. `npm run dev -- cardano …` starts it explicitly.

### Production rules

1. **Not as the portal's user:** an administrator runs `cardano-node` and Ogmios as a dedicated
   `cardano` user, as system services that start on boot and restart on failure.
2. **Mainnet needs real resources:** about 24 GB of RAM (in-memory ledger; about 8 GB with the
   on-disk ledger) and 300 GB or more of disk, growing (Cardano developer documentation, 2026), and
   about 1 GB of network traffic an hour.
3. **Still a client only:** `DiffusionMode: InitiatorOnly`, no inbound port opened in the firewall;
   Ogmios on 127.0.0.1 or a private network only, never public.
4. **Upgrades follow the tested pair:** upgrade the node and Ogmios together, to versions Ogmios
   names as tested; a hard fork needs the node upgraded before it.
5. **Monitor it:** the audit service reports when Ogmios is unreachable or the node is not in sync;
   alert on it, as on a failed anchoring.
6. **Backups:** the chain database can always be downloaded again (or restored from a Mithril
   snapshot); nothing in it is unique to the portal. The anchoring wallet's key is in OpenBao, not
   here.

Or use `CARDANO_PROVIDER=blockfrost` and run no node at all.

