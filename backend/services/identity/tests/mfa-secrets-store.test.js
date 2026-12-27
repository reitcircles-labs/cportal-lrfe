import {randomUUID} from 'node:crypto';
import {expect} from 'chai';
import {Sequelize} from 'sequelize';
import {ensureSchema} from '@lrfe/common';
import {createMemoryRepo} from '../src/repo/memory.js';
import {SCHEMA} from '../src/repo/models.js';
import {createSequelizeRepo} from '../src/repo/sequelize.js';

/**
 * CB-124: replaceMfaSecret(id, field, from, to), the store's step under encrypting existing 2FA
 * secrets. A stored secret is replaced only while it is still the one that was read, so a user who
 * sets up or resets 2FA at that moment keeps the new state. The same tests run on both stores.
 */

/**
 * The tests of replaceMfaSecret on one store.
 * @param {function(): !Promise<!Object>} freshRepo makes an empty store
 */
function replacesOnlyWhatWasRead(freshRepo) {
  let repo;
  let user;
  let other;

  beforeEach(async () => {
    repo = await freshRepo();
    const secrets = {mfaSecret: 'OLD', pendingMfaSecret: 'OLD'};
    user = await repo.createUser({name: 'A', email: 'a@x.na', ...secrets});
    other = await repo.createUser({name: 'B', email: 'b@x.na', ...secrets});
  });

  for (const [field, untouched] of [
    ['mfaSecret', 'pendingMfaSecret'],
    ['pendingMfaSecret', 'mfaSecret'],
  ]) {
    it(`replaces ${field} while it is the value read, and nothing else`, async () => {
      const done = await repo.replaceMfaSecret(user.id, field, 'OLD', 'NEW');
      expect(done).to.equal(true);
      const after = await repo.getUser(user.id);
      expect(after[field]).to.equal('NEW');
      expect(after[untouched]).to.equal('OLD');
      const otherAfter = await repo.getUser(other.id);
      expect(otherAfter[field], "another user's secret").to.equal('OLD');
    });

    it(`does not overwrite ${field} changed meanwhile`, async () => {
      await repo.updateUser(user.id, {[field]: 'CHANGED'});
      const done = await repo.replaceMfaSecret(user.id, field, 'OLD', 'NEW');
      expect(done).to.equal(false);
      expect((await repo.getUser(user.id))[field]).to.equal('CHANGED');
    });

    it(`does not bring back ${field} removed meanwhile`, async () => {
      await repo.updateUser(user.id, {[field]: null});
      const done = await repo.replaceMfaSecret(user.id, field, 'OLD', 'NEW');
      expect(done).to.equal(false);
      expect((await repo.getUser(user.id))[field]).to.equal(null);
    });
  }

  it('of two replacements of the same value at the same time, one is made', async () => {
    const done = await Promise.all([
      repo.replaceMfaSecret(user.id, 'mfaSecret', 'OLD', 'FIRST'),
      repo.replaceMfaSecret(user.id, 'mfaSecret', 'OLD', 'SECOND'),
    ]);
    expect(done.filter(Boolean)).to.have.length(1);
    const {mfaSecret} = await repo.getUser(user.id);
    expect(mfaSecret).to.equal(done[0] ? 'FIRST' : 'SECOND');
  });

  it('a user who does not exist: false', async () => {
    const id = randomUUID();
    const done = await repo.replaceMfaSecret(id, 'mfaSecret', 'OLD', 'NEW');
    expect(done).to.equal(false);
  });
}

describe('replacing a stored 2FA secret (CB-124)', () => {
  describe('in memory', () => {
    replacesOnlyWhatWasRead(async () => createMemoryRepo());
  });

  // Runs only with a throwaway PostgreSQL database: IDENTITY_TEST_DATABASE_URL (its identity schema
  // is dropped and made again for each test).
  const pgUrl = process.env.IDENTITY_TEST_DATABASE_URL;
  (pgUrl ? describe : describe.skip)('on PostgreSQL', function () {
    this.timeout(60_000);
    let sequelize;
    before(() => {
      sequelize = new Sequelize(pgUrl, {logging: false});
    });
    after(() => sequelize.close());

    replacesOnlyWhatWasRead(async () => {
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await ensureSchema(sequelize, SCHEMA);
      const repo = createSequelizeRepo(sequelize);
      await repo.sync();
      return repo;
    });
  });
});
