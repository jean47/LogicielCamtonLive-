import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const CODE_WINDOW_MS = 15 * 60 * 1000;
const CODE_WINDOW_MAX = 5;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PASSWORD_MIN = 10;

export class AuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
  }
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function hashPassword(password, salt) {
  return scryptSync(password, salt, 64).toString('hex');
}

function hashToken(token) {
  return createHmac('sha256', 'camton-session').update(token).digest('hex');
}

function hashCode(email, code, secret) {
  return createHmac('sha256', secret).update(`${email}:${code}`).digest('hex');
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

// Comptes, codes et sessions dans un seul fichier JSON, réécrit de façon atomique.
// Suffisant pour une bêta mono-instance ; le format reste lisible pour un export.
export function createAuthStore({
  file,
  secret,
  now = () => Date.now(),
  random = (size) => randomBytes(size),
  generateCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0'),
  mailer,
} = {}) {
  if (!file) throw new Error('Le chemin du fichier de comptes est obligatoire.');
  if (!secret || secret.length < 16) throw new Error('Le secret du serveur doit faire au moins 16 caractères.');

  let state = null;
  let writing = Promise.resolve();

  async function load() {
    if (state) return state;
    try {
      state = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      state = { accounts: {}, codes: {}, sessions: {}, limits: {} };
    }
    for (const key of ['accounts', 'codes', 'sessions', 'limits']) {
      if (!state[key] || typeof state[key] !== 'object') state[key] = {};
    }
    return state;
  }

  async function save() {
    const snapshot = JSON.stringify(state, null, 2);
    writing = writing.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temporary, file);
    });
    return writing;
  }

  function pruneExpired() {
    const stamp = now();
    for (const [email, code] of Object.entries(state.codes)) {
      if (code.expiresAt <= stamp) delete state.codes[email];
    }
    for (const [token, session] of Object.entries(state.sessions)) {
      if (session.expiresAt <= stamp) delete state.sessions[token];
    }
    for (const [key, limit] of Object.entries(state.limits)) {
      if (limit.resetAt <= stamp) delete state.limits[key];
    }
  }

  function checkLimit(key, max) {
    const stamp = now();
    const limit = state.limits[key];
    if (!limit || limit.resetAt <= stamp) {
      state.limits[key] = { count: 1, resetAt: stamp + CODE_WINDOW_MS };
      return;
    }
    if (limit.count >= max) {
      throw new AuthError('rate-limited', 'Trop de demandes de code. Réessaie dans quelques minutes.', 429);
    }
    limit.count += 1;
  }

  async function sendCode(email, account) {
    const code = generateCode();
    state.codes[email] = {
      hash: hashCode(email, code, secret),
      expiresAt: now() + CODE_TTL_MS,
      attempts: 0,
    };
    await mailer.sendCode({ to: email, code, minutes: CODE_TTL_MS / 60000, account });
  }

  async function signup({ email, password }) {
    await load();
    pruneExpired();
    const address = normalizeEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) {
      throw new AuthError('invalid-email', 'Cette adresse e-mail n’a pas l’air valide.');
    }
    if (String(password || '').length < PASSWORD_MIN) {
      throw new AuthError('weak-password', `Le mot de passe doit faire au moins ${PASSWORD_MIN} caractères.`);
    }
    if (state.accounts[address]) {
      throw new AuthError('email-taken', 'Un compte existe déjà avec cette adresse. Connecte-toi.', 409);
    }
    checkLimit(`code:${address}`, CODE_WINDOW_MAX);
    const salt = random(16).toString('hex');
    state.accounts[address] = {
      email: address,
      salt,
      hash: hashPassword(password, salt),
      createdAt: new Date(now()).toISOString(),
      verified: false,
    };
    await sendCode(address, state.accounts[address]);
    await save();
    return { codeSent: true, expiresInMinutes: CODE_TTL_MS / 60000 };
  }

  async function login({ email, password }) {
    await load();
    pruneExpired();
    const address = normalizeEmail(email);
    const account = state.accounts[address];
    const refusal = new AuthError('bad-credentials', 'Adresse ou mot de passe incorrect.', 401);
    if (!account) throw refusal;
    if (!sameSecret(account.hash, hashPassword(String(password || ''), account.salt))) throw refusal;
    checkLimit(`code:${address}`, CODE_WINDOW_MAX);
    await sendCode(address, account);
    await save();
    return { codeSent: true, expiresInMinutes: CODE_TTL_MS / 60000 };
  }

  async function verify({ email, code }) {
    await load();
    pruneExpired();
    const address = normalizeEmail(email);
    const account = state.accounts[address];
    if (!account) throw new AuthError('bad-credentials', 'Adresse ou mot de passe incorrect.', 401);
    const entry = state.codes[address];
    if (!entry) throw new AuthError('code-expired', 'Ce code a expiré. Demande-en un nouveau.', 410);
    if (entry.attempts >= CODE_MAX_ATTEMPTS) {
      delete state.codes[address];
      await save();
      throw new AuthError('too-many-attempts', 'Trop d’essais sur ce code. Demande-en un nouveau.', 429);
    }
    if (!sameSecret(entry.hash, hashCode(address, String(code || '').trim(), secret))) {
      entry.attempts += 1;
      await save();
      throw new AuthError('bad-code', 'Ce code ne correspond pas. Vérifie le dernier message reçu.', 401);
    }
    delete state.codes[address];
    account.verified = true;
    account.lastLoginAt = new Date(now()).toISOString();
    const token = random(32).toString('hex');
    state.sessions[hashToken(token)] = { email: address, expiresAt: now() + SESSION_TTL_MS };
    await save();
    return { token, account: { email: account.email, createdAt: account.createdAt } };
  }

  async function me(token) {
    await load();
    pruneExpired();
    const session = state.sessions[hashToken(String(token || ''))];
    if (!session) throw new AuthError('unauthorized', 'Session expirée. Reconnecte-toi.', 401);
    const account = state.accounts[session.email];
    if (!account) throw new AuthError('unauthorized', 'Session expirée. Reconnecte-toi.', 401);
    return { email: account.email, createdAt: account.createdAt, expiresAt: new Date(session.expiresAt).toISOString() };
  }

  async function logout(token) {
    await load();
    const key = hashToken(String(token || ''));
    if (state.sessions[key]) {
      delete state.sessions[key];
      await save();
    }
    return { ok: true };
  }

  return Object.freeze({ signup, login, verify, me, logout });
}
