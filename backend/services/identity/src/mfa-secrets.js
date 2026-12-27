import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {AppError} from '@lrfe/common';

/**
 * 2FA secrets encrypted in the database (CB-124). Each secret is encrypted with a data key of its
 * own (AES-256-GCM), which the key vault wraps with its key `identity-mfa`; the user's id is
 * authenticated with it, so a value copied onto another account is refused. The key ring is the one
 * that protects stored files (packages/storage/README.md).
 */

/** The vault key of the 2FA secrets, which only identity may use. */
export const MFA_KEY_NAME = 'identity-mfa';

const UNAVAILABLE_MESSAGE =
  'Two-factor sign-in is temporarily unavailable. Try again later.';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** What every sealed value starts with, whatever its version; a plain secret has no colon. */
const SEALED_PREFIX = 'enc:';
/** enc:v1:<key name>:<iv>:<ciphertext and tag>:<wrapped data key, with colons of its own>. */
const SEALED_FORM =
  /^enc:v1:([A-Za-z0-9_-]+):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]+):(.+)$/;
/** The user's fields that hold a 2FA secret. */
const SECRET_FIELDS = ['mfaSecret', 'pendingMfaSecret'];

/**
 * The refusal of a secret that cannot be stored or read: the same for every reason, which is kept
 * as the error's cause for the log.
 * @param {!Error} cause
 * @return {!AppError}
 */
function unavailable(cause) {
  const error = new AppError(503, UNAVAILABLE_MESSAGE);
  error.cause = cause;
  return error;
}

/**
 * Whether a stored value is a sealed secret, not a plain one.
 * @param {string} stored
 * @return {boolean}
 */
function isSealed(stored) {
  return stored.startsWith(SEALED_PREFIX);
}

/**
 * Encrypts `secret` for `userId` with a new data key.
 * @param {!Object} keyring
 * @param {string} userId
 * @param {string} secret
 * @return {!Promise<string>} the sealed form
 */
async function encrypt(keyring, userId, secret) {
  const {plaintext: dataKey, wrapped, keyName} = await keyring.newDataKey();
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, dataKey, iv, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(Buffer.from(userId, 'utf8'));
    const ciphertext = Buffer.concat([
      cipher.update(secret, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return [
      'enc:v1',
      keyName,
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      wrapped,
    ].join(':');
  } finally {
    dataKey.fill(0);
  }
}

/**
 * The secret in `sealed`; throws when it was altered, is another user's or its key is not available.
 * @param {!Object} keyring
 * @param {string} userId
 * @param {string} sealed
 * @return {!Promise<string>}
 */
async function decrypt(keyring, userId, sealed) {
  const parts = SEALED_FORM.exec(sealed);
  if (!parts) {
    throw new Error('The stored 2FA secret is not in the sealed form');
  }
  const [, keyName, iv, encoded, wrapped] = parts;
  const ciphertext = Buffer.from(encoded, 'base64url');
  if (ciphertext.length <= TAG_BYTES) {
    throw new Error('The stored 2FA secret is cut short');
  }
  const dataKey = await keyring.unwrap({wrapped, keyName});
  try {
    const decipher = createDecipheriv(
      ALGORITHM,
      dataKey,
      Buffer.from(iv, 'base64url'),
      {authTagLength: TAG_BYTES},
    );
    decipher.setAAD(Buffer.from(userId, 'utf8'));
    decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
    const secret = Buffer.concat([
      decipher.update(ciphertext.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]);
    return secret.toString('utf8');
  } finally {
    dataKey.fill(0);
  }
}

/**
 * How 2FA secrets are stored: encrypted with `keyring`, or as they are without one (encryption
 * off). `seal` and `open` throw a 503 that names no tool when the vault does not answer. `open`
 * throws it as well for a value it cannot trust: altered, another user's, plain while encryption
 * is on, or sealed while it is off. It is never taken for "no secret" or a wrong code.
 * @param {?Object} keyring a key ring of @lrfe/storage, or null
 * @return {{enabled: boolean, seal: function(string, string): !Promise<string>,
 *     open: function(string, ?string): !Promise<?string>}} both take the user's id first
 */
export function createMfaSecrets(keyring) {
  const enabled = keyring !== null;
  return {
    enabled,
    async seal(userId, secret) {
      if (!enabled) {
        return secret;
      }
      try {
        return await encrypt(keyring, userId, secret);
      } catch (err) {
        throw unavailable(err);
      }
    },
    async open(userId, stored) {
      if (stored === null || stored === undefined) {
        return null;
      }
      if (!enabled) {
        if (isSealed(stored)) {
          throw unavailable(
            new Error(
              'The stored 2FA secret is encrypted, and encryption is off',
            ),
          );
        }
        return stored;
      }
      try {
        return await decrypt(keyring, userId, stored);
      } catch (err) {
        throw unavailable(err);
      }
    },
  };
}

/**
 * Encrypts every plain 2FA secret in the store, set up or pending; run at start, before identity
 * takes requests. Sealed ones are left as they are, so it can run again. A secret changed or
 * removed meanwhile keeps its new state. Does nothing when encryption is off.
 * @param {!Object} repo the identity repository
 * @param {!Object} mfaSecrets see createMfaSecrets
 * @return {!Promise<{encrypted: number}>} how many it encrypted
 */
export async function encryptStoredMfaSecrets(repo, mfaSecrets) {
  let encrypted = 0;
  if (!mfaSecrets.enabled) {
    return {encrypted};
  }
  for (const user of await repo.listUsers()) {
    for (const field of SECRET_FIELDS) {
      const stored = user[field];
      if (!stored || isSealed(stored)) {
        continue;
      }
      const sealed = await mfaSecrets.seal(user.id, stored);
      if (await repo.replaceMfaSecret(user.id, field, stored, sealed)) {
        encrypted++;
      }
    }
  }
  return {encrypted};
}

/**
 * Encrypts every sealed 2FA secret again with a new data key, wrapped by the newest version of the
 * vault's key: run after the key was rotated. Stops at the first secret it cannot open or seal,
 * naming its user in the error's cause; what is done stays done, and it can run again. A secret
 * changed or removed meanwhile keeps its new state.
 * @param {!Object} repo the identity repository
 * @param {!Object} mfaSecrets see createMfaSecrets
 * @return {!Promise<{encrypted: number}>} how many it encrypted again
 */
export async function reencryptMfaSecrets(repo, mfaSecrets) {
  if (!mfaSecrets.enabled) {
    throw new Error(
      'Encryption of 2FA secrets is off (IDENTITY_MFA_ENCRYPTION): nothing to encrypt again',
    );
  }
  let encrypted = 0;
  for (const user of await repo.listUsers()) {
    for (const field of SECRET_FIELDS) {
      const stored = user[field];
      if (!stored || !isSealed(stored)) {
        continue;
      }
      let sealed;
      try {
        const secret = await mfaSecrets.open(user.id, stored);
        sealed = await mfaSecrets.seal(user.id, secret);
      } catch (err) {
        const reason = err.cause?.message ?? err.message;
        throw unavailable(
          new Error(`${field} of user ${user.id}: ${reason}`, {cause: err}),
        );
      }
      if (await repo.replaceMfaSecret(user.id, field, stored, sealed)) {
        encrypted++;
      }
    }
  }
  return {encrypted};
}
