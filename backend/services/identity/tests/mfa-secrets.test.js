import {expect} from 'chai';
import {AppError} from '@lrfe/common';
import {
  createMfaSecrets,
  encryptStoredMfaSecrets,
  reencryptMfaSecrets,
} from '../src/mfa-secrets.js';
import {createMemoryRepo} from '../src/repo/memory.js';
import {generateSecret} from '../src/totp.js';
import {
  MFA_KEY_NAME,
  SEALED,
  UNAVAILABLE_MESSAGE,
  createControlledKeyring,
  createVaultShapedKeyring,
  flipped,
  sealedParts,
  withParts,
} from './mfa-keyrings.js';

/**
 * CB-124, the module: 2FA secrets are stored encrypted, each with its own data key wrapped by the
 * key vault, and tied to the user. Whatever cannot be opened (the vault is away, the value was
 * altered, belongs to somebody else or was never encrypted) is refused with the same 503, never
 * taken for "no secret" or for a wrong code.
 */

const USER = '6b1f0c1e-5d0c-4b7e-9d0e-2f3a4b5c6d7e';
const OTHER_USER = '0a9b8c7d-6e5f-4a3b-8c1d-0e9f8a7b6c5d';

/**
 * Expects `promise` to be refused as "temporarily unavailable" and returns the error.
 * @param {!Promise<*>} promise
 * @param {string=} what
 * @return {!Promise<!Error>}
 */
async function expectUnavailable(promise, what = 'the call') {
  let error = null;
  try {
    await promise;
  } catch (err) {
    error = err;
  }
  expect(error, `${what}: expected a refusal`).to.be.instanceOf(AppError);
  expect(error.statusCode, what).to.equal(503);
  expect(error.message, what).to.equal(UNAVAILABLE_MESSAGE);
  return error;
}

/** Expects `promise` to be refused, whatever the error. */
async function expectRejected(promise) {
  const outcome = await promise.then(
    () => 'done',
    () => 'refused',
  );
  expect(outcome).to.equal('refused');
}

