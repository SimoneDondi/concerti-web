// sw.js — service worker: apre l'app anche senza rete, mostra i promemoria push.

// ───────────────────────── Copia offline ─────────────────────────
// In cache c'è una copia completa dell'app: index.html e tutto ciò che carica,
// librerie comprese. L'elenco dei file si legge da index.html, quindi qui non c'è
// nulla da aggiornare quando si aggiunge un file o si alza un ?v=.
// I dati (IndexedDB), Supabase e Ticketmaster non passano da qui.
const CACHE = 'concerti-app';
const APP = new URL('./', self.location).href;
const CDN = 'https://unpkg.com/'; // versione esatta nell'URL: il contenuto non cambia mai
const NET_TIMEOUT = 3000; // rete presente ma inutilizzabile (es. folla ai cancelli): si apre la copia

function assetsOf(html) {
  const refs = html.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g);
  return [...new Set([...refs].map(m => new URL(m[1], APP).href))];
}

// no-cache: chiede sempre al server se c'è una versione nuova (GitHub Pages dichiara 10 minuti)
async function fetchApp() {
  const res = await fetch(APP, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`index.html: HTTP ${res.status}`);
  return res;
}

// Sostituisce la copia solo quando ogni file è arrivato per intero: se la rete cade
// a metà di un aggiornamento resta quella di prima, completa.
async function store(res) {
  const cache = await caches.open(CACHE);
  const prev = await cache.match(APP);
  const urls = assetsOf(await res.clone().text());
  const fresh = await Promise.all(urls.map(async (url) => {
    const fixed = url.startsWith(CDN);
    if (fixed && await cache.match(url, { ignoreVary: true })) return null;
    const r = await fetch(url, { cache: fixed ? 'default' : 'no-cache' });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    await r.clone().arrayBuffer(); // fetch si risolve alle intestazioni: aspetta tutto il contenuto
    return [url, r];
  }));
  // i file della versione precedente restano un giro: una pagina appena aperta può averne ancora bisogno
  const keep = new Set([APP, ...urls, ...(prev ? assetsOf(await prev.text()) : [])]);
  for (const f of fresh) if (f) await cache.put(f[0], f[1]);
  await cache.put(APP, res);
  for (const req of await cache.keys()) if (!keep.has(req.url)) await cache.delete(req);
}

async function openApp(net) {
  const cached = await caches.match(APP);
  if (!cached) return net;
  return Promise.race([net.catch(() => cached), new Promise(r => setTimeout(r, NET_TIMEOUT, cached))]);
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (e.request.mode === 'navigate') {
    const page = url.origin + url.pathname;
    if (page !== APP && page !== APP + 'index.html') return;
    const net = fetchApp();
    e.waitUntil(net.then(res => store(res.clone())).catch(err => console.warn('copia offline non aggiornata', err)));
    e.respondWith(openApp(net));
  } else if (url.href.startsWith(APP) || url.href.startsWith(CDN)) {
    e.respondWith(caches.match(e.request, { ignoreVary: true }).then(hit => hit || fetch(e.request)));
  }
});

// se la copia non riesce si installa comunque (servono le push): ci riprova alla prossima apertura
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(fetchApp().then(store).catch(err => console.warn('copia offline non creata', err)));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ───────────────────────── Promemoria push ─────────────────────────
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(data.title || 'Concerti', {
    body: data.body || '',
    icon: 'icon-180.png',
    tag: data.tag,
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const w = wins.find(c => 'focus' in c);
    return w ? w.focus() : self.clients.openWindow('./');
  }));
});
