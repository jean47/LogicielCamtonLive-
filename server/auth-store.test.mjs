import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { AuthError, createAuthStore } from './auth-store.mjs';

const SECRET = 'secret-de-test-suffisamment-long';

async function harness(t, { startAt = Date.now() } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'camton-auth-'));
  const sent = [];
  let clock = startAt;
  const store = createAuthStore({
    file: path.join(dir, 'accounts.json'),
    secret: SECRET,
    now: () => clock,
    mailer: { async sendCode({ to, code }) { sent.push({ to, code }); } },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    store,
    sent,
    dir,
    advance(ms) { clock += ms; },
    lastCode() { return sent[sent.length - 1]?.code; },
  };
}

const PASSWORD = 'motdepasse-solide';

test('inscription : un code part et le compte est créé', async (t) => {
  const { store, sent, lastCode, dir } = await harness(t);
  const result = await store.signup({ email: 'Jean@Example.com', password: PASSWORD });
  assert.equal(result.codeSent, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'jean@example.com');
  assert.match(lastCode(), /^\d{6}$/);

  const raw = JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8'));
  assert.ok(raw.accounts['jean@example.com'].hash);
  assert.equal(raw.accounts['jean@example.com'].hash.includes(PASSWORD), false);
  assert.equal(raw.codes['jean@example.com'].hash.includes(lastCode()), false);
});

test('inscription : adresse invalide et mot de passe trop court refusés', async (t) => {
  const { store } = await harness(t);
  await assert.rejects(() => store.signup({ email: 'pas-une-adresse', password: PASSWORD }), (error) => error.code === 'invalid-email');
  await assert.rejects(() => store.signup({ email: 'a@b.fr', password: 'court' }), (error) => error.code === 'weak-password');
});

test('inscription : une adresse déjà prise est refusée', async (t) => {
  const { store } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  await assert.rejects(() => store.signup({ email: 'jean@example.com', password: PASSWORD }), (error) => error.code === 'email-taken');
});

test('le code reçu ouvre une session, une seule fois', async (t) => {
  const { store, lastCode } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  const session = await store.verify({ email: 'jean@example.com', code: lastCode() });
  assert.match(session.token, /^[0-9a-f]{64}$/);
  assert.equal(session.account.email, 'jean@example.com');
  const profile = await store.me(session.token);
  assert.equal(profile.email, 'jean@example.com');
  await assert.rejects(() => store.verify({ email: 'jean@example.com', code: lastCode() }), (error) => error.code === 'code-expired');
});

test('un mauvais code est refusé puis bloqué après cinq essais', async (t) => {
  const { store, lastCode } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(() => store.verify({ email: 'jean@example.com', code: '000000' }), (error) => error.code === 'bad-code');
  }
  await assert.rejects(() => store.verify({ email: 'jean@example.com', code: lastCode() }), (error) => error.code === 'too-many-attempts');
});

test('un code expiré ne marche plus', async (t) => {
  const { store, lastCode, advance } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  advance(11 * 60 * 1000);
  await assert.rejects(() => store.verify({ email: 'jean@example.com', code: lastCode() }), (error) => error.code === 'code-expired');
});

test('connexion : mot de passe vérifié, code renvoyé, mauvais mot de passe refusé', async (t) => {
  const { store, sent, lastCode } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  await assert.rejects(() => store.login({ email: 'jean@example.com', password: 'faux-mot-de-passe' }), (error) => error.code === 'bad-credentials');
  await assert.rejects(() => store.login({ email: 'inconnu@example.com', password: PASSWORD }), (error) => error.code === 'bad-credentials');
  await store.login({ email: 'jean@example.com', password: PASSWORD });
  assert.equal(sent.length, 2);
  const session = await store.verify({ email: 'jean@example.com', code: lastCode() });
  assert.ok(session.token);
});

test('six demandes de code en quinze minutes sont bloquées', async (t) => {
  const { store } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  for (let index = 0; index < 4; index += 1) await store.login({ email: 'jean@example.com', password: PASSWORD });
  await assert.rejects(() => store.login({ email: 'jean@example.com', password: PASSWORD }), (error) => error.code === 'rate-limited');
});

test('la déconnexion invalide la session', async (t) => {
  const { store, lastCode } = await harness(t);
  await store.signup({ email: 'jean@example.com', password: PASSWORD });
  const { token } = await store.verify({ email: 'jean@example.com', code: lastCode() });
  await store.logout(token);
  await assert.rejects(() => store.me(token), (error) => error.code === 'unauthorized');
});

test('un jeton inconnu est refusé', async (t) => {
  const { store } = await harness(t);
  await assert.rejects(() => store.me('jeton-invente'), (error) => error instanceof AuthError && error.status === 401);
});