describe('2FA secrets encrypted in the database: the module (CB-124)', () => {
  describe('design, encryption: each secret sealed with its own data key', () => {
    let keyring;
    let mfaSecrets;
    beforeEach(() => {
      keyring = createControlledKeyring();
      mfaSecrets = createMfaSecrets(keyring);
    });

    it('is enabled with a key ring', () => {
      expect(mfaSecrets.enabled).to.equal(true);
    });

    it('a sealed secret opens to the same secret for the same user', async () => {
      const secret = generateSecret();
      const sealed = await mfaSecrets.seal(USER, secret);
      expect(await mfaSecrets.open(USER, sealed)).to.equal(secret);
    });

    it('a sealed secret has the agreed form and does not show the secret', async () => {
      const secret = generateSecret();
      const sealed = await mfaSecrets.seal(USER, secret);
      expect(sealed).to.match(SEALED);
      expect(sealed).to.not.include(secret);
      const {keyName, ciphertext, wrapped} = sealedParts(sealed);
      expect(keyName).to.equal(MFA_KEY_NAME);
      expect(wrapped).to.match(/^fake:v1:/);
      const bytes = Buffer.from(ciphertext, 'base64url');
      expect(bytes.toString('latin1')).to.not.include(secret);
    });

    it('the same secret sealed twice shares no data key, iv or ciphertext', async () => {
      const secret = generateSecret();
      const first = sealedParts(await mfaSecrets.seal(USER, secret));
      const second = sealedParts(await mfaSecrets.seal(USER, secret));
      expect(first.wrapped).to.not.equal(second.wrapped);
      expect(first.iv).to.not.equal(second.iv);
      expect(first.ciphertext).to.not.equal(second.ciphertext);
    });

    for (const version of [1, 99999]) {
      it(`a sealed secret fits the column's 255 characters with a wrapped key of the vault's length (key version ${version})`, async () => {
        const vaultSecrets = createMfaSecrets(
          createVaultShapedKeyring({version}),
        );
        const secret = generateSecret();
        const sealed = await vaultSecrets.seal(USER, secret);
        expect(sealed.length).to.be.at.most(255);
        expect(sealedParts(sealed).wrapped).to.match(/^vault:v\d+:/);
        expect(await vaultSecrets.open(USER, sealed)).to.equal(secret);
      });
    }

    for (const nothing of [null, undefined]) {
      it(`no stored secret (${nothing}) opens to null`, async () => {
        expect(await mfaSecrets.open(USER, nothing)).to.equal(null);
      });
    }
  });

  describe('design, tied to the user; altered and plain values refused', () => {
    let mfaSecrets;
    let sealed;
    beforeEach(async () => {
      mfaSecrets = createMfaSecrets(createControlledKeyring());
      sealed = await mfaSecrets.seal(USER, generateSecret());
    });

    it("another user's sealed secret is refused", async () => {
      await expectUnavailable(mfaSecrets.open(OTHER_USER, sealed));
    });

    it('an altered iv, ciphertext, tag, wrapped key, key name or format version is refused', async () => {
      const {iv, ciphertext, wrapped} = sealedParts(sealed);
      const altered = {
        iv: {iv: flipped(iv, 0)},
        ciphertext: {ciphertext: flipped(ciphertext, 0)},
        tag: {ciphertext: flipped(ciphertext, -1)},
        'wrapped key': {wrapped: flipped(wrapped, 'fake:v1:'.length + 20)},
        'key name': {keyName: 'edrms-files'},
        'format version': {version: 'v2'},
      };
      for (const [what, changes] of Object.entries(altered)) {
        const value = withParts(sealed, changes);
        expect(value, what).to.not.equal(sealed);
        await expectUnavailable(mfaSecrets.open(USER, value), what);
      }
    });

    it("one sealed secret's ciphertext with another's data key is refused", async () => {
      const second = await mfaSecrets.seal(USER, generateSecret());
      const mixed = withParts(sealed, {wrapped: sealedParts(second).wrapped});
      await expectUnavailable(mfaSecrets.open(USER, mixed));
    });

    it('a ciphertext cut short is refused, down to nothing', async () => {
      const bytes = Buffer.from(sealedParts(sealed).ciphertext, 'base64url');
      for (const length of [bytes.length - 1, 16, 15, 4, 0]) {
        const ciphertext = bytes.subarray(0, length).toString('base64url');
        await expectUnavailable(
          mfaSecrets.open(USER, withParts(sealed, {ciphertext})),
          `${length} bytes`,
        );
      }
    });

    it('a value with parts missing is refused', async () => {
      const pieces = sealed.split(':');
      for (let count = 1; count <= 5; count++) {
        const value = pieces.slice(0, count).join(':');
        await expectUnavailable(mfaSecrets.open(USER, value), value);
      }
    });

    it('a plain secret is refused while encryption is on', async () => {
      await expectUnavailable(mfaSecrets.open(USER, generateSecret()));
    });

    it('text that is neither a secret nor sealed is refused', async () => {
      for (const value of ['toString', '__proto__', 'enc:', 'enc:v1:::::']) {
        await expectUnavailable(mfaSecrets.open(USER, value), value);
      }
    });

    it('a secret sealed under another vault is refused', async () => {
      const elsewhere = createMfaSecrets(createControlledKeyring());
      await expectUnavailable(elsewhere.open(USER, sealed));
    });
  });

  describe('Done when 3: the key vault is unavailable', () => {
    it('opening is refused with the plain message, the cause kept', async () => {
      const keyring = createControlledKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const sealed = await mfaSecrets.seal(USER, generateSecret());
      const failure = keyring.goDown();
      const error = await expectUnavailable(mfaSecrets.open(USER, sealed));
      expect(error.cause).to.equal(failure);
    });

    it('sealing is refused with the plain message, the cause kept', async () => {
      const keyring = createControlledKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const failure = keyring.goDown();
      const error = await expectUnavailable(
        mfaSecrets.seal(USER, generateSecret()),
      );
      expect(error.cause).to.equal(failure);
    });

    it('a sealed secret opens again once the vault is back', async () => {
      const keyring = createControlledKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const secret = generateSecret();
      const sealed = await mfaSecrets.seal(USER, secret);
      keyring.goDown();
      await expectUnavailable(mfaSecrets.open(USER, sealed));
      keyring.comeBack();
      expect(await mfaSecrets.open(USER, sealed)).to.equal(secret);
    });
  });

  describe('design, setting off: secrets are stored as before', () => {
    const off = createMfaSecrets(null);

    it('is not enabled without a key ring', () => {
      expect(off.enabled).to.equal(false);
    });

    it('sealing returns the secret unchanged, and opening too', async () => {
      const secret = generateSecret();
      expect(await off.seal(USER, secret)).to.equal(secret);
      expect(await off.open(USER, secret)).to.equal(secret);
      expect(await off.open(USER, null)).to.equal(null);
    });

    it('a secret sealed while encryption was on is refused', async () => {
      const on = createMfaSecrets(createControlledKeyring());
      const sealed = await on.seal(USER, generateSecret());
      await expectUnavailable(off.open(USER, sealed));
    });
  });

  describe('Done when 1: secrets stored before the change are encrypted (encryptStoredMfaSecrets)', () => {
    let keyring;
    let mfaSecrets;
    let repo;
    beforeEach(() => {
      keyring = createControlledKeyring();
      mfaSecrets = createMfaSecrets(keyring);
      repo = createMemoryRepo();
    });

    /** A user of the store with these secrets. */
    function addUser(email, secrets, status = 'Active') {
      return repo.createUser({name: email, email, status, ...secrets});
    }

    it('every plain secret is sealed for its user, set up or pending, whatever the status', async () => {
      const active = generateSecret();
      const both = [generateSecret(), generateSecret()];
      const invited = generateSecret();
      const suspended = generateSecret();
      const a = await addUser('a@x.na', {mfaSecret: active});
      const b = await addUser('b@x.na', {
        mfaSecret: both[0],
        pendingMfaSecret: both[1],
      });
      const c = await addUser('c@x.na', {pendingMfaSecret: invited}, 'Invited');
      const d = await addUser('d@x.na', {mfaSecret: suspended}, 'Suspended');

      const result = await encryptStoredMfaSecrets(repo, mfaSecrets);

      expect(result).to.deep.equal({encrypted: 5});
      for (const [id, field, secret] of [
        [a.id, 'mfaSecret', active],
        [b.id, 'mfaSecret', both[0]],
        [b.id, 'pendingMfaSecret', both[1]],
        [c.id, 'pendingMfaSecret', invited],
        [d.id, 'mfaSecret', suspended],
      ]) {
        const stored = (await repo.getUser(id))[field];
        expect(stored).to.match(SEALED);
        expect(await mfaSecrets.open(id, stored)).to.equal(secret);
      }
    });

    it('nothing else of the user changes, and no secret stays no secret', async () => {
      const before = await addUser('a@x.na', {
        mfaEnrolled: true,
        mfaSecret: generateSecret(),
        mfaLastStep: 58_000_000,
      });
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      const after = await repo.getUser(before.id);
      expect({...after, mfaSecret: null}).to.deep.equal({
        ...before,
        mfaSecret: null,
      });
      expect(after.pendingMfaSecret).to.equal(null);
    });

    it('running it again changes nothing: sealed secrets stay byte for byte', async () => {
      await addUser('a@x.na', {mfaSecret: generateSecret()});
      await addUser('b@x.na', {pendingMfaSecret: generateSecret()});
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      const before = await repo.listUsers();
      const again = await encryptStoredMfaSecrets(repo, mfaSecrets);
      expect(again).to.deep.equal({encrypted: 0});
      expect(await repo.listUsers()).to.deep.equal(before);
    });

    it('a run that stopped half-way is finished by the next one', async () => {
      const done = await addUser('a@x.na', {});
      const sealed = await mfaSecrets.seal(done.id, generateSecret());
      await repo.updateUser(done.id, {mfaSecret: sealed});
      const left = await addUser('b@x.na', {mfaSecret: generateSecret()});
      const result = await encryptStoredMfaSecrets(repo, mfaSecrets);
      expect(result).to.deep.equal({encrypted: 1});
      expect((await repo.getUser(done.id)).mfaSecret).to.equal(sealed);
      expect((await repo.getUser(left.id)).mfaSecret).to.match(SEALED);
    });

    it('with encryption off it does nothing', async () => {
      await addUser('a@x.na', {mfaSecret: generateSecret()});
      const before = await repo.listUsers();
      const result = await encryptStoredMfaSecrets(
        repo,
        createMfaSecrets(null),
      );
      expect(result).to.deep.equal({encrypted: 0});
      expect(await repo.listUsers()).to.deep.equal(before);
    });

    it('with the vault away it fails, and no secret is lost', async () => {
      await addUser('a@x.na', {mfaSecret: generateSecret()});
      const before = await repo.listUsers();
      keyring.goDown();
      await expectUnavailable(encryptStoredMfaSecrets(repo, mfaSecrets));
      expect(await repo.listUsers()).to.deep.equal(before);
    });

    it('a secret removed while it was being encrypted is not brought back', async () => {
      const user = await addUser('a@x.na', {mfaSecret: generateSecret()});
      keyring.beforeNewDataKey = () =>
        repo.updateUser(user.id, {mfaSecret: null});
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      expect((await repo.getUser(user.id)).mfaSecret).to.equal(null);
    });
  });

  describe('design, rotation: every secret encrypted again (reencryptMfaSecrets)', () => {
    it('after a rotation older secrets still open; re-encryption moves each to the newest key version', async () => {
      const keyring = createVaultShapedKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const repo = createMemoryRepo();
      const secrets = {
        mfaSecret: generateSecret(),
        pendingMfaSecret: generateSecret(),
      };
      const {id} = await repo.createUser({
        name: 'A',
        email: 'a@x.na',
        ...secrets,
      });
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      const before = await repo.getUser(id);

      keyring.rotate();
      expect(await mfaSecrets.open(id, before.mfaSecret)).to.equal(
        secrets.mfaSecret,
      );
      const result = await reencryptMfaSecrets(repo, mfaSecrets);

      expect(result).to.deep.equal({encrypted: 2});
      const after = await repo.getUser(id);
      for (const [field, secret] of Object.entries(secrets)) {
        expect(sealedParts(before[field]).wrapped).to.match(/^vault:v1:/);
        expect(sealedParts(after[field]).wrapped).to.match(/^vault:v2:/);
        expect(await mfaSecrets.open(id, after[field])).to.equal(secret);
      }
    });

    it('with encryption off it refuses and changes nothing', async () => {
      const repo = createMemoryRepo();
      await repo.createUser({
        name: 'A',
        email: 'a@x.na',
        mfaSecret: generateSecret(),
      });
      const before = await repo.listUsers();
      await expectRejected(
        (async () => reencryptMfaSecrets(repo, createMfaSecrets(null)))(),
      );
      expect(await repo.listUsers()).to.deep.equal(before);
    });

    it('with the vault away it fails, and the stored secrets still open afterwards', async () => {
      const keyring = createControlledKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const repo = createMemoryRepo();
      const secret = generateSecret();
      const {id} = await repo.createUser({
        name: 'A',
        email: 'a@x.na',
        mfaSecret: secret,
      });
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      keyring.goDown();
      await expectUnavailable(reencryptMfaSecrets(repo, mfaSecrets));
      keyring.comeBack();
      const {mfaSecret} = await repo.getUser(id);
      expect(await mfaSecrets.open(id, mfaSecret)).to.equal(secret);
    });

    it('a new authenticator set up while it ran is kept', async () => {
      const keyring = createControlledKeyring();
      const mfaSecrets = createMfaSecrets(keyring);
      const repo = createMemoryRepo();
      const {id} = await repo.createUser({
        name: 'A',
        email: 'a@x.na',
        mfaSecret: generateSecret(),
      });
      await encryptStoredMfaSecrets(repo, mfaSecrets);
      const newer = await mfaSecrets.seal(id, generateSecret());
      keyring.beforeNewDataKey = () => repo.updateUser(id, {mfaSecret: newer});
      await reencryptMfaSecrets(repo, mfaSecrets);
      expect((await repo.getUser(id)).mfaSecret).to.equal(newer);
    });
  });
});
