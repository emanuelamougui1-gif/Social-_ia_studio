const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');

const E = process.env;
const app = express();
app.set('trust proxy', 1); // Render est derrière un proxy
app.use(express.json({ limit: '50kb' }));

// Seul index.html est public : le reste du projet n'est jamais exposé
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const cloudflareOk = () => Boolean(E.CLOUDFLARE_ACCOUNT_ID && E.CLOUDFLARE_API_TOKEN);

// Indique si les clés sont présentes (pas si le fournisseur répond)
app.get('/api/status', (req, res) => res.json({
  Gemini: Boolean(E.GEMINI_API_KEY),
  OpenRouter: Boolean(E.OPENROUTER_API_KEY),
  Cloudflare: cloudflareOk(),
  ElevenLabs: Boolean(E.ELEVENLABS_API_KEY),
  'Vidéo': false
}));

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

const route = (nom, traitement) => app.post(`/api/generate/${nom}`, async (req, res) => {
  try {
    res.json(await traitement(req.body || {}));
  } catch (e) {
    console.error(e.message);
    res.status(e.code && Number.isInteger(e.code) ? e.code : 502)
      .json({ error: e instanceof Erreur ? e.message : 'Le service d’IA ne répond pas. Réessaie.' });
  }
});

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
