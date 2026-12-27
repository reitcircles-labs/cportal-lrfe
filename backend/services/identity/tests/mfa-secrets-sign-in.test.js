import {expect} from 'chai';
import {Sequelize} from 'sequelize';
import {ensureSchema} from '@lrfe/common';
import {makeApp, codeFor, wrongCodeFor, PASSWORD} from './helpers.js';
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
import {
  SEALED,
  UNAVAILABLE_MESSAGE,
  createControlledKeyring,
  createVaultShapedKeyring,
  flipped,
} from './mfa-keyrings.js';

/**
 * CB-124, sign-in with encrypted 2FA secrets, over HTTP:
 *
 * - The database holds no readable 2FA secret, whether set up after a setup code, by an
 *   invitation, by the seed, or before the change.
 * - Users sign in with the authenticator app they have; wrong and reused codes are refused as
 *   before (CB-101, CB-104), also while the vault answers slowly.
 * - With the vault away the 2FA step answers 503: no session, nothing counted as a wrong code,
 *   nothing used up. A secret that cannot be trusted (plain, altered, another user's) likewise.
 *
 * The test clock starts on a step boundary and only moves when a test advances it.
 */

const STEP_MS = 30_000;
const ADMIN = 'p.hamutenya@deeds.gov.na';
const SCAN = 'k.iipinge@deeds.gov.na';
const OTHER_SCAN = 's.nangolo@deeds.gov.na';
const NEW_PASSWORD = 'a new password for the invitee';
const DEMO_KEY = 'a test key';
/** How long the slow vault takes to answer. */
const SLOW_MS = 40;

/**
 * The identity app with two-factor sign-in required and its 2FA secrets sealed with `keyring`
 * (`encryption: false`: stored as before), and the steps of sign-in, set-up and invitation. The
 * administrator signs in while the policy is off, so needs no code.
 * @param {{repo: (!Object|undefined), keyring: (!Object|undefined),
 *     encryption: (boolean|undefined), config: (!Object|undefined)}=} options
 * @return {!Promise<!Object>}
 */
