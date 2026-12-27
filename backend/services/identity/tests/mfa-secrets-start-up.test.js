import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect} from 'chai';
import {Sequelize} from 'sequelize';
import {ensureSchema} from '@lrfe/common';
import {startFakeVault} from './fake-vault.js';
import {PASSWORD} from './helpers.js';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  IDENTITY_DIR,
  runIdentityExpectingExit,
  startIdentity,
} from './identity-process.js';
import {MFA_KEY_NAME, SEALED, UNAVAILABLE_MESSAGE} from './mfa-keyrings.js';
import {SCHEMA} from '../src/repo/models.js';
import {createSequelizeRepo} from '../src/repo/sequelize.js';
import {seedIdentity} from '../src/seed.js';
import {generateSecret, totp} from '../src/totp.js';

/**
 * CB-124, identity started as the install starts it: the setting IDENTITY_MFA_ENCRYPTION
 * (bao | fake | off, off by default), the wait for the vault at start, the encryption of existing
 * secrets before the first request, and what the compose install sets.
 */

const REPO_DIR = join(IDENTITY_DIR, '..', '..', '..');
const SCAN = 'k.iipinge@deeds.gov.na';
const STEP_MS = 30_000;

/** Resolves after `ms`. */
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** POST `payload` to a started identity: {status, body}. */
async function post(identity, path, payload) {
  const res = await fetch(`${identity.url}${path}`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(payload),
  });
  return {status: res.status, body: await res.json()};
}

/** Password, then an authenticator code, on a started identity: the answer to the code. */
async function signIn(identity, email, password, code) {
  const login = await post(identity, '/auth/login', {email, password});
  expect(login.body.next, JSON.stringify(login.body)).to.equal('mfa');
  const {challenge} = login.body;
  return post(identity, '/auth/mfa', {challenge, code});
}

