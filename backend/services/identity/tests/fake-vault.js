import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';
import {createServer} from 'node:http';

const TOKEN = 's.identity-test-token';

/** A data key wrapped with `kek`, in the vault's shape. */
function wrap(kek, dataKey) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', kek, iv);
  const wrapped = Buffer.concat([
    iv,
    cipher.update(dataKey),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `vault:v1:${wrapped.toString('base64')}`;
}

/** The data key in `wrapped`; throws when it was not wrapped with `kek`. */
function unwrap(kek, wrapped) {
  const raw = Buffer.from(wrapped.replace(/^vault:v1:/, ''), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', kek, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([
    decipher.update(raw.subarray(12, -16)),
    decipher.final(),
  ]);
}

/**
 * A small key vault for the tests that start identity as a process (CB-124), answering as the one
 * in packages/storage/tests/bao-keyring.test.js: the service's login, data keys and unwrapping on
 * the key `identity-mfa` only (403 on any other), 503 while `state.sealed`.
 * @return {!Promise<{settings: !Object<string, string>, secretId: string,
 *     state: {sealed: boolean, calls: !Array<string>}, close: function(): !Promise<void>}>}
 *     `settings` go to identity's environment, with BAO_SECRET_ID_FILE holding `secretId`
 */
export async function startFakeVault() {
  const kek = randomBytes(32);
  const roleId = 'role-identity';
  const secretId = 'secret-identity';
  const state = {sealed: false, calls: []};

  /** The answer to one call: [status, body]. */
  function answer(path, body, token) {
    if (state.sealed) {
      return [503, {errors: ['Vault is sealed']}];
    }
    if (path === 'auth/approle/login') {
      if (body.role_id !== roleId || body.secret_id !== secretId) {
        return [400, {errors: ['invalid role or secret ID']}];
      }
      const auth = {client_token: TOKEN, lease_duration: 3600, renewable: true};
      return [200, {auth}];
    }
    if (token !== TOKEN) {
      return [403, {errors: ['permission denied']}];
    }
    if (path === 'transit/datakey/plaintext/identity-mfa') {
      const dataKey = randomBytes(32);
      const data = {
        plaintext: dataKey.toString('base64'),
        ciphertext: wrap(kek, dataKey),
      };
      return [200, {data}];
    }
    if (path === 'transit/decrypt/identity-mfa') {
      try {
        const dataKey = unwrap(kek, body.ciphertext);
        return [200, {data: {plaintext: dataKey.toString('base64')}}];
      } catch {
        return [400, {errors: ['invalid ciphertext']}];
      }
    }
    return [403, {errors: ['permission denied']}];
  }

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
    }
    const path = req.url.replace(/^\/v1\//, '');
    state.calls.push(path);
    const [status, body] = answer(
      path,
      raw ? JSON.parse(raw) : {},
      req.headers['x-vault-token'],
    );
    res.writeHead(status, {'content-type': 'application/json'});
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    settings: {
      IDENTITY_MFA_ENCRYPTION: 'bao',
      BAO_ADDR: `http://127.0.0.1:${server.address().port}`,
      BAO_ROLE_ID: roleId,
    },
    secretId,
    state,
    close: () =>
      new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