async function encryptedApp({
  repo = createMemoryRepo(),
  keyring = createControlledKeyring(),
  encryption = true,
  config = {},
} = {}) {
  const mfaSecrets = createMfaSecrets(encryption ? keyring : null);
  const ctx = await makeApp({repo, mfaSecrets, config, mfa: false});
  const {app, clock} = ctx;
  const admin = await ctx.login(ADMIN);

  async function requireTwoFactor(mfa) {
    await repo.savePolicies({...(await repo.getPolicies()), mfa});
  }
  await requireTwoFactor(true);

  function post(url, payload, headers = {}) {
    return app.inject({method: 'POST', url, payload, headers});
  }

  /** Gives `email` an authenticator in the store; `store` makes the stored value of the secret. */
  async function enrol(
    email,
    store = (id, secret) => mfaSecrets.seal(id, secret),
  ) {
    const {id} = await repo.getUserByEmail(email);
    const secret = generateSecret();
    await repo.updateUser(id, {
      mfaEnrolled: true,
      mfaSecret: await store(id, secret),
      pendingMfaSecret: null,
    });
    return secret;
  }

  /** Gives `email` an authenticator as a version before CB-124 stored it: plain. */
  function enrolPlain(email) {
    return enrol(email, async (id, secret) => secret);
  }

  /** Sign-in step 1, the password; expects `next` to follow and returns the challenge. */
  async function challengeFor(email, {password = PASSWORD, next = 'mfa'} = {}) {
    const res = await post('/auth/login', {email, password});
    expect(res.statusCode, res.body).to.equal(200);
    expect(res.json().next).to.equal(next);
    return res.json().challenge;
  }

  function sendCode(challenge, code) {
    return post('/auth/mfa', {challenge, code});
  }

  async function signIn(email, code, password = PASSWORD) {
    return sendCode(await challengeFor(email, {password}), code);
  }

  /** An administrator's setup code for `email`, who has no authenticator. */
  async function giveCode(email) {
    const {id} = await repo.getUserByEmail(email);
    const res = await post(
      `/users/${id}/setup-code`,
      undefined,
      ctx.auth(admin.token),
    );
    expect(res.statusCode, res.body).to.equal(200);
    return res.json().setupCode;
  }

  /** Password and setup code of `email`: the response of the setup-code step. */
  async function sendSetupCode(email, setupCode) {
    const challenge = await challengeFor(email, {next: 'setup-code'});
    return post('/auth/setup-code', {challenge, setupCode});
  }

  /** The authenticator step of `email` after a setup code: {challenge, secret, otpauthUrl}. */
  async function setupStep(email) {
    const res = await sendSetupCode(email, await giveCode(email));
    expect(res.statusCode, res.body).to.equal(200);
    return res.json();
  }

  /** Invites a reviewer: the invitation's token and the new user's email. */
  async function invite() {
    const email = 'n.shikongo@deeds.gov.na';
    const res = await post(
      '/users',
      {
        name: 'Nangula Shikongo',
        email,
        officeId: ctx.office.id,
        roles: ['rev'],
      },
      ctx.auth(admin.token),
    );
    expect(res.statusCode, res.body).to.equal(201);
    const url = new URL(res.json().inviteUrl.replace('/#/', '/'));
    return {email, token: url.searchParams.get('token')};
  }

  /** Accepts the invitation of `token`, with the authenticator's `code` when given. */
  function accept(token, code = undefined) {
    return post('/invitations/accept', {
      token,
      password: NEW_PASSWORD,
      ...(code === undefined ? {} : {code}),
    });
  }

  /** The "MFA failed" entries of the access log. */
  async function failedEntries() {
    const {items} = await ctx.service.listAccessLog({
      kind: 'denied',
      limit: 200,
    });
    return items.filter(entry => entry.action === 'MFA failed');
  }

  return {
    ...ctx,
    keyring,
    mfaSecrets,
    accept,
    challengeFor,
    code: secret => codeFor(secret, clock),
    enrol,
    enrolPlain,
    failedEntries,
    giveCode,
    invite,
    post,
    requireTwoFactor,
    sendCode,
    sendSetupCode,
    setupStep,
    signIn,
    wrongCode: secret => wrongCodeFor(secret, clock),
  };
}

/** A sign-in that went through: an access token and the refresh cookie. */
function expectSignedIn(res) {
  expect(res.statusCode, res.body).to.equal(200);
  expect(res.json().accessToken).to.be.a('string');
  expect(res.cookies.find(c => c.name === 'lrfe_rt')).to.not.equal(undefined);
}

/** A refused step: `status`, `message`, no access token, no refresh cookie. */
function expectRefused(res, status, message) {
  expect(res.statusCode, res.body).to.equal(status);
  expect(res.json().message).to.equal(message);
  expect(res.json()).to.not.have.property('accessToken');
  expect(res.cookies.find(c => c.name === 'lrfe_rt')).to.equal(undefined);
}

/** Refused as a wrong code is. */
function expectInvalidCode(res) {
  expectRefused(res, 401, 'Invalid authenticator code');
}

/** Refused because the secret cannot be read or stored: 503, naming no tool. */
function expectUnavailable(res) {
  expectRefused(res, 503, UNAVAILABLE_MESSAGE);
  expect(res.body).to.not.match(/OpenBao|vault|key ?ring/i);
}

/** How many of `responses` were judged a wrong code, not stopped by a limit before. */
function judgedWrong(responses) {
  return responses.filter(
    res => res.json().message === 'Invalid authenticator code',
  ).length;
}

/** Every stored user as text, to look for a secret in. */
async function storedUsers(repo) {
  return JSON.stringify(await repo.listUsers());
}

