# Comptes Camton Live

Serveur d'inscription et de connexion : mot de passe, puis **code à six chiffres envoyé
par e-mail**. Aucune dépendance obligatoire (Node 22), `nodemailer` seulement si tu
envoies par SMTP.

## Pourquoi un serveur

Une application de bureau ne peut pas envoyer d'e-mail toute seule : il faut un point
fixe qui garde les comptes, génère les codes et vérifie les mots de passe. C'est ce
dossier. Il ne stocke **aucune** clé de diffusion : celles-ci restent chiffrées sur le
poste, dans Camton Live.

## Démarrage local

```bash
cd server
npm install                       # nodemailer, facultatif
export CAMTON_AUTH_SECRET=$(openssl rand -hex 32)
export PORT=8787
node index.mjs                    # sans SMTP : les codes s'affichent dans la console
```

## Envoi réel des e-mails

Renseigne un fournisseur SMTP (Brevo, Scaleway, OVH, Gmail avec mot de passe
d'application…) :

```bash
export SMTP_HOST=smtp-relay.brevo.com
export SMTP_PORT=587
export SMTP_USER=...
export SMTP_PASS=...
export MAIL_FROM="Camton Live <compte@ton-domaine.fr>"
```

Sans ces variables, le serveur reste en mode console : pratique pour tester, inutile
en production.

## Mise en production

1. Un serveur Linux avec Node 22 et un nom de domaine (ex. `compte.camton.fr`).
2. Le service :

```ini
# /etc/systemd/system/camton-auth.service
[Unit]
Description=Camton Live auth
After=network.target

[Service]
WorkingDirectory=/opt/camton-auth
Environment=CAMTON_AUTH_SECRET=...   # 32 octets hex, à garder secret
Environment=CAMTON_DATA_DIR=/var/lib/camton-auth
Environment=SMTP_HOST=...
Environment=SMTP_USER=...
Environment=SMTP_PASS=...
Environment=MAIL_FROM=Camton Live <compte@camton.fr>
ExecStart=/usr/bin/node index.mjs
Restart=always
User=camton

[Install]
WantedBy=multi-user.target
```

3. TLS devant, par exemple Caddy :

```
compte.camton.fr {
    reverse_proxy 127.0.0.1:8787
}
```

4. Dans l'application, pointe le serveur : variable `CAMTON_API_URL=https://compte.camton.fr`
   ou fichier `auth.json` (`{"apiUrl":"https://compte.camton.fr"}`) dans le dossier de
   données de l'application (`%APPDATA%\LumaCast` sous Windows).

**Sans ce réglage, l'écran de compte reste masqué et l'application s'ouvre comme avant.**

## Ce que le serveur garantit

- mots de passe hachés avec scrypt et un sel par compte ;
- codes à six chiffres hachés (HMAC), valables 10 minutes, à usage unique, 5 essais ;
- 5 demandes de code par adresse et par quart d'heure ;
- jetons de session de 32 octets, stockés hachés, valables 30 jours ;
- fichier `accounts.json` en `0600`, écrit de façon atomique.

## Routes

| Route | Corps | Réponse |
|---|---|---|
| `POST /auth/signup` | `{email, password}` | `{codeSent}` |
| `POST /auth/login` | `{email, password}` | `{codeSent}` |
| `POST /auth/verify` | `{email, code}` | `{token, account}` |
| `GET /auth/me` | en-tête `Authorization: Bearer` | `{email, createdAt}` |
| `POST /auth/logout` | en-tête `Authorization: Bearer` | `{ok}` |
| `GET /health` | — | `{ok}` |

## Tests

```bash
cd server && npm test     # 10 tests : inscription, codes, blocages, sessions
```
