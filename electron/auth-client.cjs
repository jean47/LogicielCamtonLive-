const fs = require('node:fs');
const path = require('node:path');

// Client des comptes Camton Live. Tout passe par le processus principal : le jeton de
// session ne traverse jamais la page, et il est chiffré au repos par safeStorage.

const REQUEST_TIMEOUT_MS = 15_000;

function createAuthClient({ app, safeStorage, fetchImpl = fetch, env = process.env } = {}) {
  const userData = () => app.getPath('userData');
  const configFile = () => path.join(userData(), 'auth.json');
  const sessionFile = () => path.join(userData(), 'session.bin');

  function apiUrl() {
    const fromEnv = String(env.CAMTON_API_URL || '').trim();
    if (fromEnv) return fromEnv.replace(/\/+$/, '');
    try {
      const config = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
      return String(config.apiUrl || '').trim().replace(/\/+$/, '');
    } catch {
      return '';
    }
  }

  function readSession() {
    try {
      const raw = fs.readFileSync(sessionFile());
      const json = safeStorage?.isEncryptionAvailable?.()
        ? safeStorage.decryptString(raw)
        : raw.toString('utf8');
      const session = JSON.parse(json);
      return typeof session?.token === 'string' && session.token ? session : null;
    } catch {
      return null;
    }
  }

  function writeSession(session) {
    const json = JSON.stringify(session);
    const payload = safeStorage?.isEncryptionAvailable?.()
      ? safeStorage.encryptString(json)
      : Buffer.from(json, 'utf8');
    fs.mkdirSync(path.dirname(sessionFile()), { recursive: true });
    fs.writeFileSync(sessionFile(), payload, { mode: 0o600 });
  }

  function clearSession() {
    try { fs.unlinkSync(sessionFile()); } catch { /* déjà absent */ }
  }

  async function request(route, { method = 'POST', body, token } = {}) {
    const base = apiUrl();
    if (!base) throw new Error('Aucun serveur de comptes configuré.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(`${base}${route}`, {
        method,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const payload = text ? JSON.parse(text) : {};
      if (!response.ok) {
        const error = new Error(payload?.error?.message || `Le serveur a répondu ${response.status}.`);
        error.code = payload?.error?.code || 'http-error';
        throw error;
      }
      return payload;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('Le serveur de comptes ne répond pas. Vérifie ta connexion.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function status() {
    const base = apiUrl();
    if (!base) return { configured: false, signedIn: false, email: '' };
    const session = readSession();
    if (!session) return { configured: true, signedIn: false, email: '' };
    try {
      const profile = await request('/auth/me', { method: 'GET', token: session.token });
      return { configured: true, signedIn: true, email: profile.email, createdAt: profile.createdAt };
    } catch (error) {
      if (error.code === 'unauthorized') {
        clearSession();
        return { configured: true, signedIn: false, email: '' };
      }
      // Serveur injoignable : la session locale reste valable, on le signale.
      return { configured: true, signedIn: true, email: session.email || '', offline: true };
    }
  }

  async function signup(email, password) {
    return request('/auth/signup', { body: { email, password } });
  }

  async function login(email, password) {
    return request('/auth/login', { body: { email, password } });
  }

  async function verify(email, code) {
    const payload = await request('/auth/verify', { body: { email, code } });
    writeSession({ token: payload.token, email: payload.account?.email || email });
    return { email: payload.account?.email || email };
  }

  async function logout() {
    const session = readSession();
    clearSession();
    if (!session) return { ok: true };
    try {
      await request('/auth/logout', { token: session.token });
    } catch {
      // Le jeton local est déjà effacé : la déconnexion est effective ici.
    }
    return { ok: true };
  }

  return Object.freeze({ status, signup, login, verify, logout, apiUrl });
}

module.exports = { createAuthClient };
