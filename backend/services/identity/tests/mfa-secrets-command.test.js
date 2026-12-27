import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect} from 'chai';
import {Sequelize} from 'sequelize';
import {ensureSchema} from '@lrfe/common';
import {createBaoKeyring} from '@lrfe/storage';
import {
  createMfaSecrets,
  encryptStoredMfaSecrets,
  reencryptMfaSecrets,
} from '../src/mfa-secrets.js';
import {createMemoryRepo} from '../src/repo/memory.js';
import {SCHEMA} from '../src/repo/models.js';
import {createSequelizeRepo} from '../src/repo/sequelize.js';
import {demoMfaSecret, seedIdentity} from '../src/seed.js';
import {generateSecret} from '../src/totp.js';
import {startFakeVault} from './fake-vault.js';
import {IDENTITY_DIR} from './identity-process.js';
import {SEALED, createControlledKeyring, flipped} from './mfa-keyrings.js';

/**
 * CB-124, the server command that encrypts every 2FA secret again (scripts/reencrypt-mfa-secrets.js):
 * what it prints and changes, and that a secret it cannot open is named, so an administrator can
 * reset that user's 2FA and run it again. Also, on PostgreSQL, the seeded secrets: each is encrypted
 * for the id its user really gets.
 */

/**
 * Runs the command with `settings` as its only settings, from an empty directory.
 * @param {string} cwd
 * @param {!Object<string, string>} settings
 * @return {!Promise<{code: number, output: string}>}
 */
function runCommand(cwd, settings) {
  const script = join(IDENTITY_DIR, 'scripts/reencrypt-mfa-secrets.js');
  const child = spawn(process.execPath, [script], {
    cwd,
    env: {PATH: process.env.PATH, ...settings},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk;
  });
  child.stderr.on('data', chunk => {
    output += chunk;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve({code, output}));
  });
}

describe('the command that encrypts every 2FA secret again (CB-124)', function () {
  this.timeout(60_000);
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb124-command-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('a secret that cannot be opened stops it, naming the user but not the secret', async () => {
    const mfaSecrets = createMfaSecrets(createControlledKeyring());
    const repo = createMemoryRepo();
    const {id} = await repo.createUser({
      name: 'A',
      email: 'a@x.na',
      mfaSecret: generateSecret(),
    });
    await encryptStoredMfaSecrets(repo, mfaSecrets);
    const damaged = flipped((await repo.getUser(id)).mfaSecret, -20);
    await repo.updateUser(id, {mfaSecret: damaged});
    const error = await reencryptMfaSecrets(repo, mfaSecrets).then(
      () => null,
      err => err,
    );
    expect(error?.statusCode).to.equal(503);
    expect(error.message).to.not.include(id);
    expect(error.cause.message).to.include(id);
    expect(error.cause.message).to.not.include(damaged);
  });

  it('with encryption off it changes nothing and says which setting it needs', async () => {
    const run = await runCommand(dir, {
      DB_CONNECTION_STRING: 'postgres://nobody@127.0.0.1:1/none',
      IDENTITY_MFA_ENCRYPTION: 'off',
    });
    expect(run.code, run.output).to.equal(1);
    expect(run.output).to.include('IDENTITY_MFA_ENCRYPTION');
  });

  // Runs only with a throwaway PostgreSQL database: IDENTITY_TEST_DATABASE_URL (its identity schema
  // is dropped and made again for each test).
  const pgUrl = process.env.IDENTITY_TEST_DATABASE_URL;
  (pgUrl ? describe : describe.skip)('on PostgreSQL', () => {
    let sequelize;
    let vault;

    before(() => {
      sequelize = new Sequelize(pgUrl, {logging: false});
    });
    after(() => sequelize.close());
    beforeEach(async () => {
      vault = await startFakeVault();
    });
    afterEach(() => vault.close());

    async function freshRepo() {
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await ensureSchema(sequelize, SCHEMA);
      const repo = createSequelizeRepo(sequelize);
      await repo.sync();
      return repo;
    }

    it('a seeded demo secret opens for the user as stored', async () => {
      const repo = await freshRepo();
      const mfaSecrets = createMfaSecrets(createControlledKeyring());
      await seedIdentity(repo, {
        demoPassword: 'a demo password for the test',
        demoMfaKey: 'a test key',
        mfaSecrets,
      });
      const enrolled = (await repo.listUsers()).filter(u => u.mfaEnrolled);
      expect(enrolled).to.not.have.length(0);
      for (const user of enrolled) {
        expect(await mfaSecrets.open(user.id, user.mfaSecret)).to.equal(
          demoMfaSecret('a test key', user.email),
        );
      }
    });

    it('encrypts the sealed secrets again and prints how many, never a secret', async () => {
      const repo = await freshRepo();
      const secretFile = join(dir, 'secret-id');
      writeFileSync(secretFile, vault.secretId);
      const settings = {
        ...vault.settings,
        BAO_SECRET_ID_FILE: secretFile,
        DB_CONNECTION_STRING: pgUrl,
      };
      const mfaSecrets = createMfaSecrets(
        createBaoKeyring({
          addr: settings.BAO_ADDR,
          roleId: settings.BAO_ROLE_ID,
          secretIdFile: secretFile,
          keyName: 'identity-mfa',
        }),
      );
      const secret = generateSecret();
      const {id} = await repo.createUser({
        name: 'A',
        email: 'a@x.na',
        mfaSecret: secret,
      });
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      const before = (await repo.getUser(id)).mfaSecret;

      const run = await runCommand(dir, settings);

      expect(run.code, run.output).to.equal(0);
      expect(run.output).to.match(/\b1 2FA secret/);
      const after = (await repo.getUser(id)).mfaSecret;
      expect(after).to.match(SEALED);
      expect(after).to.not.equal(before);
      expect(await mfaSecrets.open(id, after)).to.equal(secret);
      for (const value of [secret, before, after]) {
        expect(run.output).to.not.include(value);
      }
    });
  });
});
