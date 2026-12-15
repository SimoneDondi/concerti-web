// sync.jsx — backup e sincronizzazione su Supabase.
// Local-first: IndexedDB resta la fonte per la UI; il cloud è la copia di sicurezza.
// Ogni riga della tabella `concerti` è un concerto (payload completo, PDF incluso);
// le cancellazioni viaggiano come righe deleted=true (tombstone) per non far
// "risorgere" i concerti eliminati al merge successivo.

const SB_URL = 'https://lpvckprrcvxmkbyxukru.supabase.co';
const SB_KEY = 'sb_publishable_TOoDEHRcNKUy3xiKVLmSig_rTDLCTPR';
const sbClient = (typeof supabase !== 'undefined' && supabase.createClient)
  ? supabase.createClient(SB_URL, SB_KEY)
  : null; // CDN non raggiunto: l'app funziona comunque, solo senza backup

// ───────────────────────── Stato di sync (IndexedDB) ─────────────────────────
const META_KEY = 'concerti_meta_v1';
async function loadMeta() {
  const m = await idbGet(META_KEY).catch(() => null);
  return (m && typeof m === 'object') ? { tombstones: m.tombstones || {}, dirty: m.dirty || [] } : { tombstones: {}, dirty: [] };
}
function saveMeta(m) { return idbSet(META_KEY, m); }

// serializza le operazioni di sync per evitare push/merge sovrapposti
let syncQueue = Promise.resolve();
function enqueue(op) {
  syncQueue = syncQueue.then(op, op);
  return syncQueue;
}

const ts = (x) => (x ? Date.parse(x) || 0 : 0);

async function currentUser() {
  if (!sbClient) return null;
  const { data } = await sbClient.auth.getSession();
  return (data && data.session && data.session.user) || null;
}

// ───────────────────────── Motore ─────────────────────────
async function pushDirty(list) {
  if (!sbClient || !(await currentUser())) return;
  const meta = await loadMeta();
  if (!meta.dirty.length) return;
  const rows = [];
  for (const id of meta.dirty) {
    if (meta.tombstones[id]) {
      rows.push({ id, payload: {}, updated_at: meta.tombstones[id], deleted: true });
    } else {
      const c = list.find(x => x.id === id);
      if (c) {
        const stamped = c.updatedAt ? c : { ...c, updatedAt: new Date().toISOString() };
        rows.push({ id, payload: stamped, updated_at: stamped.updatedAt, deleted: false });
      }
    }
  }
  if (rows.length) {
    const { error } = await sbClient.from('concerti').upsert(rows, { onConflict: 'user_id,id' });
    if (error) throw error;
  }
  meta.dirty = [];
  await saveMeta(meta);
}

// Pull + merge (vince il più recente per updatedAt) + push delle differenze.
// Ritorna la lista fusa, o null se non loggati.
async function fullSync(localList) {
  if (!sbClient || !(await currentUser())) return null;
  const meta = await loadMeta();
  const now = new Date().toISOString();

  const { data: index, error } = await sbClient.from('concerti').select('id, updated_at, deleted');
  if (error) throw error;

  // Nota: i concerti senza updatedAt (dati pre-sync o seed di un dispositivo nuovo)
  // hanno timestamp 0 nei confronti: contro una versione cloud perdono sempre,
  // così i dati di esempio non sovrascrivono mai quelli veri.
  const localById = new Map(localList.map(c => [c.id, c]));
  const result = new Map(localById);
  const markDirty = (id) => { if (!meta.dirty.includes(id)) meta.dirty.push(id); };
  const toFetch = [];

  for (const row of index) {
    const mine = localById.get(row.id);
    const tomb = meta.tombstones[row.id];
    const rowT = ts(row.updated_at);
    if (row.deleted) {
      if (mine && ts(mine.updatedAt) > rowT) markDirty(row.id); // modifica locale più recente: ripubblica
      else { result.delete(row.id); delete meta.tombstones[row.id]; }
    } else if (tomb && ts(tomb) > rowT) {
      markDirty(row.id); // cancellazione locale da propagare
    } else if (!mine || rowT > ts(mine.updatedAt)) {
      toFetch.push(row.id); // versione server più recente (o concerto nuovo)
      delete meta.tombstones[row.id];
    } else if (rowT < ts(mine.updatedAt)) {
      markDirty(row.id); // versione locale più recente
    }
  }

  const serverIds = new Set(index.map(r => r.id));
  for (const c of localList) {
    if (!serverIds.has(c.id)) {
      // gli esempi di un'installazione nuova non sono concerti dell'utente: via, non sul cloud
      if (isUntouchedSample(c)) { result.delete(c.id); continue; }
      // mai visto dal server: timbra ora (se serve) e pubblica
      if (!c.updatedAt) result.set(c.id, { ...c, updatedAt: now });
      markDirty(c.id);
    }
  }
  for (const id of Object.keys(meta.tombstones)) {
    if (!serverIds.has(id)) { // mai arrivato al server: niente da cancellare lassù
      delete meta.tombstones[id];
      meta.dirty = meta.dirty.filter(d => d !== id);
    }
  }

  if (toFetch.length) {
    const { data: rows, error: e2 } = await sbClient.from('concerti').select('id, payload').in('id', toFetch);
    if (e2) throw e2;
    for (const r of rows) if (r.payload && r.payload.id) result.set(r.id, r.payload);
  }

  await saveMeta(meta);
  const merged = [...result.values()].sort((a, b) => ts(b.date) - ts(a.date));
  await pushDirty(merged);
  return merged;
}