describe('identity at start with encrypted 2FA secrets (CB-124)', function () {
  this.timeout(90_000);
  let dir;
  let vault;
  let identity;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cb124-start-'));
    vault = await startFakeVault();
  });

  afterEach(async () => {
    await identity?.stop();
    identity = null;
    await vault.close();
    rmSync(dir, {recursive: true, force: true});
  });

  /** Identity's settings for the fake vault; `secretId` is what its login file holds. */
  function vaultSettings(secretId = vault.secretId) {
    const file = join(dir, 'secret-id');
    writeFileSync(file, secretId);
    return {
      ...vault.settings,
      BAO_SECRET_ID_FILE: file,
      SETUP_CODE_FILE: join(dir, 'setup-codes.txt'),
    };
  }

  /** The setup-code step of the first administrator, with the code identity wrote at start. */
  async function administratorSetupStep() {
    const [, setupCode] = /: ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(
      readFileSync(join(dir, 'setup-codes.txt'), 'utf8'),
    );
    const login = await post(identity, '/auth/login', {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    const {challenge} = login.body;
    return post(identity, '/auth/setup-code', {challenge, setupCode});
  }

  describe('design, setting: IDENTITY_MFA_ENCRYPTION', () => {
    it('a value that is not bao, fake or off stops identity at start, naming the setting', async () => {
      const run = await runIdentityExpectingExit({
        IDENTITY_MFA_ENCRYPTION: 'yes',
      });
      expect(run.listened).to.equal(false);
      expect(run.output).to.include('IDENTITY_MFA_ENCRYPTION');
    });

    it('bao without the address of the vault stops identity at start', async () => {
      const run = await runIdentityExpectingExit({
        IDENTITY_MFA_ENCRYPTION: 'bao',
      });
      expect(run.listened).to.equal(false);
      expect(run.output).to.include('BAO_ADDR');
    });

    for (const setting of ['off', undefined]) {
      it(`(already passes) ${setting ?? 'not set'}: identity starts and asks no vault`, async () => {
        identity = await startIdentity({
          ...vaultSettings(),
          IDENTITY_MFA_ENCRYPTION: setting,
        });
        expect((await administratorSetupStep()).status).to.equal(200);
        expect(vault.state.calls).to.deep.equal([]);
      });
    }

    it('(already passes) fake: the first administrator sets up an authenticator and signs in', async () => {
      identity = await startIdentity({
        SETUP_CODE_FILE: join(dir, 'setup-codes.txt'),
        IDENTITY_MFA_ENCRYPTION: 'fake',
      });
      const step = await administratorSetupStep();
      expect(step.status, JSON.stringify(step.body)).to.equal(200);
      const {challenge, secret} = step.body;
      const code = totp(secret);
      const res = await post(identity, '/auth/mfa', {challenge, code});
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
    });
  });

  describe('design, key vault: identity waits for it at start and uses only its own key', () => {
    it('while the vault is sealed identity takes no requests; it comes up once the vault is unsealed', async () => {
      vault.state.sealed = true;
      let up = false;
      const starting = startIdentity(vaultSettings()).then(started => {
        up = true;
        return started;
      });
      try {
        for (let i = 0; i < 50 && !up && vault.state.calls.length === 0; i++) {
          await wait(200);
        }
        expect(vault.state.calls, 'calls to the vault').to.not.have.length(0);
        await wait(1500);
        expect(up, 'identity takes requests').to.equal(false);
      } finally {
        vault.state.sealed = false;
        identity = await starting;
      }
    });

    it('a login the vault refuses stops identity at start', async () => {
      const run = await runIdentityExpectingExit(
        vaultSettings('not-the-secret-id'),
      );
      expect(run.listened).to.equal(false);
    });

    it('it asks for data keys on identity-mfa when no key name is set', async () => {
      identity = await startIdentity(vaultSettings());
      expect((await administratorSetupStep()).status).to.equal(200);
      const keys = vault.state.calls.filter(call => call.startsWith('transit'));
      expect(keys).to.not.have.length(0);
      for (const call of keys) {
        expect(call.split('/').at(-1)).to.equal(MFA_KEY_NAME);
      }
    });

    it('a vault sealed while identity runs: 503 with the plain message, then the same setup code works', async () => {
      identity = await startIdentity(vaultSettings());
      vault.state.sealed = true;
      const refused = await administratorSetupStep();
      expect(refused.status).to.equal(503);
      expect(refused.body.message).to.equal(UNAVAILABLE_MESSAGE);
      expect(refused.body).to.not.have.property('secret');
      vault.state.sealed = false;
      expect((await administratorSetupStep()).status).to.equal(200);
    });
  });

  describe('design, the install: encryption on by default, the key only for identity', () => {
    const read = path => readFileSync(join(REPO_DIR, path), 'utf8');

    it('the compose install sets IDENTITY_MFA_ENCRYPTION for identity, bao by default', () => {
      const compose = read('deploy/docker-compose.yml');
      const service = /^ {2}identity:\n((?: {4}.*\n|\s*\n)+)/m.exec(compose);
      expect(service, 'identity in the compose file').to.not.equal(null);
      expect(service[1]).to.match(
        /^\s+IDENTITY_MFA_ENCRYPTION: \$\{IDENTITY_MFA_ENCRYPTION:-bao\}/m,
      );
    });

    it('the vault set-up makes the key identity-mfa and allows it to identity only', () => {
      const calls = read('deploy/openbao/setup.sh')
        .split(/^(?=\s*prepare )/m)
        .slice(1);
      const allowed = calls.filter(call =>
        /"transit\/[^"]*identity-mfa"/.test(call),
      );
      expect(allowed).to.have.length(1);
      expect(allowed[0]).to.match(/^prepare identity /);
    });
  });

  // Runs only with a throwaway PostgreSQL database: IDENTITY_TEST_DATABASE_URL (its identity schema
  // is dropped and made again for each test).
  const pgUrl = process.env.IDENTITY_TEST_DATABASE_URL;
  (pgUrl ? describe : describe.skip)('existing secrets, on PostgreSQL', () => {
    let sequelize;
    let repo;
    let secret;

    before(() => {
      sequelize = new Sequelize(pgUrl, {logging: false});
    });
    after(() => sequelize.close());

    /** A database of a version before CB-124, with one user's plain secret and one pending. */
    beforeEach(async () => {
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await ensureSchema(sequelize, SCHEMA);
      repo = createSequelizeRepo(sequelize);
      await repo.sync();
      await seedIdentity(repo, {demoPassword: PASSWORD});
      secret = generateSecret();
      const {id} = await repo.getUserByEmail(SCAN);
      await repo.updateUser(id, {
        mfaEnrolled: true,
        mfaSecret: secret,
        pendingMfaSecret: generateSecret(),
      });
    });

    /** Settings of an identity on that database, with the fake vault. */
    function databaseSettings() {
      return {
        ...vaultSettings(),
        IDENTITY_STORE: 'postgres',
        DB_CONNECTION_STRING: pgUrl,
        DB_SYNC: 'true',
      };
    }

    it('are encrypted once identity answers; the user signs in with the same app, also after a restart', async () => {
      identity = await startIdentity(databaseSettings());
      const stored = await repo.getUserByEmail(SCAN);
      expect(stored.mfaSecret).to.match(SEALED);
      expect(stored.pendingMfaSecret).to.match(SEALED);
      const now = Date.now();
      const first = await signIn(identity, SCAN, PASSWORD, totp(secret, now));
      expect(first.status, JSON.stringify(first.body)).to.equal(200);

      await identity.stop();
      identity = await startIdentity(databaseSettings());
      const again = await repo.getUserByEmail(SCAN);
      expect(again.mfaSecret).to.equal(stored.mfaSecret);
      expect(again.pendingMfaSecret).to.equal(stored.pendingMfaSecret);
      // the next step's code: the first one is used up (CB-104)
      const next = totp(secret, now + STEP_MS);
      const second = await signIn(identity, SCAN, PASSWORD, next);
      expect(second.status, JSON.stringify(second.body)).to.equal(200);
    });

    it('(already passes) with the setting off they stay as they are', async () => {
      const before = await repo.getUserByEmail(SCAN);
      identity = await startIdentity({
        ...databaseSettings(),
        IDENTITY_MFA_ENCRYPTION: 'off',
      });
      const after = await repo.getUserByEmail(SCAN);
      expect(after.mfaSecret).to.equal(before.mfaSecret);
      expect(after.pendingMfaSecret).to.equal(before.pendingMfaSecret);
    });
  });
});
