// Encrypt every stored 2FA secret again under the newest version of the vault's key (CB-124), after
// that key was rotated. Safe to run again, also while identity runs: a user signing in at that very
// moment may have to start again.
//
//   npm run reencrypt-mfa-secrets -w @lrfe/identity
//
// Uses DB_CONNECTION_STRING, IDENTITY_MFA_ENCRYPTION and the BAO_* settings from
// services/identity/.env (npm -w runs in that directory). Exits with 1 when it stopped half-way.
import {createSequelize} from '@lrfe/common';
import {keyringFromEnv} from '@lrfe/storage';
import {
  MFA_KEY_NAME,
  createMfaSecrets,
  reencryptMfaSecrets,
} from '../src/mfa-secrets.js';
import {createSequelizeRepo} from '../src/repo/sequelize.js';

let sequelize;
try {
  const mfaSecrets = createMfaSecrets(
    keyringFromEnv({
      setting: 'IDENTITY_MFA_ENCRYPTION',
      defaultKeyName: MFA_KEY_NAME,
    }),
  );
  sequelize = createSequelize();
  const {encrypted} = await reencryptMfaSecrets(
    createSequelizeRepo(sequelize),
    mfaSecrets,
  );
  console.log(`${encrypted} 2FA secret(s) encrypted again`);
} catch (err) {
  console.error(`Stopped: ${err.cause?.message ?? err.message}`);
  process.exitCode = 1;
} finally {
  await sequelize?.close();
}
