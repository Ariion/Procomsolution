/**
 * Worker Cloudflare de procomsolution.fr
 *
 * Remplace les deux fonctions Vercel (api/contact.js et api/admin-endpoint.js)
 * et la redirection /article?id=... de vercel.json. Le reste du site est servi
 * directement par Cloudflare, sans passer par ce fichier (voir run_worker_first
 * dans wrangler.jsonc).
 *
 * Réglages non secrets : wrangler.jsonc (vars).
 * Secrets à poser dans Cloudflare (Settings → Variables and Secrets) :
 *   GITHUB_TOKEN     jeton fin, permission « Contents: read and write »
 *                    sur ce dépôt uniquement
 *   RESEND_API_KEY   (facultatif) ou BREVO_API_KEY, pour l'envoi du formulaire
 */

/* ───────────────────────────── utilitaires ───────────────────────────── */

function httpError(message, status) {
  const error = new Error(message);
  error.status = status || 400;
  return error;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** base64url → octets */
function b64urlBytes(value) {
  const b64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** texte UTF-8 → base64 */
function toBase64(text) {
  const bytes = encoder.encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** base64 (avec retours à la ligne GitHub) → texte UTF-8 */
function fromBase64(b64) {
  const bin = atob(String(b64 || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return decoder.decode(bytes);
}

/* ─────────────────────────── formulaire de contact ───────────────────── */

const MAX = { court: 120, long: 4000 };
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

function texte(valeur, max) {
  return String(valeur ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function echapper(v) {
  return String(v ?? '').replace(/[&<>"]/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

async function envoyerParResend(env, destinataire, expediteur, sujet, html, repondreA) {
  const reponse = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `Procom Solution <${expediteur}>`,
      to: [destinataire],
      reply_to: repondreA,
      subject: sujet,
      html,
    }),
  });
  if (!reponse.ok) throw new Error(`Resend : ${reponse.status} ${(await reponse.text()).slice(0, 180)}`);
}

async function envoyerParBrevo(env, destinataire, expediteur, sujet, html, repondreA, nom) {
  const reponse = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: { name: 'Procom Solution', email: expediteur },
      to: [{ email: destinataire }],
      replyTo: { email: repondreA, name: nom },
      subject: sujet,
      htmlContent: html,
    }),
  });
  if (!reponse.ok) throw new Error(`Brevo : ${reponse.status} ${(await reponse.text()).slice(0, 180)}`);
}

async function contact(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);

  const destinataire = env.CONTACT_TO || 'procomsolution23@gmail.com';
  const expediteurTech = env.CONTACT_FROM || 'onboarding@resend.dev';

  let corps = {};
  try { corps = await request.json(); } catch { corps = {}; }

  // Piège à robots : champ caché qu'un humain ne remplit jamais.
  if (texte(corps.site, 20)) return json({ envoye: true });

  const prenom = texte(corps.prenom, MAX.court);
  const nom = texte(corps.nom, MAX.court);
  const email = texte(corps.email, MAX.court);
  const sujet = texte(corps.sujet, MAX.court) || 'Message depuis le site';
  const message = String(corps.message ?? '').trim().slice(0, MAX.long);
  const page = texte(corps.page, 200);

  if (!email || !EMAIL.test(email)) return json({ error: 'Adresse e-mail invalide.' }, 400);
  if (!message) return json({ error: 'Le message est vide.' }, 400);

  const expediteur = [prenom, nom].filter(Boolean).join(' ') || email;
  const html = `
    <p><strong>${echapper(expediteur)}</strong> &lt;${echapper(email)}&gt;</p>
    <p><em>Sujet :</em> ${echapper(sujet)}</p>
    <hr>
    <p style="white-space:pre-wrap">${echapper(message)}</p>
    ${page ? `<hr><p style="color:#888;font-size:12px">Envoyé depuis ${echapper(page)}</p>` : ''}`;
  const objet = `[Site] ${sujet} — ${expediteur}`;

  try {
    if (env.RESEND_API_KEY) {
      await envoyerParResend(env, destinataire, expediteurTech, objet, html, email);
    } else if (env.BREVO_API_KEY) {
      await envoyerParBrevo(env, destinataire, expediteurTech, objet, html, email, expediteur);
    } else {
      // Rien n'est configuré : la page bascule sur le lien mailto du visiteur.
      return json({ error: 'Envoi non configuré.', repli: 'mailto', destinataire }, 503);
    }
    return json({ envoye: true });
  } catch (err) {
    console.error('[contact]', err);
    return json({ error: "Le message n'a pas pu être envoyé.", repli: 'mailto', destinataire }, 502);
  }
}

/* ─────────────────────── module d'administration ────────────────────── */

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const FIRESTORE = 'https://firestore.googleapis.com/v1';
const GITHUB = 'https://api.github.com';
const BAKED_MARKER = 'name="admin-baked"';
const MAX_HTML = 1024 * 1024;

let jwksCache = null;
let jwksFetchedAt = 0;

async function googleKeys() {
  if (jwksCache && Date.now() - jwksFetchedAt < 12 * 3600 * 1000) return jwksCache;
  const response = await fetch(JWKS_URL);
  if (!response.ok) throw httpError('Clés Google indisponibles.', 503);
  jwksCache = (await response.json()).keys || [];
  jwksFetchedAt = Date.now();
  return jwksCache;
}

/** Vérifie un jeton d'identité Firebase et retourne son uid. */
async function verifyIdToken(token, projectId) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw httpError('Jeton mal formé.', 401);
  const [rawHeader, rawPayload, rawSignature] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(decoder.decode(b64urlBytes(rawHeader)));
    payload = JSON.parse(decoder.decode(b64urlBytes(rawPayload)));
  } catch {
    throw httpError('Jeton illisible.', 401);
  }

  if (header.alg !== 'RS256' || !header.kid) throw httpError('Algorithme de signature refusé.', 401);

  const jwk = (await googleKeys()).find((k) => k.kid === header.kid);
  if (!jwk) throw httpError('Clé de signature inconnue.', 401);

  let key;
  try {
    key = await crypto.subtle.importKey(
      'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    );
  } catch {
    throw httpError('Clé de signature illisible.', 500);
  }

  const verified = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlBytes(rawSignature), encoder.encode(`${rawHeader}.${rawPayload}`),
  );
  if (!verified) throw httpError('Signature invalide.', 401);

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw httpError('Jeton émis pour un autre projet.', 401);
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw httpError('Émetteur inattendu.', 401);
  if ((payload.exp || 0) < now) throw httpError('Jeton expiré.', 401);
  if ((payload.iat || 0) > now + 300) throw httpError('Jeton daté dans le futur.', 401);
  if (!payload.sub) throw httpError('Jeton sans utilisateur.', 401);

  return String(payload.sub);
}

