const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool } = require('pg');
const scrypt = promisify(crypto.scrypt);

const E = process.env;
const app = express();
app.set('trust proxy', 1); // Render est derrière un proxy
app.use(express.json({ limit: '50kb' }));

// Seul index.html est public : le reste du projet n'est jamais exposé
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const cloudflareOk = () => Boolean(E.CLOUDFLARE_ACCOUNT_ID && E.CLOUDFLARE_API_TOKEN);

// Indique si les clés sont présentes (pas si le fournisseur répond)
app.get('/api/status', async (req, res) => res.json({
  'Base de données': await base().then(d => d.query('SELECT 1')).then(() => true, () => false),
  Gemini: Boolean(E.GEMINI_API_KEY),
  OpenRouter: Boolean(E.OPENROUTER_API_KEY),
  Cloudflare: cloudflareOk(),
  ElevenLabs: Boolean(E.ELEVENLABS_API_KEY),
  'Vidéo': false
}));

// Packs définis dans Render : TARIFS=credits:prix,credits:prix
app.get('/api/tarifs', (req, res) => res.json(
  (E.TARIFS || '').split(',').map(p => p.split(':').map(Number))
    .filter(p => p.length === 2 && p.every(n => Number.isInteger(n) && n > 0))
    .map(([credits, prix]) => ({ credits, prix }))
));

app.use('/api/generate', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: { error: 'Trop de demandes. Réessaie dans quelques minutes.' }
}));

class Erreur extends Error {
  constructor(message, code = 502) { super(message); this.code = code; }
}

async function appel(nom, url, options) {
  const r = await fetch(url, { ...options, signal: AbortSignal.timeout(50000) });
  if (!r.ok) {
    console.error(nom, r.status, (await r.text()).slice(0, 300));
    throw new Erreur(`${nom} a refusé la demande (code ${r.status}). Vérifie la clé, le modèle ou le quota.`);
  }
  return r;
}

function champ(body, nom, max = 3000, obligatoire = false) {
  const v = typeof body?.[nom] === 'string' ? body[nom].trim() : '';
  if (obligatoire && !v) throw new Erreur(`Le champ « ${nom} » est obligatoire.`, 400);
  if (v.length > max) throw new Erreur(`Le champ « ${nom} » est trop long (${max} caractères maximum).`, 400);
  return v;
}

async function gemini(prompt) {
  const modele = E.GEMINI_MODEL || 'gemini-3.8-flash';
  const r = await appel('Gemini', `https://generativelanguage.googleapis.com/v1beta/models/${modele}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': E.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
  });
  const j = await r.json();
  return j.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('');
}

async function openrouter(prompt) {
  const r = await appel('OpenRouter', 'https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${E.OPENROUTER_API_KEY}` },
    body: JSON.stringify({ model: E.OPENROUTER_MODEL || 'openrouter/free', messages: [{ role: 'user', content: prompt }] })
  });
  return (await r.json()).choices?.[0]?.message?.content;
}

// Essaie Gemini, puis OpenRouter en secours
async function texte(prompt) {
  const liste = [E.GEMINI_API_KEY && gemini, E.OPENROUTER_API_KEY && openrouter].filter(Boolean);
  if (!liste.length) throw new Erreur('Aucune clé Gemini ou OpenRouter n’est configurée.', 503);
  let derniere;
  for (const fournisseur of liste) {
    try {
      const resultat = await fournisseur(prompt);
      if (resultat) return resultat;
      derniere = new Erreur('Le fournisseur a renvoyé une réponse vide.');
    } catch (e) { derniere = e; }
  }
  throw derniere;
}

// ---------- Base de données, comptes et crédits ----------
const db = E.DATABASE_URL ? new Pool({ connectionString: E.DATABASE_URL, connectionTimeoutMillis: 15000 }) : null;
if (db) db.on('error', e => console.error('Base :', e.message));