// La sync parte da una fotografia della lista e può durare secondi: riporta sul
// risultato ciò che l'utente ha aggiunto, modificato o eliminato nel frattempo.
// (upsert crea sempre un oggetto nuovo, quindi basta confrontare i riferimenti)
function rebase(snapshot, current, merged) {
  const before = new Map(snapshot.map(c => [c.id, c]));
  const currentIds = new Set(current.map(c => c.id));
  const touched = current.filter(c => before.get(c.id) !== c);
  const touchedIds = new Set(touched.map(c => c.id));
  const removed = (id) => before.has(id) && !currentIds.has(id);
  return [...touched, ...merged.filter(c => !touchedIds.has(c.id) && !removed(c.id))];
}

// ───────────────────────── Hook per l'App ─────────────────────────
function useCloudSync(concerts, setConcerts) {
  const [user, setUser] = React.useState(null);
  const [status, setStatus] = React.useState(sbClient ? 'idle' : 'off');
  const [lastSync, setLastSync] = React.useState(null);
  const listRef = React.useRef(concerts);
  listRef.current = concerts;
  const pushTimer = React.useRef(null);
  const [offline, setOffline] = React.useState(!navigator.onLine);
  const pending = React.useRef(false); // sync saltata o fallita: da ripetere appena c'è rete

  React.useEffect(() => {
    if (!sbClient) return;
    sbClient.auth.getSession().then(({ data }) => setUser((data && data.session && data.session.user) || null));
    const { data: sub } = sbClient.auth.onAuthStateChange((_e, session) => setUser((session && session.user) || null));
    return () => sub.subscription.unsubscribe();
  }, []);

  // Senza rete non si tenta nulla: il rinnovo della sessione terrebbe occupata la coda
  // per decine di secondi. Le modifiche restano in dirty.
  const syncNow = React.useCallback(() => enqueue(async () => {
    pending.current = true;
    if (!navigator.onLine) return;
    if (!sbClient || !(await currentUser())) return;
    setStatus('sync');
    try {
      const snapshot = listRef.current;
      const merged = await fullSync(snapshot);
      if (merged) setConcerts(current => rebase(snapshot, current, merged));
      pending.current = false;
      setLastSync(new Date());
      setStatus('ok');
    } catch (e) {
      console.error('sync fallita', e);
      setStatus('error');
    }
  }), [setConcerts]);

  // full sync al login e a ogni avvio con sessione attiva
  const uid = user && user.id;
  React.useEffect(() => { if (uid) syncNow(); }, [uid, syncNow]);

  // recupera quando torna la rete, o al ritorno in primo piano (da sospesa l'app non riceve 'online')
  React.useEffect(() => {
    const onChange = () => {
      setOffline(!navigator.onLine);
      if (navigator.onLine && !document.hidden && pending.current) syncNow();
    };
    window.addEventListener('online', onChange);
    window.addEventListener('offline', onChange);
    document.addEventListener('visibilitychange', onChange);
    return () => {
      window.removeEventListener('online', onChange);
      window.removeEventListener('offline', onChange);
      document.removeEventListener('visibilitychange', onChange);
    };
  }, [syncNow]);

  const schedulePush = React.useCallback(() => {
    clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(() => enqueue(async () => {
      if (!navigator.onLine) { pending.current = true; return; }
      if (!(await currentUser())) return; // le modifiche restano in dirty per il prossimo login
      setStatus('sync');
      try { await pushDirty(listRef.current); setLastSync(new Date()); setStatus('ok'); }
      catch (e) { console.error('push fallito', e); pending.current = true; setStatus('error'); }
    }), 1500);
  }, []);

  const markChanged = React.useCallback((id) => enqueue(async () => {
    const meta = await loadMeta();
    delete meta.tombstones[id];
    if (!meta.dirty.includes(id)) meta.dirty.push(id);
    await saveMeta(meta);
  }).then(schedulePush), [schedulePush]);

  const markDeleted = React.useCallback((id) => enqueue(async () => {
    const meta = await loadMeta();
    meta.tombstones[id] = new Date().toISOString();
    if (!meta.dirty.includes(id)) meta.dirty.push(id);
    await saveMeta(meta);
  }).then(schedulePush), [schedulePush]);

  // la registrazione passa dalla edge function `signup` (account già confermato:
  // l'SMTP integrato di Supabase non consegna l'email di conferma fuori dal team)
  const signup = React.useCallback(async (email, password) => {
    const { error } = await sbClient.functions.invoke('signup', { body: { email, password } });
    if (error) {
      let m = error.message;
      try { const j = await error.context.json(); if (j && j.error) m = j.error; } catch (e) {}
      throw new Error(m);
    }
  }, []);

  return { available: !!sbClient, user, status: offline ? 'offline' : status, lastSync, syncNow, markChanged, markDeleted, signup,
    auth: sbClient ? sbClient.auth : null };
}

