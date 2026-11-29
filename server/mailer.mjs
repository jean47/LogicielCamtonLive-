// Envoi du code par e-mail. Deux transports : SMTP (nodemailer, installé dans
// server/) pour la production, et la console pour les tests et le développement.

function messageFor({ code, minutes }) {
  return {
    subject: `Camton Live — ton code : ${code}`,
    text: [
      'Bonjour,',
      '',
      `Voici ton code de connexion à Camton Live : ${code}`,
      '',
      `Il est valable ${minutes} minutes et ne sert qu’une fois.`,
      'Si tu n’es pas à l’origine de cette demande, ignore ce message : personne ne peut entrer sans ce code.',
      '',
      '— Camton Live',
    ].join('\n'),
  };
}

export function createConsoleMailer({ log = console.log } = {}) {
  return {
    name: 'console',
    async sendCode({ to, code, minutes }) {
      log(`[camton] code pour ${to} : ${code} (valable ${minutes} min)`);
    },
  };
}

export async function createSmtpMailer({ host, port, user, pass, from, secure = false }) {
  if (!host || !from) throw new Error('SMTP incomplet : renseigne SMTP_HOST et MAIL_FROM.');
  let nodemailer;
  try {
    nodemailer = await import('nodemailer');
  } catch {
    throw new Error('nodemailer est absent : lance `npm install` dans server/.');
  }
  const transport = nodemailer.default.createTransport({
    host,
    port: Number(port) || 587,
    secure: Boolean(secure),
    auth: user ? { user, pass } : undefined,
  });
  return {
    name: 'smtp',
    async sendCode({ to, code, minutes }) {
      const message = messageFor({ code, minutes });
      await transport.sendMail({ from, to, subject: message.subject, text: message.text });
    },
  };
}

export async function createMailerFromEnv(env = process.env) {
  if (env.SMTP_HOST && env.MAIL_FROM) {
    return createSmtpMailer({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from: env.MAIL_FROM,
      secure: env.SMTP_SECURE === '1' || env.SMTP_SECURE === 'true',
    });
  }
  console.warn('[camton] Aucun SMTP configuré : les codes s’affichent dans la console du serveur.');
  return createConsoleMailer();
}