let tables;
function base() {
  if (!db) return Promise.reject(new Erreur('La base de données n’est pas configurée.', 503));
  tables ||= db.query(`
    CREATE TABLE IF NOT EXISTS users (id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, mdp TEXT NOT NULL,
      credits INT NOT NULL DEFAULT 20 CHECK (credits >= 0), cree TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS sessions (jeton TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expire TIMESTAMPTZ NOT NULL);
    CREATE TABLE IF NOT EXISTS creations (id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      titre TEXT NOT NULL, texte TEXT NOT NULL, cree TIMESTAMPTZ DEFAULT now());
  `).catch(e => { tables = null; console.error('Base :', e.message); throw new Erreur('Base de données injoignable.', 503); });
  return tables.then(() => db);
}

const hacher = (mdp, sel) => scrypt(mdp, sel, 64).then(b => b.toString('hex'));
const empreinte = t => crypto.createHash('sha256').update(t).digest('hex');
const lireJeton = req => /(?:^|; )sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
const cookie = (res, val, age) => res.setHeader('Set-Cookie',
  `sid=${val}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${E.RENDER ? '; Secure' : ''}`);

async function utilisateur(req) {
  const jeton = lireJeton(req);
  if (!jeton) throw new Erreur('Connecte-toi dans l’onglet Compte.', 401);
  const r = await (await base()).query(
    'SELECT u.id, u.email, u.credits FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.jeton = $1 AND s.expire > now()',
    [empreinte(jeton)]);
  if (!r.rows[0]) throw new Erreur('Session expirée. Reconnecte-toi.', 401);
  return r.rows[0];
}

async function ouvrirSession(res, id) {
  const jeton = crypto.randomBytes(32).toString('hex');
  await db.query("INSERT INTO sessions VALUES ($1, $2, now() + interval '30 days')", [empreinte(jeton), id]);
  cookie(res, jeton, 2592000);
}

const gerer = fn => async (req, res) => {
  try { res.json(await fn(req, res)); }
  catch (e) {
    console.error(e.message);
    res.status(e instanceof Erreur ? e.code : 500).json({ error: e instanceof Erreur ? e.message : 'Erreur du serveur. Réessaie.' });
  }
};

function identifiants(b) {
  const email = champ(b, 'email', 200, true).toLowerCase();
  const mdp = typeof b.mdp === 'string' ? b.mdp : '';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Erreur('Adresse e-mail invalide.', 400);
  if (mdp.length < 8 || mdp.length > 100) throw new Erreur('Le mot de passe doit contenir de 8 à 100 caractères.', 400);
  return { email, mdp };
}

const limite = max => rateLimit({ windowMs: 60 * 60 * 1000, limit: max, message: { error: 'Trop d’essais. Réessaie plus tard.' } });

app.post('/api/register', limite(5), gerer(async (req, res) => {
  const { email, mdp } = identifiants(req.body || {});
  const bdd = await base();
  const sel = crypto.randomBytes(16).toString('hex');
  const r = await bdd.query('INSERT INTO users (email, mdp) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING RETURNING id',
    [email, `${sel}:${await hacher(mdp, sel)}`]);
  if (!r.rows[0]) throw new Erreur('Un compte existe déjà avec cet e-mail.', 409);
  await ouvrirSession(res, r.rows[0].id);
  return { ok: true };
}));

app.post('/api/login', limite(20), gerer(async (req, res) => {
  const { email, mdp } = identifiants(req.body || {});
  const u = (await (await base()).query('SELECT id, mdp FROM users WHERE email = $1', [email])).rows[0];
  const [sel, attendu] = (u?.mdp || '0:').split(':');
  const recu = await hacher(mdp, sel);
  if (!u || recu !== attendu) throw new Erreur('E-mail ou mot de passe incorrect.', 401);
  await ouvrirSession(res, u.id);
  return { ok: true };
}));

async function changerMdp(id, mdp) {
  const sel = crypto.randomBytes(16).toString('hex');
  await db.query('UPDATE users SET mdp = $2 WHERE id = $1', [id, `${sel}:${await hacher(mdp, sel)}`]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [id]); // déconnecte tous les appareils
}

