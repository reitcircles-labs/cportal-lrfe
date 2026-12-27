import {createHash} from 'node:crypto';
import {expect} from 'chai';
import {createFakeKeyring} from '@lrfe/storage';
import {PASSWORD, codeFor, makeApp} from './helpers.js';
import {createMfaSecrets} from '../src/mfa-secrets.js';
import {createMemoryRepo} from '../src/repo/memory.js';
import {generateSecret} from '../src/totp.js';

/**
 * CB-124: opening a 2FA secret can take a while when the vault is slow. What an administrator
 * changes in that time (a suspension, a 2FA reset, a revoked invitation) still stops the sign-in.
 */

const SCAN = 'k.iipinge@deeds.gov.na';
const NEW_PASSWORD = 'a new password for the invitee';

/**
 * The app with encrypted 2FA secrets. `meanwhile.change`, when set, runs once while the vault opens
 * a secret.
 * @return {!Promise<!Object>}
 */
async function appWithSlowVault() {
  const inner = createFakeKeyring({keyName: 'identity-mfa'});
  const meanwhile = {change: null};
  const mfaSecrets = createMfaSecrets({
    ...inner,
    newDataKey: () => inner.newDataKey(),
    async unwrap(wrappedKey) {
      const {change} = meanwhile;
      meanwhile.change = null;
      await change?.();
      return inner.unwrap(wrappedKey);
    },
  });
  const repo = createMemoryRepo();
  const ctx = await makeApp({repo, mfaSecrets, mfa: true});
  const post = (url, payload) => ctx.app.inject({method: 'POST', url, payload});
  return {...ctx, repo, mfaSecrets, meanwhile, post};
}

describe('a change made while the vault opens a 2FA secret (CB-124)', () => {
  let ctx;
  let user;
  let secret;

  beforeEach(async () => {
    ctx = await appWithSlowVault();
    user = await ctx.repo.getUserByEmail(SCAN);
    secret = generateSecret();
  });

  afterEach(() => ctx.app.close());

  /** Signs in with the password and the right code; `change` happens while the secret is opened. */
  async function signInDuring(change) {
    await ctx.repo.updateUser(user.id, {
      mfaEnrolled: true,
      mfaSecret: await ctx.mfaSecrets.seal(user.id, secret),
    });
    const first = await ctx.post('/auth/login', {
      email: SCAN,
      password: PASSWORD,
    });
    expect(first.json().next, first.body).to.equal('mfa');
    ctx.meanwhile.change = change;
    return ctx.post('/auth/mfa', {
      challenge: first.json().challenge,
      code: codeFor(secret, ctx.clock),
    });
  }

  function expectExpired(res) {
    expect(res.statusCode, res.body).to.equal(401);
    expect(res.json().message).to.equal('Sign-in expired, start again');
    expect(res.json()).to.not.have.property('accessToken');
  }

  it('without a change, the right code signs in', async () => {
    const res = await signInDuring(null);
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.json().accessToken).to.be.a('string');
  });

  it('a user suspended meanwhile is not signed in', async () => {
    const res = await signInDuring(() =>
      ctx.repo.updateUser(user.id, {status: 'Suspended'}),
    );
    expectExpired(res);
  });

  it('a user whose 2FA was reset meanwhile is not signed in with the old authenticator', async () => {
    const res = await signInDuring(() =>
      ctx.repo.updateUser(user.id, {mfaEnrolled: false, mfaSecret: null}),
    );
    expectExpired(res);
  });

  it('a user whose authenticator was replaced meanwhile is not signed in with the old one', async () => {
    const replacement = await ctx.mfaSecrets.seal(user.id, generateSecret());
    const res = await signInDuring(() =>
      ctx.repo.updateUser(user.id, {mfaSecret: replacement}),
    );
    expectExpired(res);
  });

  it('an invitation revoked meanwhile does not activate the account', async () => {
    const token = 'the-invitation-token';
    await ctx.repo.updateUser(user.id, {
      status: 'Invited',
      inviteHash: createHash('sha256').update(token).digest('hex'),
      inviteExpiresAt: new Date(ctx.clock().getTime() + 3_600_000),
      mfaEnrolled: false,
      pendingMfaSecret: await ctx.mfaSecrets.seal(user.id, secret),
    });
    ctx.meanwhile.change = () =>
      ctx.repo.updateUser(user.id, {status: 'Suspended', inviteHash: null});
    const res = await ctx.post('/invitations/accept', {
      token,
      password: NEW_PASSWORD,
      code: codeFor(secret, ctx.clock),
    });
    expect(res.statusCode, res.body).to.equal(400);
    expect((await ctx.repo.getUser(user.id)).status).to.equal('Suspended');
  });
});