describe('sign-in with encrypted 2FA secrets (CB-124)', () => {
  describe('Done when 1: no readable 2FA secret is left in the database', () => {
    it('setting up after a setup code: pending and then set up, the stored secret is sealed; the user gets the plain one', async () => {
      const t = await encryptedApp();
      const step = await t.setupStep(SCAN);
      expect(step.secret).to.match(/^[A-Z2-7]{32}$/);
      expect(step.otpauthUrl).to.include(`secret=${step.secret}`);
      const pending = await t.user(SCAN);
      expect(pending.pendingMfaSecret).to.match(SEALED);
      expect(await storedUsers(t.repo)).to.not.include(step.secret);

      expectSignedIn(await t.sendCode(step.challenge, t.code(step.secret)));

      const enrolled = await t.user(SCAN);
      expect(enrolled.mfaEnrolled).to.equal(true);
      expect(enrolled.pendingMfaSecret).to.equal(null);
      expect(enrolled.mfaSecret).to.match(SEALED);
      expect(await t.mfaSecrets.open(enrolled.id, enrolled.mfaSecret)).to.equal(
        step.secret,
      );
      expect(await storedUsers(t.repo)).to.not.include(step.secret);
    });

    it('accepting an invitation: pending and then set up, the stored secret is sealed; the user gets the plain one', async () => {
      const t = await encryptedApp();
      const {email, token} = await t.invite();
      const {secret, otpauthUrl} = (await t.accept(token)).json();
      expect(otpauthUrl).to.include(`secret=${secret}`);
      expect((await t.user(email)).pendingMfaSecret).to.match(SEALED);
      expect(await storedUsers(t.repo)).to.not.include(secret);

      const res = await t.accept(token, t.code(secret));

      expect(res.statusCode, res.body).to.equal(200);
      const active = await t.user(email);
      expect(active.status).to.equal('Active');
      expect(active.pendingMfaSecret).to.equal(null);
      expect(active.mfaSecret).to.match(SEALED);
      expect(await storedUsers(t.repo)).to.not.include(secret);
    });

    it("the seeded demo users' secrets are sealed, and seeding again leaves them", async () => {
      const repo = createMemoryRepo();
      const mfaSecrets = createMfaSecrets(createControlledKeyring());
      const options = {
        demoPassword: PASSWORD,
        demoMfaKey: DEMO_KEY,
        mfaSecrets,
      };
      await seedIdentity(repo, options);
      const seeded = await repo.listUsers();
      const enrolled = seeded.filter(user => user.mfaEnrolled);
      expect(enrolled).to.not.have.length(0);
      for (const user of enrolled) {
        expect(user.mfaSecret, user.email).to.match(SEALED);
        expect(await mfaSecrets.open(user.id, user.mfaSecret)).to.equal(
          demoMfaSecret(DEMO_KEY, user.email),
        );
      }
      await seedIdentity(repo, options);
      expect(await repo.listUsers()).to.deep.equal(seeded);
    });

    it('a secret stored before the change is sealed by the start-up encryption', async () => {
      const t = await encryptedApp();
      const secret = await t.enrolPlain(SCAN);
      expect(await storedUsers(t.repo)).to.include(secret);
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      expect((await t.user(SCAN)).mfaSecret).to.match(SEALED);
      expect(await storedUsers(t.repo)).to.not.include(secret);
    });
  });

  describe('Done when 2: existing users sign in with their current authenticator app', () => {
    it('a user set up before the change signs in after it, with the same app', async () => {
      const t = await encryptedApp();
      const secret = await t.enrolPlain(SCAN);
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });

    it('and still does after the start-up encryption ran again', async () => {
      const t = await encryptedApp();
      const secret = await t.enrolPlain(SCAN);
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });

    it('a user who was at the QR code during the upgrade finishes setting up', async () => {
      const t = await encryptedApp();
      const step = await t.setupStep(SCAN);
      const {id} = await t.user(SCAN);
      await t.repo.updateUser(id, {pendingMfaSecret: step.secret});
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      expectSignedIn(await t.sendCode(step.challenge, t.code(step.secret)));
    });

    it('an invited user who was at the QR code during the upgrade finishes accepting', async () => {
      const t = await encryptedApp();
      const {email, token} = await t.invite();
      const {secret} = (await t.accept(token)).json();
      const {id} = await t.user(email);
      await t.repo.updateUser(id, {pendingMfaSecret: secret});
      await encryptStoredMfaSecrets(t.repo, t.mfaSecrets);
      const res = await t.accept(token, t.code(secret));
      expect(res.statusCode, res.body).to.equal(200);
    });

    it('users set up with encryption on sign in again with the next code', async () => {
      const t = await encryptedApp();
      const step = await t.setupStep(SCAN);
      expectSignedIn(await t.sendCode(step.challenge, t.code(step.secret)));
      t.clock.advance(STEP_MS);
      expectSignedIn(await t.signIn(SCAN, t.code(step.secret)));
    });

    it('after a key rotation, and after every secret is encrypted again, users still sign in', async () => {
      const keyring = createVaultShapedKeyring();
      const t = await encryptedApp({keyring});
      const secret = await t.enrol(SCAN);
      const before = (await t.user(SCAN)).mfaSecret;
      keyring.rotate();
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
      await reencryptMfaSecrets(t.repo, t.mfaSecrets);
      const after = (await t.user(SCAN)).mfaSecret;
      expect(after).to.match(SEALED);
      expect(after).to.not.equal(before);
      t.clock.advance(STEP_MS);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });
  });

  describe('Done when 3: with the key vault away, 2FA is refused with a clear message, never skipped', () => {
    it('the code step answers 503 with the plain message and gives no session, right code or wrong', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const challenge = await t.challengeFor(SCAN);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(challenge, t.code(secret)));
      expectUnavailable(await t.sendCode(challenge, t.wrongCode(secret)));
    });

    it('a user with an authenticator is refused also where two-factor sign-in is optional', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      await t.requireTwoFactor(false);
      const challenge = await t.challengeFor(SCAN);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(challenge, t.code(secret)));
    });

    it('the same code on the same challenge signs in once the vault is back', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const challenge = await t.challengeFor(SCAN);
      const code = t.code(secret);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(challenge, code));
      t.keyring.comeBack();
      expectSignedIn(await t.sendCode(challenge, code));
    });

    it('nothing is counted as a wrong code: after 12 attempts neither the challenge nor the user is locked', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const challenge = await t.challengeFor(SCAN);
      t.keyring.goDown();
      for (let i = 0; i < 12; i++) {
        expectUnavailable(await t.sendCode(challenge, t.wrongCode(secret)));
      }
      expect(await t.failedEntries()).to.have.length(0);
      t.keyring.comeBack();
      expectSignedIn(await t.sendCode(challenge, t.code(secret)));
    });

    it('wrong codes counted before stay counted: the fifth one after the outage voids the challenge', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const challenge = await t.challengeFor(SCAN);
      for (let i = 0; i < 4; i++) {
        expectInvalidCode(await t.sendCode(challenge, t.wrongCode(secret)));
      }
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(challenge, t.code(secret)));
      t.keyring.comeBack();
      expectInvalidCode(await t.sendCode(challenge, t.wrongCode(secret)));
      expectRefused(
        await t.sendCode(challenge, t.code(secret)),
        401,
        'Too many wrong codes: sign in again',
      );
    });

    it('the last accepted code step does not change', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
      const {mfaLastStep} = await t.user(SCAN);
      expect(mfaLastStep).to.be.a('number');
      t.clock.advance(STEP_MS);
      const challenge = await t.challengeFor(SCAN);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(challenge, t.code(secret)));
      expect((await t.user(SCAN)).mfaLastStep).to.equal(mfaLastStep);
    });

    it('the setup-code step answers 503 and stores nothing; the setup code works once the vault is back', async () => {
      const t = await encryptedApp();
      const setupCode = await t.giveCode(SCAN);
      t.keyring.goDown();
      const refused = await t.sendSetupCode(SCAN, setupCode);
      expectUnavailable(refused);
      expect(refused.json()).to.not.have.property('secret');
      expect((await t.user(SCAN)).pendingMfaSecret).to.equal(null);
      t.keyring.comeBack();
      const step = await t.sendSetupCode(SCAN, setupCode);
      expect(step.statusCode, step.body).to.equal(200);
      const {challenge, secret} = step.json();
      expectSignedIn(await t.sendCode(challenge, t.code(secret)));
    });

    it('the first authenticator code answers 503 and sets nothing up; the same code works once the vault is back', async () => {
      const t = await encryptedApp();
      const step = await t.setupStep(SCAN);
      const code = t.code(step.secret);
      const before = await t.user(SCAN);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(step.challenge, code));
      expect(await t.user(SCAN)).to.deep.equal(before);
      t.keyring.comeBack();
      expectSignedIn(await t.sendCode(step.challenge, code));
    });

    it('accepting an invitation answers 503 at either step and leaves the invitation usable', async () => {
      const t = await encryptedApp();
      const {email, token} = await t.invite();
      t.keyring.goDown();
      expectUnavailable(await t.accept(token));
      expect((await t.user(email)).pendingMfaSecret).to.equal(null);
      t.keyring.comeBack();
      const {secret} = (await t.accept(token)).json();
      const code = t.code(secret);
      const before = await t.user(email);
      t.keyring.goDown();
      expectUnavailable(await t.accept(token, code));
      const after = await t.user(email);
      expect(after).to.deep.equal(before);
      expect(after.status).to.equal('Invited');
      expect(await t.failedEntries()).to.have.length(0);
      t.keyring.comeBack();
      const res = await t.accept(token, code);
      expect(res.statusCode, res.body).to.equal(200);
      expect((await t.user(email)).status).to.equal('Active');
    });

    it('what needs no 2FA secret works on: an open session is renewed, a user without 2FA signs in', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const session = await t.signIn(SCAN, t.code(secret));
      expectSignedIn(session);
      const {value} = session.cookies.find(c => c.name === 'lrfe_rt');
      await t.requireTwoFactor(false);
      t.keyring.goDown();
      const renewed = await t.app.inject({
        method: 'POST',
        url: '/auth/refresh',
        cookies: {lrfe_rt: value},
      });
      expectSignedIn(renewed);
      expect((await t.login(OTHER_SCAN)).token).to.be.a('string');
    });
  });

  describe('design: a stored secret that cannot be trusted is refused (503, no session, nothing counted)', () => {
    it("another user's sealed secret copied onto the account", async () => {
      const t = await encryptedApp();
      const attackerSecret = await t.enrol(OTHER_SCAN);
      await t.enrol(SCAN);
      const {mfaSecret} = await t.user(OTHER_SCAN);
      await t.repo.updateUser((await t.user(SCAN)).id, {mfaSecret});
      expectUnavailable(await t.signIn(SCAN, t.code(attackerSecret)));
      expect(await t.failedEntries()).to.have.length(0);
      // the owner of that secret still signs in
      expectSignedIn(await t.signIn(OTHER_SCAN, t.code(attackerSecret)));
    });

    it('an altered sealed secret', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const {id, mfaSecret} = await t.user(SCAN);
      await t.repo.updateUser(id, {mfaSecret: flipped(mfaSecret, -20)});
      expectUnavailable(await t.signIn(SCAN, t.code(secret)));
      expect(await t.failedEntries()).to.have.length(0);
    });

    it('a plain secret written into the database while identity runs', async () => {
      const t = await encryptedApp();
      const secret = await t.enrolPlain(SCAN);
      expectUnavailable(await t.signIn(SCAN, t.code(secret)));
      expect(await t.failedEntries()).to.have.length(0);
    });

    it('a plain pending secret, at the first authenticator code and at an invitation', async () => {
      const t = await encryptedApp();
      const planted = generateSecret();
      const step = await t.setupStep(SCAN);
      await t.repo.updateUser((await t.user(SCAN)).id, {
        pendingMfaSecret: planted,
      });
      expectUnavailable(await t.sendCode(step.challenge, t.code(planted)));
      expect((await t.user(SCAN)).mfaEnrolled).to.equal(false);

      const {email, token} = await t.invite();
      await t.accept(token);
      await t.repo.updateUser((await t.user(email)).id, {
        pendingMfaSecret: planted,
      });
      expectUnavailable(await t.accept(token, t.code(planted)));
      expect((await t.user(email)).status).to.equal('Invited');
    });

    it('a user with an authenticator whose secret was erased is not let in either', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      await t.repo.updateUser((await t.user(SCAN)).id, {mfaSecret: null});
      expectInvalidCode(await t.signIn(SCAN, t.code(secret)));
    });
  });

  describe('design, order of checks: parallel wrong codes with a slow vault are still limited (CB-101)', () => {
    it('12 wrong codes at the same time on one challenge: 5 are judged, then the challenge is void', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const challenge = await t.challengeFor(SCAN);
      const wrong = t.wrongCode(secret);
      t.keyring.delayMs = SLOW_MS;
      const responses = await Promise.all(
        Array.from({length: 12}, () => t.sendCode(challenge, wrong)),
      );
      expect(responses.map(res => res.statusCode)).to.deep.equal(
        Array(12).fill(401),
      );
      expect(judgedWrong(responses)).to.equal(5);
      expectRefused(
        await t.sendCode(challenge, t.code(secret)),
        401,
        'Too many wrong codes: sign in again',
      );
    });

    it('20 wrong codes at the same time over 4 challenges: 10 are judged, then the user is locked', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const wrong = t.wrongCode(secret);
      const challenges = [];
      for (let i = 0; i < 4; i++) {
        challenges.push(await t.challengeFor(SCAN));
      }
      t.keyring.delayMs = SLOW_MS;
      const responses = await Promise.all(
        challenges.flatMap(challenge =>
          Array.from({length: 5}, () => t.sendCode(challenge, wrong)),
        ),
      );
      expect(judgedWrong(responses)).to.equal(10);
      const locked = responses.filter(res => res.statusCode === 429);
      expect(locked).to.have.length(10);
      const right = await t.signIn(SCAN, t.code(secret));
      expect(right.statusCode, right.body).to.equal(429);
    });

    it('14 wrong codes at the same time on an invitation: 10 are judged, then the right code is refused', async () => {
      const t = await encryptedApp();
      const {email, token} = await t.invite();
      const {secret} = (await t.accept(token)).json();
      const wrong = t.wrongCode(secret);
      t.keyring.delayMs = SLOW_MS;
      const responses = await Promise.all(
        Array.from({length: 14}, () => t.accept(token, wrong)),
      );
      expect(judgedWrong(responses)).to.equal(10);
      const right = await t.accept(token, t.code(secret));
      expect(right.statusCode, right.body).to.equal(429);
      expect((await t.user(email)).status).to.equal('Invited');
    });
  });

  describe('a code is still accepted once with encryption on (CB-104)', () => {
    it('a replayed code is refused, the next one signs in', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const code = t.code(secret);
      expectSignedIn(await t.signIn(SCAN, code));
      expectInvalidCode(await t.signIn(SCAN, code));
      t.clock.advance(STEP_MS);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });

    it('the code that set up the authenticator, or accepted the invitation, is refused at the next sign-in', async () => {
      const t = await encryptedApp();
      const step = await t.setupStep(SCAN);
      const code = t.code(step.secret);
      expectSignedIn(await t.sendCode(step.challenge, code));
      expectInvalidCode(await t.signIn(SCAN, code));

      const {email, token} = await t.invite();
      const {secret} = (await t.accept(token)).json();
      const res = await t.accept(token, t.code(secret));
      expect(res.statusCode, res.body).to.equal(200);
      expectInvalidCode(await t.signIn(email, t.code(secret), NEW_PASSWORD));
    });

    it('the same right code sent twice at the same time with a slow vault: one session', async () => {
      const t = await encryptedApp();
      const secret = await t.enrol(SCAN);
      const code = t.code(secret);
      const challenges = [
        await t.challengeFor(SCAN),
        await t.challengeFor(SCAN),
      ];
      t.keyring.delayMs = SLOW_MS;
      const responses = await Promise.all(
        challenges.map(challenge => t.sendCode(challenge, code)),
      );
      const signedIn = responses.filter(res => res.statusCode === 200);
      expect(signedIn).to.have.length(1);
    });

    for (const [title, demoMfaKey, secondStatus] of [
      ['with the test-only key a seeded demo user may reuse it', DEMO_KEY, 200],
      ['without the key a seeded demo user may not', undefined, 401],
    ]) {
      it(title, async () => {
        const repo = createMemoryRepo();
        const keyring = createControlledKeyring();
        await seedIdentity(repo, {
          demoPassword: PASSWORD,
          demoMfaKey: DEMO_KEY,
          mfaSecrets: createMfaSecrets(keyring),
        });
        const t = await makeApp({
          repo,
          mfa: true,
          mfaSecrets: createMfaSecrets(keyring),
          config: {demoMfaKey},
        });
        const code = codeFor(demoMfaSecret(DEMO_KEY, SCAN), t.clock);
        const statuses = [];
        for (let i = 0; i < 2; i++) {
          const step1 = await t.app.inject({
            method: 'POST',
            url: '/auth/login',
            payload: {email: SCAN, password: PASSWORD},
          });
          const res = await t.app.inject({
            method: 'POST',
            url: '/auth/mfa',
            payload: {challenge: step1.json().challenge, code},
          });
          statuses.push(res.statusCode);
        }
        expect(statuses).to.deep.equal([200, secondStatus]);
      });
    }
  });

  describe('design, setting off: as before the change', () => {
    it('setting up, seeding and signing in store and read the plain secret', async () => {
      const t = await encryptedApp({encryption: false});
      const step = await t.setupStep(SCAN);
      expect((await t.user(SCAN)).pendingMfaSecret).to.equal(step.secret);
      expectSignedIn(await t.sendCode(step.challenge, t.code(step.secret)));
      expect((await t.user(SCAN)).mfaSecret).to.equal(step.secret);
      t.clock.advance(STEP_MS);
      expectSignedIn(await t.signIn(SCAN, t.code(step.secret)));

      const repo = createMemoryRepo();
      await seedIdentity(repo, {demoPassword: PASSWORD, demoMfaKey: DEMO_KEY});
      expect((await repo.getUserByEmail(SCAN)).mfaSecret).to.equal(
        demoMfaSecret(DEMO_KEY, SCAN),
      );
    });

    it('a secret sealed while encryption was on: 503, not a wrong code', async () => {
      const t = await encryptedApp({encryption: false});
      const on = createMfaSecrets(createControlledKeyring());
      const secret = await t.enrol(SCAN, (id, plain) => on.seal(id, plain));
      expectUnavailable(await t.signIn(SCAN, t.code(secret)));
      expect(await t.failedEntries()).to.have.length(0);
    });
  });

  // Runs only with a throwaway PostgreSQL database: IDENTITY_TEST_DATABASE_URL (its identity schema
  // is dropped and made again for each test).
  const pgUrl = process.env.IDENTITY_TEST_DATABASE_URL;
  (pgUrl ? describe : describe.skip)('Done when 4: on PostgreSQL', function () {
    this.timeout(60_000);
    let sequelize;
    before(() => {
      sequelize = new Sequelize(pgUrl, {logging: false});
    });
    after(() => sequelize.close());

    async function freshRepo() {
      await sequelize.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await ensureSchema(sequelize, SCHEMA);
      const repo = createSequelizeRepo(sequelize);
      await repo.sync();
      return repo;
    }

    /** Every row of every table of the identity schema, as text. */
    async function everyRow() {
      const [tables] = await sequelize.query(
        // as text: the column's own type (sql_identifier) comes back as an array, not a string
        'SELECT table_name::text AS table_name FROM information_schema.tables WHERE table_schema = :schema',
        {replacements: {schema: SCHEMA}},
      );
      const rows = [];
      for (const {table_name: table} of tables) {
        const [found] = await sequelize.query(
          `SELECT * FROM "${SCHEMA}"."${table}"`,
        );
        rows.push(JSON.stringify(found));
      }
      return rows.join('\n');
    }

    it("set up, by setup code and by invitation: no table holds the plain secret, and values of the vault's length are kept whole", async () => {
      const t = await encryptedApp({
        repo: await freshRepo(),
        keyring: createVaultShapedKeyring({version: 99999}),
      });
      const step = await t.setupStep(SCAN);
      const {email, token} = await t.invite();
      const {secret} = (await t.accept(token)).json();
      let rows = await everyRow();
      expect(rows).to.include('"pendingMfaSecret":"enc:v1:');
      expect(rows).to.not.include(step.secret);
      expect(rows).to.not.include(secret);

      expectSignedIn(await t.sendCode(step.challenge, t.code(step.secret)));
      const res = await t.accept(token, t.code(secret));
      expect(res.statusCode, res.body).to.equal(200);
      rows = await everyRow();
      expect(rows).to.include('"mfaSecret":"enc:v1:');
      expect(rows).to.not.include(step.secret);
      expect(rows).to.not.include(secret);

      t.clock.advance(STEP_MS);
      expectSignedIn(await t.signIn(SCAN, t.code(step.secret)));
      expectSignedIn(await t.signIn(email, t.code(secret), NEW_PASSWORD));
    });

    it('secrets from before the change are encrypted, once, and their users sign in with the same app', async () => {
      const t = await encryptedApp({repo: await freshRepo()});
      const secret = await t.enrolPlain(SCAN);
      expect(await everyRow()).to.include(secret);
      expect(await encryptStoredMfaSecrets(t.repo, t.mfaSecrets)).to.deep.equal(
        {encrypted: 1},
      );
      const {mfaSecret} = await t.user(SCAN);
      expect(await everyRow()).to.not.include(secret);
      expect(await encryptStoredMfaSecrets(t.repo, t.mfaSecrets)).to.deep.equal(
        {encrypted: 0},
      );
      expect((await t.user(SCAN)).mfaSecret).to.equal(mfaSecret);
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });

    it('every secret encrypted again: stored values change, users still sign in', async () => {
      const keyring = createVaultShapedKeyring();
      const t = await encryptedApp({repo: await freshRepo(), keyring});
      const secret = await t.enrol(SCAN);
      keyring.rotate();
      expect(await reencryptMfaSecrets(t.repo, t.mfaSecrets)).to.deep.equal({
        encrypted: 1,
      });
      expect((await t.user(SCAN)).mfaSecret).to.include(':vault:v2:');
      expectSignedIn(await t.signIn(SCAN, t.code(secret)));
    });

    it('with the vault away: 503, nothing counted or changed, and the same code works afterwards', async () => {
      const t = await encryptedApp({repo: await freshRepo()});
      const step = await t.setupStep(SCAN);
      const code = t.code(step.secret);
      const before = await t.user(SCAN);
      t.keyring.goDown();
      expectUnavailable(await t.sendCode(step.challenge, code));
      expect(await t.user(SCAN)).to.deep.equal(before);
      expect(await t.failedEntries()).to.have.length(0);
      t.keyring.comeBack();
      expectSignedIn(await t.sendCode(step.challenge, code));
    });

    it("another user's sealed secret and a plain one are refused", async () => {
      const t = await encryptedApp({repo: await freshRepo()});
      const attackerSecret = await t.enrol(OTHER_SCAN);
      await t.enrol(SCAN);
      const {mfaSecret} = await t.user(OTHER_SCAN);
      await t.repo.updateUser((await t.user(SCAN)).id, {mfaSecret});
      expectUnavailable(await t.signIn(SCAN, t.code(attackerSecret)));
      const plain = await t.enrolPlain(SCAN);
      expectUnavailable(await t.signIn(SCAN, t.code(plain)));
    });

    it('parallel wrong codes with a slow vault stop at 5, and a replayed code is refused', async () => {
      const t = await encryptedApp({repo: await freshRepo()});
      const secret = await t.enrol(SCAN);
      const code = t.code(secret);
      expectSignedIn(await t.signIn(SCAN, code));
      expectInvalidCode(await t.signIn(SCAN, code));
      const challenge = await t.challengeFor(SCAN);
      const wrong = t.wrongCode(secret);
      t.keyring.delayMs = SLOW_MS;
      const responses = await Promise.all(
        Array.from({length: 9}, () => t.sendCode(challenge, wrong)),
      );
      expect(judgedWrong(responses)).to.equal(5);
    });
  });
});