app.post('/api/password', limite(10), gerer(async (req, res) => {
  const u = await utilisateur(req);
  const ancien = String(req.body?.ancien || '').slice(0, 100);
  const nouveau = typeof req.body?.nouveau === 'string' ? req.body.nouveau : '';
  if (nouveau.length < 8 || nouveau.length > 100) throw new Erreur('Le nouveau mot de passe doit contenir de 8 à 100 caractères.', 400);
  const [sel, attendu] = (await db.query('SELECT mdp FROM users WHERE id = $1', [u.id])).rows[0].mdp.split(':');
  if (await hacher(ancien, sel) !== attendu) throw new Erreur('Mot de passe actuel incorrect.', 400);
  await changerMdp(u.id, nouveau);
  await ouvrirSession(res, u.id);
  return { ok: true };
}));

app.post('/api/admin/password', gerer(async req => {
  await exigerAdmin(req);
  const id = Number(req.body?.id);
  const u = Number.isInteger(id) && (await db.query('SELECT email FROM users WHERE id = $1', [id])).rows[0];
  if (!u) throw new Erreur('Utilisateur introuvable.', 404);
  if (estAdmin(u.email)) throw new Erreur('Change ton propre mot de passe dans Compte.', 400);
  const mdp = crypto.randomBytes(6).toString('hex');
  await changerMdp(id, mdp);
  return { mdp };
}));

app.get('/api/history', gerer(async req => {
  const u = await utilisateur(req);
  return (await db.query('SELECT id, titre, texte, cree FROM creations WHERE user_id = $1 ORDER BY id DESC LIMIT 50', [u.id])).rows;
}));