// ───────────────────────── UI: foglio backup/account ─────────────────────────
function SyncSheet({ open, onClose, sync }) {
  const [email, setEmail] = React.useState('');
  const [pw, setPw] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState('');
  const push = usePushReminders(sync.user);

  async function doAuth(mode) {
    if (!sync.auth || busy) return;
    const mail = email.trim().toLowerCase();
    if (!mail || pw.length < 6) { setMsg('Email e password (minimo 6 caratteri).'); return; }
    setBusy(true); setMsg('');
    try {
      if (mode === 'signup') {
        await sync.signup(mail, pw);
        const { error: e2 } = await sync.auth.signInWithPassword({ email: mail, password: pw });
        if (e2) throw e2;
      } else {
        const { error } = await sync.auth.signInWithPassword({ email: mail, password: pw });
        if (error) throw error;
      }
      setMsg(''); setPw('');
    } catch (e) {
      setMsg(/invalid login/i.test(e.message || '') ? 'Email o password sbagliate.' : ('Errore: ' + (e.message || e)));
    } finally { setBusy(false); }
  }

  const statusLabel = {
    off: 'Backup non disponibile (libreria non caricata)',
    idle: 'In attesa',
    sync: 'Sincronizzazione…',
    ok: 'Sincronizzato' + (sync.lastSync ? ` · ${fmtTime(sync.lastSync.toISOString())}` : ''),
    error: 'Errore di sincronizzazione — riprova',
    offline: 'Sei offline: il backup riparte da solo quando torna la rete',
  }[sync.status] || '';

  return (
    <Sheet open={open} onClose={onClose} title="Backup su cloud">
      <div style={{ padding: '0 16px 16px' }}>
        {!sync.available ? (
          <p className="key-help">La libreria di sync non si è caricata (sei offline?). Riapri l'app con una connessione attiva.</p>
        ) : sync.user ? (
          <React.Fragment>
            <p className="key-help">Accesso come <b>{sync.user.email}</b></p>
            <p className="key-help" style={{ opacity: 0.75 }}>{statusLabel}</p>
            <GlassButton accent onClick={sync.syncNow} disabled={sync.status === 'sync' || sync.status === 'offline'}
              style={{ width: '100%', height: 48, marginTop: 10 }}>
              <Icon name="cloud" size={18} /> Sincronizza ora
            </GlassButton>
            <ReminderSection push={push} />
            {/* i promemoria seguono l'account: uscendo, questo dispositivo smette di riceverli */}
            <button className="link-btn" style={{ width: '100%', marginTop: 12 }}
              onClick={async () => { if (push.state === 'on') await push.disable().catch(() => {}); await sync.auth.signOut(); }}>Esci dall'account</button>
          </React.Fragment>
        ) : sync.status === 'offline' ? (
          // senza rete una sessione scaduta non si può rinnovare: non far credere di essere usciti dall'account
          <p className="key-help">Sei offline. Concerti e biglietti restano sul telefono; per l'account e il backup serve la rete.</p>
        ) : (
          <React.Fragment>
            <p className="key-help">I concerti restano salvati sul telefono e in più vengono copiati sul cloud: se cambi telefono o perdi i dati, accedi e ritrovi tutto. Con l'accesso puoi anche attivare i promemoria la sera prima dei concerti.</p>
            <input className="inp" type="email" autoComplete="email" placeholder="email"
              value={email} onChange={e => setEmail(e.target.value)} style={{ marginTop: 10 }} />
            <input className="inp" type="password" autoComplete="current-password" placeholder="password (min 6)"
              value={pw} onChange={e => setPw(e.target.value)} style={{ marginTop: 8 }} />
            {msg && <p className="key-help" style={{ color: 'var(--accent)', marginTop: 8 }}>{msg}</p>}
            <GlassButton accent onClick={() => doAuth('login')} disabled={busy}
              style={{ width: '100%', height: 48, marginTop: 10 }}>Accedi</GlassButton>
            <button className="link-btn" style={{ width: '100%', marginTop: 10 }} disabled={busy}
              onClick={() => doAuth('signup')}>Prima volta? Crea l'account</button>
          </React.Fragment>
        )}
      </div>
    </Sheet>
  );
}

Object.assign(window, { useCloudSync, SyncSheet, sbClient });