/** Le compte a-t-il le droit d'écrire sur ce site ? (règles Firestore) */
async function assertCanEdit(token, uid, projectId, siteId) {
  const base = `${FIRESTORE}/projects/${projectId}/databases/(default)/documents`;
  const headers = { Authorization: `Bearer ${token}` };

  const [member, superadmin] = await Promise.all([
    fetch(`${base}/sites/${encodeURIComponent(siteId)}/members/${encodeURIComponent(uid)}`, { headers })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch(`${base}/superadmins/${encodeURIComponent(uid)}`, { headers })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);

  if (superadmin && superadmin.fields) return 'superadmin';

  const role = member && member.fields && member.fields.role && member.fields.role.stringValue;
  if (role === 'owner' || role === 'editor') return role;

  throw httpError('Compte non autorisé sur ce site.', 403);
}

/* ─────────────────────────────── dépôt GitHub ───────────────────────── */

function repoConfig(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    throw httpError("L'écriture n'est pas configurée : GITHUB_TOKEN ou GITHUB_REPO manquant.", 500);
  }
  return { token: env.GITHUB_TOKEN, repo: env.GITHUB_REPO, branch: env.GITHUB_BRANCH || 'main' };
}

function github(env, path, options = {}) {
  const { token, repo } = repoConfig(env);
  return fetch(`${GITHUB}/repos/${repo}/contents/${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'procomsolution-worker',
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
}

async function readFile(env, relative) {
  const { branch } = repoConfig(env);
  const response = await github(env, `${encodeURI(relative)}?ref=${encodeURIComponent(branch)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw httpError(`Lecture impossible (${response.status}).`, 502);
  const data = await response.json();
  if (Array.isArray(data)) throw httpError('Ce chemin est un dossier.', 400);
  return { text: fromBase64(data.content), sha: data.sha };
}

async function writeFile(env, relative, contents, message) {
  const { branch } = repoConfig(env);
  // Deux publications rapprochées peuvent se croiser : on relit et on réessaie une fois.
  for (let essai = 0; essai < 2; essai += 1) {
    const existing = await readFile(env, relative);
    const response = await github(env, encodeURI(relative), {
      method: 'PUT',
      body: JSON.stringify({
        message,
        content: toBase64(contents),
        branch,
        ...(existing ? { sha: existing.sha } : {}),
      }),
    });
    if (response.ok) return true;
    if (response.status !== 409 || essai === 1) {
      const detail = await response.text();
      throw httpError(`Écriture refusée par GitHub (${response.status}). ${detail.slice(0, 160)}`, 502);
    }
  }
  return false;
}

async function deleteFile(env, relative, message) {
  const { branch } = repoConfig(env);
  const existing = await readFile(env, relative);
  if (!existing) return false;
  const response = await github(env, encodeURI(relative), {
    method: 'DELETE',
    body: JSON.stringify({ message, sha: existing.sha, branch }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw httpError(`Suppression refusée par GitHub (${response.status}). ${detail.slice(0, 160)}`, 502);
  }
  return true;
}

/* ──────────────────────────────── chemins ───────────────────────────── */

/** Résout un chemin de page (l'éditeur envoie souvent un chemin sans extension). */
function resolvePagePath(relative) {
  let chemin = String(relative || '').replace(/\\/g, '/').trim();
  chemin = chemin.replace(/^\/+/, '').replace(/\?.*$/, '').replace(/#.*$/, '');
  if (chemin === '') chemin = 'index.html';
  if (chemin.endsWith('/')) chemin += 'index.html';
  if (chemin.includes('..')) throw httpError('Chemin de page invalide.', 400);

  if (!/\.html?$/i.test(chemin)) {
    chemin = chemin.replace(/\/index$/, '') + '.html';
  }
  if (!/^[A-Za-z0-9/_-]+\.html?$/i.test(chemin)) throw httpError('Chemin de page invalide.', 400);
  if (chemin.startsWith('api/') || chemin.startsWith('admin/')) {
    throw httpError('Chemin de page réservé.', 400);
  }

  const source = chemin.replace(/\.html?$/i, '.src.html');
  return { file: chemin, source, sourceUrl: `/${source}` };
}

/* ──────────────────────────────── actions ───────────────────────────── */

const actions = {
  async check({ env, body }) {
    const paths = resolvePagePath(body.path || 'index.html');
    const page = await readFile(env, paths.file);
    return {
      bake: true,
      pageExists: !!page,
      writable: true,
      media: false,
      ia: false,
      iaEcrivable: false,
    };
  },

  async source({ env, body }) {
    const paths = resolvePagePath(body.path);
    const page = await readFile(env, paths.file);
    if (!page) throw httpError(`Page introuvable : ${paths.file}`, 404);

    const source = await readFile(env, paths.source);
    const dejaRegeneree = page.text.includes(BAKED_MARKER);

    if (!dejaRegeneree || !source) {
      await writeFile(env, paths.source, page.text, `Copie du code d'origine : ${paths.file}`);
      return { sourceUrl: paths.sourceUrl, refreshed: true };
    }
    return { sourceUrl: paths.sourceUrl, refreshed: false };
  },

  async page({ env, body }) {
    const paths = resolvePagePath(body.path);
    const html = String(body.html || '');

    if (html === '' || html.length > MAX_HTML) {
      throw httpError('Contenu HTML absent ou trop volumineux.', 400);
    }
    if (!html.includes(BAKED_MARKER)) {
      throw httpError('Le HTML reçu ne porte pas la marque du module.', 400);
    }
    if (!(await readFile(env, paths.source))) {
      throw httpError("Aucune copie du code d'origine : appelez d'abord action=source.", 409);
    }

    await writeFile(env, paths.file, html, `Publication : ${paths.file}`);
    return { written: true, bytes: encoder.encode(html).length, path: paths.file };
  },

  async create({ env, body }) {
    const cible = resolvePagePath(body.path);
    const depuis = resolvePagePath(body.from || 'index.html');

    if (await readFile(env, cible.file)) throw httpError('Une page porte déjà ce nom.', 409);

    const modele = (await readFile(env, depuis.source)) || (await readFile(env, depuis.file));
    if (!modele) throw httpError('Page modèle introuvable.', 404);

    await writeFile(env, cible.file, modele.text, `Nouvelle page : ${cible.file}`);
    return { created: true, path: cible.file };
  },

  async delete({ env, body }) {
    const paths = resolvePagePath(body.path);
    if (paths.file === 'index.html') {
      throw httpError("La page d'accueil ne peut pas être supprimée.", 400);
    }
    if (paths.file.startsWith('modeles/')) {
      throw httpError('Une page modèle ne se supprime pas depuis l’éditeur.', 400);
    }
    if (!(await readFile(env, paths.file))) throw httpError('Page introuvable.', 404);

    await deleteFile(env, paths.file, `Suppression : ${paths.file}`);
    await deleteFile(env, paths.source, `Suppression de la copie d'origine : ${paths.source}`);
    return { deleted: true, path: paths.file };
  },

  async config() {
    throw httpError(
      "La clé de rédaction se règle dans les variables et secrets Cloudflare, pas depuis l'éditeur.",
      501,
    );
  },
};

async function admin(request, env, url) {
  const cors = {
    'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405, cors);

  try {
    const name = String(url.searchParams.get('action') || '');
    const action = Object.prototype.hasOwnProperty.call(actions, name) ? actions[name] : null;
    if (!action) throw httpError('Action inconnue.', 404);

    const projectId = env.FIREBASE_PROJECT_ID;
    const siteId = env.SITE_ID;
    if (!projectId || !siteId) throw httpError('FIREBASE_PROJECT_ID ou SITE_ID manquant.', 500);

    const bearer = String(request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/i);
    if (!bearer) throw httpError('Authentification requise.', 401);

    const token = bearer[1].trim();
    const uid = await verifyIdToken(token, projectId);
    const role = await assertCanEdit(token, uid, projectId, siteId);

    let body = {};
    try { body = await request.json(); } catch { body = {}; }

    const result = await action({ env, body, uid, role });
    return json(result, 200, cors);
  } catch (error) {
    const status = error && error.status ? error.status : 500;
    if (status >= 500) console.error('[admin-endpoint]', error);
    return json({ error: error.message || 'Erreur interne.' }, status, cors);
  }
}

/* ────────────────── anciennes URL /article?id=... ───────────────────── */

const ARTICLES = {
  a1: '/entretien-xavier-carriou',
  a2: '/hyperacousie-dualite-du-silence',
  a3: '/entretien-azdine-ezzahti',
  a4: '/portrait-arnaud-deveze',
  a5: '/otite-enfant-que-faire',
  a6: '/entretien-avec-vincent-darrouzet',
};

function ancienArticle(url) {
  const id = url.searchParams.get('id');
  const cible = Object.prototype.hasOwnProperty.call(ARTICLES, id) ? ARTICLES[id] : '/portfolio';
  return Response.redirect(new URL(cible, url.origin).toString(), 301);
}

/* ──────────────────────────────── entrée ────────────────────────────── */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/contact') return contact(request, env);
    if (url.pathname === '/api/admin-endpoint') return admin(request, env, url);
    if (url.pathname === '/article') return ancienArticle(url);

    // Toute autre route d'API inconnue, ou tout ce qui arrive ici par erreur.
    if (url.pathname.startsWith('/api/')) return json({ error: 'Route inconnue.' }, 404);
    return env.ASSETS.fetch(request);
  },
};