// Chaque requête filtre sur user_id : personne ne touche aux textes d'un autre
app.put('/api/history/:id', gerer(async req => {
  const u = await utilisateur(req);
  const texte = String(req.body?.texte || '').slice(0, 40000);
  await db.query('UPDATE creations SET texte = $3 WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, u.id, texte]);
  return { ok: true };
}));

app.delete('/api/history/:id', gerer(async req => {
  const u = await utilisateur(req);
  await db.query('DELETE FROM creations WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, u.id]);
  return { ok: true };
}));

app.post('/api/logout', gerer(async (req, res) => {
  const jeton = lireJeton(req);
  if (jeton) await (await base()).query('DELETE FROM sessions WHERE jeton = $1', [empreinte(jeton)]);
  cookie(res, '', 0);
  return { ok: true };
}));

app.get('/api/me', gerer(async req => {
  const { email, credits } = await utilisateur(req);
  return { email, credits, admin: estAdmin(email), whatsapp: (E.WHATSAPP_NUMBER || '').replace(/\D/g, '') };
}));

// ---------- Administration ----------
const estAdmin = email => email === (E.ADMIN_EMAIL || '').trim().toLowerCase();
async function exigerAdmin(req) {
  if (!estAdmin((await utilisateur(req)).email)) throw new Erreur('Accès réservé à l’administrateur.', 403);
}

app.get('/api/admin/users', gerer(async req => {
  await exigerAdmin(req);
  const total = (await db.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
  const users = (await db.query('SELECT id, email, credits, cree FROM users ORDER BY id DESC LIMIT 100')).rows;
  return { total, users };
}));

app.post('/api/admin/credits', gerer(async req => {
  await exigerAdmin(req);
  const id = Number(req.body?.id), ajout = Number(req.body?.ajout);
  if (!Number.isInteger(id) || !Number.isInteger(ajout) || !ajout || Math.abs(ajout) > 10000)
    throw new Erreur('Indique un nombre entier entre -10000 et 10000, différent de 0.', 400);
  const r = await db.query('UPDATE users SET credits = GREATEST(0, credits + $2) WHERE id = $1 RETURNING credits', [id, ajout]);
  if (!r.rows[0]) throw new Erreur('Utilisateur introuvable.', 404);
  return { credits: r.rows[0].credits };
}));

const COUTS = { text: 1, script: 2, image: 5, audio: 5, video: 0 };

// Les crédits sont réservés avant la génération, puis rendus si elle échoue
const route = (nom, traitement) => app.post(`/api/generate/${nom}`, gerer(async req => {
  const u = await utilisateur(req);
  const cout = COUTS[nom];
  const r = await db.query('UPDATE users SET credits = credits - $2 WHERE id = $1 AND credits >= $2 RETURNING id', [u.id, cout]);
  if (!r.rows[0]) throw new Erreur('Crédits insuffisants.', 402);
  try {
    const sortie = await traitement(req.body || {});
    if (sortie.text) {
      const titre = String(req.body?.sujet || 'Texte').slice(0, 60);
      // Un échec d'enregistrement ne doit pas faire perdre le texte généré
      sortie.sid = await db.query('INSERT INTO creations (user_id, titre, texte) VALUES ($1, $2, $3) RETURNING id', [u.id, titre, sortie.text])
        .then(r => r.rows[0].id, e => { console.error('Historique :', e.message); });
    }
    return sortie;
  } catch (e) {
    await db.query('UPDATE users SET credits = credits + $2 WHERE id = $1', [u.id, cout]);
    throw e instanceof Erreur ? e : new Erreur('Le service d’IA ne répond pas. Réessaie.');
  }
}));

route('text', async b => ({
  text: await texte(`Tu es un expert des réseaux sociaux. Rédige un contenu prêt à publier, sans inventer de faits, de prix ni de témoignages.
Plateforme : ${champ(b, 'plateforme', 50)}
Type : ${champ(b, 'type', 80)}
Sujet : ${champ(b, 'sujet', 3000, true)}
Ton : ${champ(b, 'ton', 50)}
Langue : ${champ(b, 'langue', 30)}
Public : ${champ(b, 'public', 200)}
Marque : ${champ(b, 'marque', 1500)}`)
}));

route('script', async b => ({
  text: await texte(`Écris en français (sauf demande contraire) un script vidéo.
Format : ${champ(b, 'format', 50)}
Durée : ${champ(b, 'duree', 20)}
Sujet : ${champ(b, 'sujet', 3000, true)}
Structure : accroche, scènes numérotées avec narration et suggestions visuelles, conclusion, appel à l'action.`)
}));

route('image', async b => {
  const description = champ(b, 'description', 1500, true);
  if (!cloudflareOk()) throw new Erreur('Cloudflare n’est pas configuré.', 503);
  const tailles = { '9:16': [576, 1024], '16:9': [1024, 576], '1:1': [1024, 1024] };
  let [w, h] = tailles[b.format] || tailles['1:1'];
  if (b.qualite === 'Haute') { w = Math.round(w * 1.5); h = Math.round(h * 1.5); }
  const form = new FormData();
  form.append('prompt', `${description}. Style : ${champ(b, 'style', 50)}`);
  form.append('width', String(w));
  form.append('height', String(h));
  const r = await appel('Cloudflare', `https://api.cloudflare.com/client/v4/accounts/${E.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-2-klein-4b`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${E.CLOUDFLARE_API_TOKEN}` },
    body: form
  });
  const image = (await r.json()).result?.image;
  if (!image) throw new Erreur('Cloudflare n’a renvoyé aucune image.');
  const type = image.startsWith('iVBOR') ? 'png' : 'jpeg';
  return { url: `data:image/${type};base64,${image}` };
});

route('audio', async b => {
  const contenu = champ(b, 'texte', 2500, true);
  if (!E.ELEVENLABS_API_KEY) throw new Erreur('ElevenLabs n’est pas configuré.', 503);
  const voix = {
    'Masculine': E.VOICE_MASCULINE, 'Féminine': E.VOICE_FEMININE, 'Chaleureuse': E.VOICE_CHALEUREUSE,
    'Publicitaire': E.VOICE_PUBLICITAIRE, 'Professionnelle': E.VOICE_PROFESSIONNELLE
  }[b.voix];
  if (!voix) throw new Erreur('Aucun identifiant de voix n’est configuré pour ce choix.', 503);
  const speed = Math.min(1.2, Math.max(0.7, Number(b.vitesse) || 1));
  const r = await appel('ElevenLabs', `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voix)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'xi-api-key': E.ELEVENLABS_API_KEY },
    body: JSON.stringify({ text: contenu, model_id: 'eleven_multilingual_v2', voice_settings: { speed } })
  });
  return { url: `data:audio/mpeg;base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}` };
});

route('video', async () => {
  throw new Erreur('Aucun fournisseur de génération vidéo n’est connecté pour le moment.', 503);
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Route inconnue.' }));
app.use((err, req, res, next) => res.status(400).json({ error: 'Demande invalide.' }));

app.listen(E.PORT || 3000, () => console.log('Social AI Studio démarré'));
