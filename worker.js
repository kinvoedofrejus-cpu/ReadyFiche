// ReadyFiche : commande, paiement FedaPay et livraison des fiches
import BASE from './catalog.js';
import INFO_BASE from './prepare-base.js';
import { signature } from './signer.js';

const CLASSES = ['Maternelle', 'CI', 'CP', 'CE1', 'CE2', 'CM1', 'CM2'];
// Code de l'espace admin (reste sur le serveur, jamais envoyé aux visiteurs)
const CODE_ADMIN = '1996';
// Code personnel : commande gratuite avec n'importe quel nom (reste sur le serveur)
const CODE_GRATUIT = 'Naelis@96';
// Clé secrète FedaPay (reste sur le serveur). Un secret Cloudflare du même nom la remplace.
const CLE_FEDAPAY = 'sk_live_l3GUpcaOycWM6WS9tB1LsIz_';
const ID = /^[A-Za-z0-9-]{1,60}$/;
const ACOMPTE = 50; // achat à crédit : pourcentage payé à la commande
const DELAI = 21; // jours laissés pour rembourser le solde (3 semaines)
const echeance = date => new Date(Date.parse(date) + DELAI * 86400000).toISOString();

// Fiches ajoutées ou modifiées depuis l'espace admin (rangées dans Workers KV)
async function ajouts(env) {
  const o = await env.FICHES.get('catalogue.json', 'json');
  return o || {};
}
async function catalogue(env) {
  const tout = {};
  for (const [id, x] of Object.entries(BASE)) tout[id] = { ...x };
  for (const [id, x] of Object.entries(await ajouts(env))) tout[id] = { ...tout[id], ...x, titre: x.m ? `${x.m} ${x.c}` : tout[id]?.titre };
  return tout;
}
const propre = (s, n) => String(s || '').replace(/[<>&"`]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

async function admin(request, env, url) {
  const attendu = env.ADMIN_PASSWORD || CODE_ADMIN;
  // 5 erreurs par connexion et 30 au total par jour : au-delà, l'accès est bloqué jusqu'au lendemain
  const cle = `essais/${new Date().toISOString().slice(0, 10)}`, ip = request.headers.get('cf-connecting-ip') || '?';
  const essais = await env.FICHES.get(cle, 'json') || { total: 0, ips: {} };
  if (essais.total >= 30 || essais.ips[ip] >= 5) return json({ erreur: 'Trop d\'essais. Réessayez demain.' }, 429);
  if (await hmac(env, 'admin:' + decodeURIComponent(request.headers.get('x-admin') || '')) !== await hmac(env, 'admin:' + attendu)) {
    essais.total++; essais.ips[ip] = (essais.ips[ip] || 0) + 1;
    await env.FICHES.put(cle, JSON.stringify(essais), { expirationTtl: 172800 });
    return json({ erreur: 'Code incorrect.' }, 401);
  }
  const p = url.pathname.slice('/api/admin/'.length);
  if (p === 'liste') return json(await catalogue(env));
  if (p === 'prix' && request.method === 'POST') {
    const nouveaux = await request.json(), liste = await ajouts(env);
    for (const [i, v] of Object.entries(nouveaux)) {
      const prix = Math.round(Number(v));
      if (!ID.test(i) || !(BASE[i] || liste[i]) || !(prix >= 100 && prix <= 1000000)) return json({ erreur: 'Prix invalide (100 F au minimum).' }, 400);
      liste[i] = { ...liste[i], prix };
    }
    await env.FICHES.put('catalogue.json', JSON.stringify(liste)); // une seule écriture pour tous les prix
    return json({ ok: true });
  }
  if (p === 'debloquer' && request.method === 'POST') {
    const ref = String((await request.json()).ref || '').trim();
    if (!/^RF-[0-9a-f-]{6,20}$/i.test(ref)) return json({ erreur: 'Numéro de commande invalide.' }, 400);
    const c = await (await verrou(env, 'RF' + ref.slice(2).toLowerCase(), 'raz')).json();
    if (!c.lien) return json({ erreur: 'Aucune commande avec ce numéro.' }, 404);
    return json(c);
  }
  if (p === 'ventes') return json(await ventes(env));
  if (p === 'solde' && request.method === 'POST') {
    const d = await request.json(), v = await vente(env, 'vente-lire', { ref: String(d.ref || '') });
    if (!v.credit) return json({ erreur: 'Commande à crédit introuvable.' }, 404);
    const maj = d.action === 'effacer' && v.solde ? { matricule: '', npi: '' }
      : d.action === 'regle' && !v.solde && v.statut === 'approved' ? { solde: true, soldeDate: new Date().toISOString(), soldeMode: 'manuel' } : null;
    if (!maj) return json({ erreur: 'Action impossible sur cette commande.' }, 400);
    await vente(env, 'vente-champs', { ref: v.ref, maj });
    return json({ ok: true });
  }
  if (p === 'codes') {
    const tous = await codes(env);
    if (request.method === 'GET') { const u = await usages(env); return json(Object.entries(tous).map(([code, x]) => ({ code, ...x, utilise: u[code] || 0 }))); }
    const d = await request.json(), code = String(d.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,20}$/.test(code)) return json({ erreur: 'Code : 3 à 20 lettres, chiffres ou tirets.' }, 400);
    if (request.method === 'DELETE') { delete tous[code]; await carnet(env, 'codes-usages', 'oublier', { code }); }
    else {
      const v = Math.round(Number(d.v)), max = d.max ? Math.round(Number(d.max)) : null, fin = d.fin || null;
      if (!['pct', 'fixe', 'credit'].includes(d.type) || d.type !== 'credit' && !(v >= 1 && v <= (d.type === 'pct' ? 100 : 1000000))) return json({ erreur: 'Réduction invalide (1 à 100 %, ou un montant en F).' }, 400);
      if (max !== null && !(max >= 1)) return json({ erreur: 'Nombre d\'utilisations invalide.' }, 400);
      if (fin && !/^\d{4}-\d{2}-\d{2}$/.test(fin)) return json({ erreur: 'Date invalide.' }, 400);
      tous[code] = { type: d.type, v: d.type === 'credit' ? ACOMPTE : v, max, fin };
    }
    await env.FICHES.put('codes.json', JSON.stringify(tous));
    return json({ ok: true });
  }
  const id = url.searchParams.get('id') || '';
  if (!ID.test(id)) return json({ erreur: 'Identifiant invalide.' }, 400);
  if (p === 'fichier' && request.method === 'PUT') {
    const genre = url.searchParams.get('genre');
    const cle = genre === 'pdf' ? `pdf/${id}` : ['1', '2'].includes(genre) ? `apercu/${id}-${genre}` : null;
    if (!cle) return json({ erreur: 'Type de fichier invalide.' }, 400);
    // une version neuve à chaque envoi : l'ancienne reste intacte jusqu'à la publication
    const version = `${cle}-${Date.now()}`;
    await env.FICHES.put(version, request.body);
    return json({ cle: version });
  }
  if (p === 'pack' && request.method === 'POST') {
    const d = await request.json(), liste = await ajouts(env);
    const actuel = { ...BASE[id], ...liste[id] };
    const maj = { ...liste[id] };
    if (d.prix !== undefined) {
      const prix = Math.round(Number(d.prix));
      if (!(prix >= 100 && prix <= 1000000)) return json({ erreur: 'Prix invalide (100 F au minimum).' }, 400);
      maj.prix = prix;
    }
    if (d.masque !== undefined) maj.masque = !!d.masque;
    if (d.pdf !== undefined) {
      if (!CLASSES.includes(d.c) || !propre(d.m, 60)) return json({ erreur: 'Classe ou matière invalide.' }, 400);
      if (![d.pdf, d.img1].every(k => typeof k === 'string' && k.includes(`/${id}-`))) return json({ erreur: 'Fichiers manquants.' }, 400);
      const info = {};
      for (const k of ['nom', 'par', 'police', 'racine', 'taille', 'prev', 'long']) {
        if (!Number.isInteger(d.info?.[k]) || d.info[k] < 0) return json({ erreur: 'PDF non préparé.' }, 400);
        info[k] = d.info[k];
      }
      await env.FICHES.put(`info/${id}-${info.long}`, JSON.stringify(info));
      Object.assign(maj, { c: d.c, m: propre(d.m, 60), p: Math.round(Number(d.p)) || 1, pdf: d.pdf, img1: d.img1, img2: d.img2 || null, by: d.by || null, info: `info/${id}-${info.long}`, masque: false });
    }
    if (!maj.prix && !actuel.prix) return json({ erreur: 'Indiquez un prix.' }, 400);
    liste[id] = maj;
    await env.FICHES.put('catalogue.json', JSON.stringify(liste));
    return json({ ok: true });
  }
  return json({ erreur: 'Inconnu.' }, 404);
}

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function hmac(env, texte) {
  const k = await crypto.subtle.importKey('raw', enc.encode(env.FEDAPAY_SECRET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(await crypto.subtle.sign('HMAC', k, enc.encode(texte)));
}
async function signer(env, commande) {
  const corps = b64(enc.encode(JSON.stringify(commande)));
  return corps + '.' + await hmac(env, corps);
}
async function lire(env, jeton) {
  const [corps, sig] = String(jeton || '').split('.');
  if (!corps || sig !== await hmac(env, corps)) return null;
  return JSON.parse(new TextDecoder().decode(unb64(corps)));
}
async function fedapay(env, chemin, init = {}) {
  const base = env.FEDAPAY_SECRET_KEY.startsWith('sk_live') ? 'https://api.fedapay.com/v1' : 'https://sandbox-api.fedapay.com/v1';
  const r = await fetch(base + chemin, { ...init, headers: { authorization: 'Bearer ' + env.FEDAPAY_SECRET_KEY, 'content-type': 'application/json' } });
  if (!r.ok) throw new Error('FedaPay ' + r.status + ' ' + await r.text());
  return r.json();
}
// La commande n'est livrée que si FedaPay lui-même confirme le paiement
async function verifier(env, url) {
  const c = await lire(env, url.searchParams.get('c'));
  const id = c?.dep || url.searchParams.get('id') || '';
  if (!c || !/^\d+$/.test(id)) return null;
  // commande gratuite : le jeton est signé par le serveur, aucun paiement à vérifier
  if (c.g === 1 && c.a === 0) return { commande: c, statut: 'approved', paye: true };
  const d = await fedapay(env, '/transactions/' + id);
  const t = d['v1/transaction'] || d;
  const liee = String(t.description || '').includes(c.o) && Number(t.amount) === c.a;
  if (!liee) return null;
  return { commande: c, statut: t.status, paye: t.status === 'approved' || t.status === 'transferred' };
}

async function creer(request, env, url) {
  const { packs, nom, code, client } = await request.json();
  const CATALOGUE = await catalogue(env);
  const ids = [...new Set(packs)].filter(i => Object.hasOwn(CATALOGUE, i) && !CATALOGUE[i].masque);
  const n = String(nom || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!ids.length || !n) return json({ erreur: 'Panier ou nom manquant.' }, 400);
  const total = ids.reduce((s, i) => s + CATALOGUE[i].prix, 0); // prix fixés par le serveur
  const r = await evaluer(request, env, code, total);
  if (r.erreur) return json({ erreur: r.erreur }, r.statut);
  const montant = r.net;
  // identité demandée pour un achat à crédit : gardée dans le registre, jamais dans l'adresse de la page
  let identite = null;
  if (r.credit) {
    identite = { matricule: propre(client?.matricule, 25), npi: String(client?.npi || '').replace(/\D/g, ''), tel: String(client?.tel || '').replace(/\D/g, '') };
    if (identite.matricule.length < 3) return json({ erreur: 'Saisissez votre matricule.' }, 400);
    if (!/^\d{10}$/.test(identite.npi)) return json({ erreur: 'Le NPI comporte 10 chiffres.' }, 400);
    if (!/^\d{8,15}$/.test(identite.tel)) return json({ erreur: 'Numéro WhatsApp invalide.' }, 400);
    if (client?.accord !== true) return json({ erreur: 'Cochez l\'engagement à payer le solde.' }, 400);
  }
  const o = 'RF-' + crypto.randomUUID().slice(0, 12);
  const commande = { o, ids, n, a: montant, ...(r.code ? { k: r.code } : {}), ...(montant === 0 ? { g: 1 } : {}), ...(r.credit ? { cr: total } : {}) };
  const jeton = await signer(env, commande);
  const fiche = { ref: o, date: new Date().toISOString(), nom: n, packs: ids.map(i => CATALOGUE[i].titre), total, montant, code: r.maitre ? 'PERSONNEL' : r.code || '' };
  if (montant === 0) {
    if (r.code && (await carnet(env, 'codes-usages', 'compter', { code: r.code, ref: o, max: r.max })).status === 409) return json({ erreur: 'Ce code a atteint son nombre maximum d\'utilisations.' }, 400);
    const lien = `${url.origin}/commande/${jeton}?id=0`;
    await env.VERROU.get(env.VERROU.idFromName(o)).fetch('https://verrou/garder', { method: 'POST', body: JSON.stringify({ lien, nom: n }) });
    await noter(env, 'vente-ajouter', { ...fiche, statut: 'approved' });
    return json({ url: lien });
  }
  const d = await fedapay(env, '/transactions', { method: 'POST', body: JSON.stringify({
    description: `ReadyFiche ${o}`, amount: montant, currency: { iso: 'XOF' }, callback_url: `${url.origin}/commande/${jeton}`,
  }) });
  const t = d['v1/transaction'] || d;
  await env.VERROU.get(env.VERROU.idFromName(o)).fetch('https://verrou/garder', { method: 'POST', body: JSON.stringify({ lien: `${url.origin}/commande/${jeton}?id=${t.id}`, nom: n }) });
  const ligne = { ...fiche, statut: 'pending', tx: String(t.id) };
  // à crédit, pas de paiement sans identité enregistrée
  if (r.credit) await vente(env, 'vente-ajouter', { ...ligne, ...identite, credit: true, reste: r.reste, echeance: echeance(fiche.date), solde: false, lien: `${url.origin}/commande/${jeton}?id=${t.id}` });
  else await noter(env, 'vente-ajouter', ligne);
  const lien = await fedapay(env, `/transactions/${t.id}/token`, { method: 'POST' });
  return json({ url: lien.url || lien['v1/token']?.url });
}

// Codes de réduction créés dans l'espace admin
const codes = async env => await env.FICHES.get('codes.json', 'json') || {};
const carnet = (env, nom, action, corps) => env.VERROU.get(env.VERROU.idFromName(nom)).fetch('https://verrou/' + action, { method: 'POST', body: JSON.stringify(corps) });
const usages = async env => (await carnet(env, 'codes-usages', 'usages', {})).json();
const aujourdhui = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10); // heure du Bénin

// Vérifie un code et calcule le montant à payer. 10 codes faux par jour et par connexion au maximum.
async function evaluer(request, env, saisi, total) {
  const code = String(saisi || '').trim().slice(0, 40);
  if (!code) return { net: total, remise: 0 };
  const essai = { cle: aujourdhui() + '/' + (request.headers.get('cf-connecting-ip') || '?'), max: 10 };
  if ((await carnet(env, 'codes-essais', 'bloque', essai)).status === 429) return { erreur: 'Trop de codes faux. Réessayez demain.', statut: 429 };
  if (await hmac(env, 'gratuit:' + code) === await hmac(env, 'gratuit:' + (env.FREE_CODE || CODE_GRATUIT))) return { net: 0, remise: total, maitre: true };
  const nom = code.toUpperCase(), tous = await codes(env), x = Object.hasOwn(tous, nom) ? tous[nom] : null;
  if (!x) { await carnet(env, 'codes-essais', 'rate', essai); return { erreur: 'Code inconnu.', statut: 400 }; }
  if (x.fin && aujourdhui() > x.fin) return { erreur: 'Ce code a expiré.', statut: 400 };
  if (x.max && ((await usages(env))[nom] || 0) >= x.max) return { erreur: 'Ce code a atteint son nombre maximum d\'utilisations.', statut: 400 };
  if (x.type === 'credit') {
    const acompte = Math.ceil(total * ACOMPTE / 100);
    if (total - acompte < 100) return { erreur: 'Montant trop faible pour un achat à crédit.', statut: 400 };
    return { credit: true, net: acompte, reste: total - acompte, remise: 0, code: nom, max: x.max || null };
  }
  let net = x.type === 'pct' ? total - Math.round(total * x.v / 100) : Math.max(0, total - x.v);
  if (net > 0 && net < 100) net = 100; // montant minimal payable
  return { net, remise: total - net, code: nom, max: x.max || null };
}

// Registre des ventes (consulté dans l'espace admin)
const vente = async (env, action, corps) => (await carnet(env, 'registre-ventes', action, corps)).json();
// Une erreur du registre ne doit jamais bloquer un client
const noter = (env, action, corps) => vente(env, action, corps).catch(e => console.error(e));

async function ventes(env) {
  const liste = await vente(env, 'ventes', {});
  // un client peut payer sans revenir sur le site : on redemande à FedaPay les paiements en attente (15 au maximum par consultation)
  const limite = Date.now() - 7 * 86400000;
  const attente = liste.filter(v => v.statut === 'pending' && v.tx && Date.parse(v.date) > limite && Date.now() - (v.vu || 0) > 60000)
    .sort((a, b) => (a.vu || 0) - (b.vu || 0)).slice(0, 15);
  for (const v of attente) {
    try {
      const d = await fedapay(env, '/transactions/' + v.tx), t = d['v1/transaction'] || d;
      v.statut = t.status === 'transferred' ? 'approved' : t.status;
      v.vu = Date.now();
      await noter(env, 'vente-maj', { ref: v.ref, statut: v.statut, vu: v.vu });
      if (v.statut === 'approved' && v.code) await carnet(env, 'codes-usages', 'compter', { code: v.code, ref: v.ref });
    } catch (e) { console.error(e); }
  }
  const soldes = liste.filter(v => v.credit && !v.solde && v.soldeTx?.length).slice(0, 8);
  for (const v of soldes) { try { Object.assign(v, await controlerSolde(env, v)); } catch (e) { console.error(e); } }
  return liste;
}

// Solde d'un achat à crédit : on ne croit que FedaPay
async function controlerSolde(env, v) {
  if (v.solde || !v.soldeTx?.length) return v;
  for (const tx of v.soldeTx) {
    const d = await fedapay(env, '/transactions/' + tx), t = d['v1/transaction'] || d;
    const desc = String(t.description || '');
    if ((t.status === 'approved' || t.status === 'transferred') && desc.includes(v.ref) && desc.includes('solde') && Number(t.amount) === v.reste) {
      const maj = { solde: true, soldeDate: new Date().toISOString(), soldeMode: 'FedaPay' };
      await vente(env, 'vente-champs', { ref: v.ref, maj });
      return { ...v, ...maj };
    }
  }
  return v;
}

async function payerSolde(env, url) {
  const p = await verifier(env, url);
  if (!p || !p.paye || !p.commande.cr) return json({ erreur: 'Commande introuvable.' }, 404);
  const c = p.commande;
  let v = await vente(env, 'vente-lire', { ref: c.o });
  if (!v.ref) return json({ erreur: 'Commande introuvable.' }, 404);
  v = await controlerSolde(env, v);
  if (v.solde) return json({ erreur: 'Le solde est déjà réglé.' }, 409);
  const jeton = await signer(env, { ...c, dep: c.dep || url.searchParams.get('id') });
  const d = await fedapay(env, '/transactions', { method: 'POST', body: JSON.stringify({
    description: `ReadyFiche ${c.o} solde`, amount: v.reste, currency: { iso: 'XOF' }, callback_url: `${url.origin}/commande/${jeton}`,
  }) });
  const t = d['v1/transaction'] || d;
  await vente(env, 'vente-champs', { ref: c.o, maj: { soldeTx: [...(v.soldeTx || []), String(t.id)].slice(-10) } });
  const lien = await fedapay(env, `/transactions/${t.id}/token`, { method: 'POST' });
  return json({ url: lien.url || lien['v1/token']?.url });
}

// Un téléchargement par fiche : réponses immédiates et sans doublon
export class Verrou {
  constructor(state) { this.s = state.storage; }
  async fetch(req) {
    const u = new URL(req.url), a = u.pathname.slice(1), pack = u.searchParams.get('pack');
    if (a === 'vente-ajouter') { const v = await req.json(), k = `v/${v.date}/${v.ref}`; await this.s.put(k, v); await this.s.put('i/' + v.ref, k); return json({}); }
    if (a === 'vente-maj') {
      const d = await req.json(), k = await this.s.get('i/' + d.ref), v = k && await this.s.get(k);
      if (v && v.statut !== 'approved') await this.s.put(k, { ...v, statut: d.statut, ...(d.vu ? { vu: d.vu } : {}) });
      return json({});
    }
    if (a === 'vente-lire' || a === 'vente-champs') {
      const d = await req.json(), k = await this.s.get('i/' + d.ref), v = k && await this.s.get(k);
      if (a === 'vente-champs' && v) await this.s.put(k, { ...v, ...d.maj });
      return json(v || {});
    }
    if (a === 'ventes') return json([...(await this.s.list({ prefix: 'v/', reverse: true, limit: 1000 })).values()]);
    if (a === 'bloque') { const d = await req.json(); return json({}, (await this.s.get('essai/' + d.cle) || 0) >= d.max ? 429 : 200); }
    if (a === 'rate') { const d = await req.json(), k = 'essai/' + d.cle; await this.s.put(k, (await this.s.get(k) || 0) + 1); return json({}); }
    if (a === 'usages') { const n = {}; for (const k of (await this.s.list({ prefix: 'use/' })).keys()) { const c = k.split('/')[1]; n[c] = (n[c] || 0) + 1; } return json(n); }
    if (a === 'compter') { // une commande ne compte qu'une fois
      const d = await req.json(), k = `use/${d.code}/${d.ref}`;
      if (!await this.s.get(k)) {
        if (d.max && (await this.s.list({ prefix: `use/${d.code}/` })).size >= d.max) return json({}, 409);
        await this.s.put(k, Date.now());
      }
      return json({});
    }
    if (a === 'oublier') { const d = await req.json(); for (const k of (await this.s.list({ prefix: `use/${d.code}/` })).keys()) await this.s.delete(k); return json({}); }
    if (a === 'liste') return json([...(await this.s.list({ prefix: 'fait/' })).keys()].map(k => k.slice(5)));
    if (a === 'garder') { await this.s.put('lien', await req.json()); return json({ ok: true }); }
    if (a === 'raz') { // réactive les téléchargements et redonne le lien du client
      const cles = [...(await this.s.list({ prefix: 'fait/' })).keys(), ...(await this.s.list({ prefix: 'cours/' })).keys()];
      for (const k of cles) await this.s.delete(k);
      return json(await this.s.get('lien') || {});
    }
    if (a === 'prendre') {
      if (await this.s.get('fait/' + pack) || Date.now() - (await this.s.get('cours/' + pack) || 0) < 600000) return json({}, 409);
      await this.s.put('cours/' + pack, Date.now());
    }
    if (a === 'fait') await this.s.put('fait/' + pack, Date.now());
    if (a === 'fait' || a === 'rendre') await this.s.delete('cours/' + pack);
    return json({ ok: true });
  }
}
const verrou = (env, commande, action, pack = '') => env.VERROU.get(env.VERROU.idFromName(commande)).fetch(`https://verrou/${action}?pack=${pack}`);

export default {
  async fetch(request, env, ctx) {
    if (!env.FEDAPAY_SECRET_KEY) env = { ...env, FEDAPAY_SECRET_KEY: CLE_FEDAPAY };
    const url = new URL(request.url), p = url.pathname;
    try {
      if (p === '/api/ping') return json({ app: 'readyfiche', pret: !!env.FEDAPAY_SECRET_KEY });
      if (p === '/api/catalogue') {
        const liste = await ajouts(env);
        return json(Object.entries(liste).map(([id, x]) => ({ id, prix: x.prix, masque: !!x.masque,
          ...(x.pdf ? { c: x.c, m: x.m, p: x.p, by: x.by || null, img: `/api/apercu?cle=${x.img1}`, img2: x.img2 ? `/api/apercu?cle=${x.img2}` : null } : {}) })));
      }
      if (p === '/api/apercu') {
        const cle = url.searchParams.get('cle') || '';
        const o = /^apercu\/[A-Za-z0-9-]+$/.test(cle) ? await env.FICHES.get(cle, 'stream') : null;
        return o ? new Response(o, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000' } }) : new Response('Introuvable', { status: 404 });
      }
      if (p.startsWith('/api/') && !env.FEDAPAY_SECRET_KEY) return json({ erreur: 'Paiement non configuré.' }, 503);
      if (p.startsWith('/api/admin/')) return await admin(request, env, url);
      if (p === '/api/commande' && request.method === 'POST') return await creer(request, env, url);
      if (p === '/api/solde' && request.method === 'POST') return await payerSolde(env, url);
      if (p === '/api/code' && request.method === 'POST') {
        const { code, packs } = await request.json(), liste = await catalogue(env);
        const total = [...new Set(packs)].filter(i => Object.hasOwn(liste, i) && !liste[i].masque).reduce((s, i) => s + liste[i].prix, 0);
        const r = await evaluer(request, env, code, total);
        return r.erreur ? json({ erreur: r.erreur }, r.statut) : json({ net: r.net, remise: r.remise, ...(r.credit ? { credit: true, reste: r.reste } : {}) });
      }
      if (p === '/api/statut' || p === '/api/fiche') {
        const v = await verifier(env, url);
        if (!v) return json({ erreur: 'Commande introuvable.' }, 404);
        const { commande: c, statut, paye } = v;
        const CATALOGUE = await catalogue(env);
        if (p === '/api/statut') {
          const deja = paye ? await (await verrou(env, c.o, 'liste')).json() : [];
          if (!c.g) await noter(env, 'vente-maj', { ref: c.o, statut: paye ? 'approved' : statut });
          if (paye && c.k && !c.g) await carnet(env, 'codes-usages', 'compter', { code: c.k, ref: c.o });
          let credit = null;
          if (c.cr && paye) {
            let v = await vente(env, 'vente-lire', { ref: c.o });
            v = v.ref ? await controlerSolde(env, v) : v;
            credit = { total: c.cr, acompte: c.a, reste: c.cr - c.a, solde: !!v.solde, echeance: v.date ? v.echeance || echeance(v.date) : '' };
          }
          return json({ statut, paye, credit, gratuit: !!c.g, ref: c.o, nom: c.n, packs: c.ids.map(i => ({ id: i, titre: CATALOGUE[i].titre, deja: deja.includes(i) })) });
        }
        const pack = url.searchParams.get('pack');
        if (!paye || !c.ids.includes(pack)) return json({ erreur: 'Paiement non confirmé.' }, 403);
        const x = CATALOGUE[pack];
        let corps;
        if (x.pdf) corps = await env.FICHES.get(x.pdf, 'stream');
        else { const f = await env.ASSETS.fetch(new URL(`/_fiches/${pack}.pdf`, url.origin)); corps = f.ok ? f.body : null; }
        const info = x.pdf ? await env.FICHES.get(x.info, 'json') : INFO_BASE[pack];
        if (!corps || !info) return json({ erreur: 'Fichier introuvable.' }, 404);
        // le PDF préparé part toujours avec le nom de l'acheteur à la suite : il n'existe pas d'autre accès
        const fin = signature(c.n, info);
        if ((await verrou(env, c.o, 'prendre', pack)).status === 409) return json({ erreur: 'Fiche déjà téléchargée.' }, 409);
        const flux = new (globalThis.IdentityTransformStream || TransformStream)();
        ctx.waitUntil((async () => {
          await corps.pipeTo(flux.writable, { preventClose: true });
          const w = flux.writable.getWriter();
          await w.write(fin);
          await w.close();
          await verrou(env, c.o, 'fait', pack); // compté seulement si le fichier est parti en entier
        })().catch(async e => { console.error(e); await verrou(env, c.o, 'rendre', pack); }));
        return new Response(flux.readable, { headers: { 'content-type': 'application/pdf', 'cache-control': 'no-store' } });
      }
      // Liste blanche : les PDF ne sont jamais accessibles directement
      if (p.startsWith('/commande/')) return env.ASSETS.fetch(new URL('/', url.origin));
      if (p === '/admin') return env.ASSETS.fetch(new URL('/admin', url.origin));
      if (['/', '/index.html', '/admin.html', '/preparer.js', '/pdf-lib.esm.min.js', '/pdf.min.mjs', '/pdf.worker.min.mjs'].includes(p)) return env.ASSETS.fetch(request);
      return new Response('Introuvable', { status: 404 });
    } catch (e) {
      console.error(e);
      return json({ erreur: 'Service momentanément indisponible. Réessayez.' }, 502);
    }
  },
};
