// Écran de compte : inscription, connexion, puis code à six chiffres reçu par e-mail.
// L'écran ne s'affiche que si un serveur de comptes est configuré (CAMTON_API_URL ou
// auth.json dans le dossier de données). Sans serveur, l'application s'ouvre comme avant.

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function createAuthScreen({ desktop, document: doc = document, onSignedIn, onError } = {}) {
  const gate = doc.querySelector('#authGate');
  if (!gate || !desktop?.authStatus) return { start: async () => ({ configured: false }) };

  const els = {
    form: doc.querySelector('#authForm'),
    eyebrow: doc.querySelector('#authEyebrow'),
    title: doc.querySelector('#authTitle'),
    copy: doc.querySelector('#authCopy'),
    emailField: doc.querySelector('#authEmailField'),
    email: doc.querySelector('#authEmail'),
    passwordField: doc.querySelector('#authPasswordField'),
    password: doc.querySelector('#authPassword'),
    codeField: doc.querySelector('#authCodeField'),
    code: doc.querySelector('#authCode'),
    message: doc.querySelector('#authMessage'),
    submit: doc.querySelector('#authSubmit'),
    switch: doc.querySelector('#authSwitch'),
  };

  let mode = 'signup';
  let step = 'credentials';
  let email = '';
  let busy = false;

  function say(text, kind = 'info') {
    els.message.textContent = text;
    els.message.dataset.kind = kind;
  }

  function render() {
    const verifying = step === 'verify';
    els.emailField.classList.toggle('hidden', verifying);
    els.passwordField.classList.toggle('hidden', verifying);
    els.codeField.classList.toggle('hidden', !verifying);
    els.switch.classList.toggle('hidden', verifying);
    els.eyebrow.textContent = verifying ? 'Vérification' : 'Compte';
    els.title.textContent = verifying ? 'Ton code est parti' : 'Ton compte Camton';
    els.copy.textContent = verifying
      ? `Saisis les six chiffres envoyés à ${email}. Le code vaut dix minutes et ne sert qu’une fois.`
      : 'Crée ton compte ou connecte-toi. Un code à six chiffres part par e-mail à chaque connexion.';
    els.submit.textContent = verifying ? 'Vérifier le code' : (mode === 'signup' ? 'Créer mon compte' : 'Se connecter');
    els.switch.textContent = mode === 'signup' ? 'J’ai déjà un compte' : 'Créer un compte';
    if (verifying) els.code.focus();
  }

  function open() {
    gate.classList.remove('hidden');
    doc.body.classList.add('auth-locked');
    render();
    (step === 'verify' ? els.code : els.email).focus();
  }

  function close() {
    gate.classList.add('hidden');
    doc.body.classList.remove('auth-locked');
  }

  async function submitCredentials() {
    const address = els.email.value.trim().toLowerCase();
    const password = els.password.value;
    if (!EMAIL_PATTERN.test(address)) { say('Cette adresse e-mail n’a pas l’air valide.', 'warning'); els.email.focus(); return; }
    if (password.length < 10) { say('Le mot de passe doit faire au moins 10 caractères.', 'warning'); els.password.focus(); return; }
    busy = true;
    els.submit.disabled = true;
    say('Envoi du code…');
    try {
      await (mode === 'signup' ? desktop.authSignup(address, password) : desktop.authLogin(address, password));
      email = address;
      step = 'verify';
      els.code.value = '';
      say(`Code envoyé à ${address}. Pense à regarder les indésirables.`, 'success');
      render();
    } catch (error) {
      say(error?.message || 'Le serveur n’a pas répondu. Réessaie.', 'warning');
      onError?.(error);
    } finally {
      busy = false;
      els.submit.disabled = false;
    }
  }

  async function submitCode() {
    const code = els.code.value.replace(/\D/g, '').slice(0, 6);
    if (code.length !== 6) { say('Le code fait six chiffres.', 'warning'); els.code.focus(); return; }
    busy = true;
    els.submit.disabled = true;
    say('Vérification…');
    try {
      const result = await desktop.authVerify(email, code);
      close();
      say('');
      await onSignedIn?.(result?.email || email);
    } catch (error) {
      say(error?.message || 'Ce code n’a pas été accepté.', 'warning');
      els.code.select();
      onError?.(error);
    } finally {
      busy = false;
      els.submit.disabled = false;
    }
  }

  els.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    if (step === 'verify') submitCode();
    else submitCredentials();
  });

  els.switch.addEventListener('click', () => {
    mode = mode === 'signup' ? 'login' : 'signup';
    els.password.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    say('');
    render();
    els.email.focus();
  });

  els.code.addEventListener('input', () => {
    els.code.value = els.code.value.replace(/\D/g, '').slice(0, 6);
  });

  async function start() {
    try {
      const status = await desktop.authStatus();
      if (!status?.configured) return status || { configured: false };
      if (!status.signedIn) { open(); return status; }
      close();
      await onSignedIn?.(status.email || '');
      return status;
    } catch {
      // Serveur injoignable : on ne bloque pas le studio pour autant.
      return { configured: false };
    }
  }

  return { start, open, close, getStep: () => ({ mode, step, email }) };
}
