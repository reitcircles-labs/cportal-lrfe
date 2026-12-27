import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {KeyringError, createFakeKeyring} from '@lrfe/storage';

/** Key rings and sealed-value helpers for the tests of encrypted 2FA secrets (CB-124). */

/** The vault key of the 2FA secrets. */
export const MFA_KEY_NAME = 'identity-mfa';

/** What a user is told while a 2FA secret cannot be read or stored. */
export const UNAVAILABLE_MESSAGE =
  'Two-factor sign-in is temporarily unavailable. Try again later.';

/** A sealed 2FA secret: enc:v1:<key name>:<iv>:<ciphertext and tag>:<wrapped data key>. */
export const SEALED =
  /^enc:v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{24,}:.+$/;

/**
 * The fake key ring with switches: `failure` (an error every call then throws, see `goDown`),
 * `delayMs` (every call takes that long, as a call to the vault does) and `beforeNewDataKey` (run
 * once, before the next data key is given: a change made meanwhile by somebody else).
 * @return {!Object}
 */
export function createControlledKeyring() {
  const inner = createFakeKeyring({keyName: MFA_KEY_NAME});

  async function called() {
    if (keyring.delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, keyring.delayMs));
    }
    if (keyring.failure) {
      throw keyring.failure;
    }
  }

  const keyring = {
    name: inner.name,
    keyName: inner.keyName,
    failure: null,
    delayMs: 0,
    beforeNewDataKey: null,
    /** The vault stops answering; returns the error its calls throw. */
    goDown() {
      keyring.failure = new KeyringError(
        'OpenBao unreachable: connect ECONNREFUSED',
        'EUNAVAILABLE',
      );
      return keyring.failure;
    },
    /** The vault answers again. */
    comeBack() {
      keyring.failure = null;
    },
    async check() {
      await called();
    },
    async newDataKey() {
      await called();
      const change = keyring.beforeNewDataKey;
      keyring.beforeNewDataKey = null;
      await change?.();
      return inner.newDataKey();
    },
    async unwrap(wrappedKey) {
      await called();
      return inner.unwrap(wrappedKey);
    },
  };
  return keyring;
}

/**
 * A key ring whose wrapped keys have the vault's own shape and length ("vault:v1:" and 60 bytes in
 * base64), and whose key can be rotated: new data keys are wrapped with the newest version, older
 * ones stay readable.
 * @param {{version: (number|undefined)}=} options the first key version
 * @return {!Object}
 */
export function createVaultShapedKeyring({version = 1} = {}) {
  const keys = new Map([[version, randomBytes(32)]]);
  let newest = version;
  return {
    name: 'vault-shaped',
    keyName: MFA_KEY_NAME,
    rotate() {
      newest++;
      keys.set(newest, randomBytes(32));
    },
    async check() {},
    async newDataKey() {
      const plaintext = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keys.get(newest), iv);
      const wrapped = Buffer.concat([
        iv,
        cipher.update(plaintext),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return {
        plaintext,
        wrapped: `vault:v${newest}:${wrapped.toString('base64')}`,
        keyName: MFA_KEY_NAME,
      };
    },
    async unwrap({wrapped, keyName}) {
      const match = /^vault:v(\d+):(.+)$/.exec(wrapped);
      const key = keys.get(Number(match?.[1]));
      if (!key || keyName !== MFA_KEY_NAME) {
        throw new KeyringError('Not a wrapped key of this key ring', 'EKEY');
      }
      const raw = Buffer.from(match[2], 'base64');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        raw.subarray(0, 12),
      );
      decipher.setAuthTag(raw.subarray(-16));
      return Buffer.concat([
        decipher.update(raw.subarray(12, -16)),
        decipher.final(),
      ]);
    },
  };
}

/**
 * The parts of a sealed secret, by name. The wrapped key is last and holds colons itself.
 * @param {string} sealed
 * @return {{prefix: string, version: string, keyName: string, iv: string, ciphertext: string,
 *     wrapped: string}}
 */
export function sealedParts(sealed) {
  const [prefix, version, keyName, iv, ciphertext, ...wrapped] =
    sealed.split(':');
  return {
    prefix,
    version,
    keyName,
    iv,
    ciphertext,
    wrapped: wrapped.join(':'),
  };
}

/**
 * `sealed` with some of its parts replaced.
 * @param {string} sealed
 * @param {!Object<string, string>} changes by part name, see sealedParts
 * @return {string}
 */
export function withParts(sealed, changes) {
  const parts = {...sealedParts(sealed), ...changes};
  return [
    parts.prefix,
    parts.version,
    parts.keyName,
    parts.iv,
    parts.ciphertext,
    parts.wrapped,
  ].join(':');
}

/**
 * `text` with the character at `index` (from the end when negative) replaced by another one of the
 * base64 alphabets.
 * @param {string} text
 * @param {number} index
 * @return {string}
 */
export function flipped(text, index) {
  const at = index < 0 ? text.length + index : index;
  const other = text[at] === 'A' ? 'B' : 'A';
  return text.slice(0, at) + other + text.slice(at + 1);
}
