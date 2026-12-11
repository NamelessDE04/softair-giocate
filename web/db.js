/* Collegamento al database (Firebase) di Airsoft Conflict.
   Raccolte:
   - utenti/{uid}                 { email, nome, callsign, team, squadra, codice }
   - team/{tid}                   { nome, logo, referente:{nome,tel}, referenteUid, squadre:[{id,nome}] }
   - inviti/{codice}              { team }          si legge solo conoscendo il codice
   - codiciTeam/{tid}             { codice }        lo vedono organizzatore e referente del team
   - conflitti/{cid}              { titolo, luogo, mapsUrl, ritrovo, inizio, fine, campo, fazioni[], team[], fazioneDi{}, comandanti{}, mappaDa, parcheggio{} }
   - conflitti/{cid}/bacheca      { tipo, titolo, testo, img, pubblica }
   - conflitti/{cid}/adesioni/{uid} { team, nome, si, t }
   - conflitti/{cid}/eventi       { tipo:'zona'|'ordine', uid, team(=fazione), pt, t, ... } */
(function () {
  'use strict';

  var C = window.S40_CONFIG || {};
  var api = { pronto: false };
  window.S40 = api;

  var fb = null, auth = null, db = null;
  var stato = { fase: 'carico', user: null, me: null, admin: false, dev: false, ruolo: 'truppa', permessi: null, errore: '' };

  // ---------- ruoli e permessi (la tabella la decide il developer, in config/permessi)
  var RUOLI = [['organizzatore', 'Organizzatore'], ['comandante', 'Comandante di fazione'], ['caposquadra', 'Caposquadra'], ['truppa', 'Truppa']];
  var PERMESSI = [
    ['Organizzazione', [
      ['conflitti', 'Creare e modificare conflict, bacheca e maglia radio (vede tutti i conflict)'],
      ['allenamenti', 'Creare e modificare gli allenamenti a porte chiuse'],
      ['mappe', 'Caricare e disegnare le cartine dei campi'],
      ['team', 'Creare, modificare ed eliminare team e codici'],
      ['giocatori', 'Modificare, spostare ed eliminare giocatori']]],
    ['Prima del conflict', [
      ['bachecaPrima', 'Leggere i post della bacheca prima della pubblicazione'],
      ['cartinaPrima', 'Vedere la cartina del campo prima della data'],
      ['parcheggioPrima', 'Vedere il parcheggio prima della data'],
      ['rosa', 'Vedere i giocatori del proprio team']]],
    ['In partita', [
      ['radio', 'Vedere la maglia radio della propria fazione'],
      ['ordini', 'Dare ordini alla propria fazione'],
      ['presenze', 'Vedere i compagni presenti in tutti i punti'],
      ['prova', 'Usare la mappa di prova']]],
    ['Dispositivi', [
      ['workbench', 'Usare Workbench: configurare bandiere, HQ, LoRa e ripetitori']]]
  ];
  var DEFAULT = {
    organizzatore: { workbench: true, conflitti: true, allenamenti: true, radio: true, mappe: true, team: true, giocatori: true, bachecaPrima: true, cartinaPrima: true, parcheggioPrima: true, rosa: true, ordini: true, presenze: true, prova: true },
    comandante: { radio: true, cartinaPrima: true, parcheggioPrima: true, rosa: true, ordini: true, presenze: true, prova: true },
    caposquadra: { radio: true, parcheggioPrima: true, rosa: true, presenze: true, prova: true },
    truppa: { radio: true, rosa: true, prova: true }
  };
  api.RUOLI = RUOLI; api.PERMESSI = PERMESSI; api.DEFAULT = DEFAULT;
  api.nomeRuolo = function (r) { if (r === 'developer') return 'Developer'; var x = RUOLI.filter(function (q) { return q[0] === r; })[0]; return x ? x[1] : 'Truppa'; };
  // può fare/vedere p? il developer può sempre tutto
  api.puo = function (p) {
    if (stato.dev) return true;
    var tab = stato.permessi || DEFAULT, r = tab[stato.ruolo] || {};
    // permessi aggiunti dopo che la tabella è stata salvata: valgono quelli predefiniti
    if (!(p in r)) return !!(DEFAULT[stato.ruolo] || {})[p];
    return r[p] === true;
  };
  api.permessi = function () { return JSON.parse(JSON.stringify(stato.permessi || DEFAULT)); };
  api.salvaPermessi = function (tab) { return db.collection('config').doc('permessi').set(tab); };
  var ascoltatori = [];
  function emetti() { ascoltatori.forEach(function (f) { try { f(stato); } catch (e) { console.error(e); } }); }
  api.onStato = function (f) { ascoltatori.push(f); f(stato); };
  api.stato = function () { return stato; };

  function isAdmin(u) { return !!(u && u.email && C.adminEmail && u.email.toLowerCase() === C.adminEmail.toLowerCase()); }

  api.avvia = function () {
    if (!window.firebase || !C.firebase) {
      stato.fase = 'errore'; stato.errore = 'Configurazione del database mancante.'; emetti(); return;
    }
    fb = window.firebase;
    fb.initializeApp(C.firebase);
    auth = fb.auth(); db = fb.firestore();
    try { db.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}
    var stopMe = null, stopPerm = null, stopPriv = null, stopPrivacy = null;
    auth.onAuthStateChanged(function (u) {
      if (stopMe) { stopMe(); stopMe = null; }
      if (stopPerm) { stopPerm(); stopPerm = null; }
      if (stopPriv) { stopPriv(); stopPriv = null; }
      if (stopPrivacy) { stopPrivacy(); stopPrivacy = null; }
      stato.privato = {}; stato.privacy = null;
      stato.user = u; stato.dev = stato.admin = isAdmin(u); stato.me = null;
      if (u) stopPerm = db.collection('config').doc('permessi').onSnapshot(function (s) {
        stato.permessi = s.exists ? s.data() : null; if (stato.fase === 'pronto') emetti();
      }, function () {});
      if (u) stopPrivacy = db.collection('config').doc('privacy').onSnapshot(function (s) {
        stato.privacy = s.exists ? s.data() : null; if (stato.fase === 'pronto') emetti();
      }, function () {});
      // nome e cognome stanno in privati/{uid}: li leggono solo il giocatore stesso e chi organizza
      if (u) stopPriv = db.collection('privati').doc(u.uid).onSnapshot(function (s) {
        stato.privato = s.exists ? s.data() : {};
        if (stato.me) { stato.me.nome = stato.privato.nome || ''; stato.me.email = stato.privato.email || u.email || ''; if (stato.fase === 'pronto') emetti(); }
      }, function () {});
      if (!u) { stato.fase = 'login'; emetti(); return; }
      stato.fase = 'carico'; emetti();
      var ref = db.collection('utenti').doc(u.uid);
      stopMe = ref.onSnapshot(function (s) {
        if (!s.exists) {
          if (s.metadata && s.metadata.fromCache) return;
          db.collection('privati').doc(u.uid).set({ nome: u.displayName || '', email: u.email || '' }, { merge: true }).catch(function () {});
          ref.set({ callsign: '', team: null, squadra: null }).catch(function (e) {
            stato.fase = 'errore'; stato.errore = 'Profilo non creato: ' + (e.message || e); emetti();
          });
          return;
        }
        var dati = s.data();
        // profili vecchi: nome ed email passano in privati e spariscono dal profilo che vedono gli altri
        if ('nome' in dati || 'email' in dati) {
          var pv = {}; if (dati.nome) pv.nome = dati.nome; if (dati.email) pv.email = dati.email;
          db.collection('privati').doc(u.uid).set(pv, { merge: true }).then(function () {
            return ref.update({ nome: fb.firestore.FieldValue.delete(), email: fb.firestore.FieldValue.delete() });
          }).catch(function (e) { console.warn('spostamento dati privati', e); });
        }
        stato.me = Object.assign({ uid: u.uid }, dati, { nome: stato.privato.nome || dati.nome || '', email: stato.privato.email || u.email || '' });
        stato.ruolo = stato.dev ? 'developer' : (stato.me.ruolo || 'truppa');
        stato.fase = 'pronto'; emetti();
      }, function (e) { stato.fase = 'errore'; stato.errore = 'Database non raggiungibile: ' + (e.message || e); emetti(); });
    });
  };

  api.login = function () {
    var p = new fb.auth.GoogleAuthProvider();
    p.setCustomParameters({ prompt: 'select_account' });
    return auth.signInWithPopup(p);
  };
  api.logout = function () { return auth.signOut(); };

  function lista(qs) { return qs.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); }); }
  function doc(s) { return s.exists ? Object.assign({ id: s.id }, s.data()) : null; }

  // ---------- profilo
  api.aggiornaProfilo = function (p) {
    p = Object.assign({}, p); var pv = null;
    if ('nome' in p) { pv = { nome: p.nome }; delete p.nome; }
    return Promise.all([db.collection('utenti').doc(stato.user.uid).set(p, { merge: true }), pv ? db.collection('privati').doc(stato.user.uid).set(pv, { merge: true }) : null]);
  };
  // nomi veri: solo per chi organizza
  api.ascoltaPrivati = function (cb) {
    return db.collection('privati').onSnapshot(function (qs) { var m = {}; qs.docs.forEach(function (d) { m[d.id] = d.data(); }); cb(m); }, function () { cb({}); });
  };
  // chi vede i telefoni dei referenti (lo decide il developer): tutti, referenti, comandanti, capisquadra
  api.privacyTelefoni = function () { var t = (stato.privacy || {}).telefoni; return t || { tutti: true }; };
  api.salvaPrivacyTelefoni = function (t) { return db.collection('config').doc('privacy').set({ telefoni: t }, { merge: true }); };
  api.vedeTelefoni = function (sonoReferente) {
    if (stato.dev || api.puo('team')) return true;
    var t = api.privacyTelefoni(), r = stato.ruolo;
    return !!(t.tutti || (t.referenti && sonoReferente) || (t.comandante && r === 'comandante') || (t.caposquadra && r === 'caposquadra') || r === 'organizzatore');
  };
  // il developer sistema i profili vecchi di tutti: nome ed email in privati, il referente mostrato col callsign
  api.sistemaPrivacy = function () {
    if (!stato.dev) return Promise.resolve(0);
    return Promise.all([db.collection('utenti').get(), db.collection('team').get(), db.collection('conflitti').get(), db.collection('dmz').get(), db.collection('campiPosa').get()]).then(function (r) {
      var b = db.batch(), n = 0, cs = {}, radio = [];
      r[0].docs.forEach(function (d) {
        var x = d.data(); cs[d.id] = x.callsign || '';
        if (!('nome' in x) && !('email' in x)) return;
        var pv = {}; if (x.nome) pv.nome = x.nome; if (x.email) pv.email = x.email;
        b.set(db.collection('privati').doc(d.id), pv, { merge: true });
        b.update(d.ref, { nome: fb.firestore.FieldValue.delete(), email: fb.firestore.FieldValue.delete() }); n++;
      });
      r[1].docs.forEach(function (d) {
        var t = d.data(), c = t.referenteUid && cs[t.referenteUid];
        if (c && (t.referente || {}).nome !== c) { b.set(d.ref, { referente: { nome: c, tel: '' } }, { merge: true }); n++; }
      });
      // nomi copiati dentro conflict (addestramento), DMZ e posa dei QR: solo callsign
      function rifai(mappa) { var o = {}, cambia = false; Object.keys(mappa || {}).forEach(function (u) { o[u] = cs[u] || 'Senza callsign'; if (o[u] !== mappa[u]) cambia = true; }); return cambia ? o : null; }
      r[2].docs.forEach(function (d) { var o = rifai(d.data().nomiGioc); if (o) { b.update(d.ref, { nomiGioc: o }); n++; } radio.push(d.id); });
      r[3].docs.forEach(function (d) { var o = rifai(d.data().nomi); if (o) { b.update(d.ref, { nomi: o }); n++; } });
      r[4].docs.forEach(function (d) {
        var aree = d.data().aree || {}, o = {};
        Object.keys(aree).forEach(function (k) { var a = aree[k]; if (a && a.uid && a.nome !== (cs[a.uid] || '')) o['aree.' + k + '.nome'] = cs[a.uid] || ''; });
        if (Object.keys(o).length) { b.update(d.ref, o); n++; }
      });
      // marconisti nella maglia radio
      return Promise.all(radio.map(function (cid) { return db.collection('conflitti/' + cid + '/radio').get(); })).then(function (rr) {
        rr.forEach(function (qs) {
          qs.docs.forEach(function (d) {
            var x = d.data(); if (!x.reti) return; var cambia = false;
            var reti = x.reti.map(function (rt) {
              if (!rt.marconisti) return rt;
              var nm = rt.marconisti.map(function (u) { return u ? cs[u] || 'Senza callsign' : ''; });
              if (JSON.stringify(nm) !== JSON.stringify(rt.nomiMarconisti || [])) cambia = true;
              return Object.assign({}, rt, { nomiMarconisti: nm });
            });
            if (cambia) { b.update(d.ref, { reti: reti }); n++; }
          });
        });
        return n ? b.commit().then(function () { return n; }) : 0;
      });
    });
  };

  // ---------- team
  var ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // niente 0/O e 1/I
  function codice(n) {
    var a = new Uint8Array(n); (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (x) { return ALFABETO[x % ALFABETO.length]; }).join('');
  }
  api.idBreve = function () { return codice(5).toLowerCase(); };
  api.ascoltaTeam = function (cb) { return db.collection('team').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); }); };
  api.ascoltaUnTeam = function (tid, cb) { return db.collection('team').doc(tid).onSnapshot(function (s) { cb(doc(s)); }, function () { cb(null); }); };
  api.creaTeam = function (nome) {
    var tid = db.collection('team').doc().id, cod = codice(6);
    var b = db.batch();
    b.set(db.collection('team').doc(tid), { nome: nome, logo: '', referente: { nome: '', tel: '' }, referenteUid: null, squadre: [] });
    b.set(db.collection('inviti').doc(cod), { team: tid });
    b.set(db.collection('codiciTeam').doc(tid), { codice: cod });
    return b.commit().then(function () { return tid; });
  };
  api.salvaTeam = function (tid, dati) { return db.collection('team').doc(tid).set(dati, { merge: true }); };
  // cellulare del referente: sta a parte, così lo vede solo chi ha il permesso
  api.ascoltaContatti = function (cb, consentito) {
    if (!consentito && !api.vedeTelefoni(false)) { cb({}); return function () {}; }
    return db.collection('contatti').onSnapshot(function (qs) { var m = {}; qs.docs.forEach(function (d) { m[d.id] = d.data().tel || ''; }); cb(m); }, function () { cb({}); });
  };
  api.leggiContatto = function (tid) { return db.collection('contatti').doc(tid).get().then(function (s) { return s.exists ? s.data().tel || '' : ''; }, function () { return ''; }); };
  api.salvaContatto = function (tid, tel) { return db.collection('contatti').doc(tid).set({ tel: tel || '' }); };
  // elimina il team: i giocatori restano senza team e il team esce dai conflict
  api.eliminaTeam = function (tid) {
    return Promise.all([
      db.collection('codiciTeam').doc(tid).get(),
      db.collection('utenti').where('team', '==', tid).get(),
      db.collection('conflitti').where('team', 'array-contains', tid).get()
    ]).then(function (r) {
      var b = db.batch();
      if (r[0].exists && r[0].data().codice) b.delete(db.collection('inviti').doc(r[0].data().codice));
      r[1].docs.forEach(function (d) { b.set(d.ref, { team: null, squadra: null, codice: null }, { merge: true }); });
      r[2].docs.forEach(function (d) {
        var c = d.data(), fd = Object.assign({}, c.fazioneDi || {}); delete fd[tid];
        b.set(d.ref, {
          team: (c.team || []).filter(function (x) { return x !== tid; }), fazioneDi: fd,
          fazioni: (c.fazioni || []).map(function (f) { return Object.assign({}, f, { team: (f.team || []).filter(function (x) { return x !== tid; }) }); })
        }, { merge: true });
      });
      b.delete(db.collection('codiciTeam').doc(tid));
      b.delete(db.collection('contatti').doc(tid));
      b.delete(db.collection('team').doc(tid));
      return b.commit();
    });
  };
  // nuovo codice d'invito (il vecchio smette di funzionare)
  api.nuovoCodice = function (tid) {
    return db.collection('codiciTeam').doc(tid).get().then(function (s) {
      var cod = codice(6), b = db.batch();
      if (s.exists && s.data().codice) b.delete(db.collection('inviti').doc(s.data().codice));
      b.set(db.collection('inviti').doc(cod), { team: tid });
      b.set(db.collection('codiciTeam').doc(tid), { codice: cod });
      return b.commit().then(function () { return cod; });
    });
  };
  // solo organizzatore: tutti i giocatori
  api.ascoltaUtenti = function (cb) { return db.collection('utenti').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); }); };
  api.salvaUtente = function (uid, dati) {
    dati = Object.assign({}, dati); var pv = null;
    if ('nome' in dati) { pv = { nome: dati.nome }; delete dati.nome; }
    return Promise.all([db.collection('utenti').doc(uid).set(dati, { merge: true }), pv ? db.collection('privati').doc(uid).set(pv, { merge: true }) : null]);
  };
  api.eliminaUtente = function (uid) { return Promise.all([db.collection('utenti').doc(uid).delete(), db.collection('privati').doc(uid).delete().catch(function () {})]); };
  api.eliminaAdesione = function (cid, uid, coll) { return db.collection((coll || 'conflitti') + '/' + cid + '/adesioni').doc(uid).delete(); };
  api.codiceTeam = function (tid) {
    return db.collection('codiciTeam').doc(tid).get().then(function (s) { return s.exists ? s.data().codice : ''; }, function () { return ''; });
  };
  api.entraTeam = function (cod) {
    cod = (cod || '').trim().toUpperCase();
    return db.collection('inviti').doc(cod).get().then(function (s) {
      if (!s.exists) throw new Error('Codice non valido');
      return api.aggiornaProfilo({ team: s.data().team, codice: cod, squadra: null });
    });
  };
  api.ascoltaMembri = function (tid, cb) {
    return db.collection('utenti').where('team', '==', tid).onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
  };
  api.leggiMembri = function (tid) {
    return db.collection('utenti').where('team', '==', tid).get().then(lista, function () { return []; });
  };
  api.impostaSquadra = function (uid, sq) { return db.collection('utenti').doc(uid).set({ squadra: sq || null }, { merge: true }); };
  api.togliMembro = function (uid) { return db.collection('utenti').doc(uid).set({ team: null, codice: null, squadra: null }, { merge: true }); };

  // ---------- conflitti
  api.nuovoId = function () { return db.collection('conflitti').doc().id; };
  api.ascoltaConflitti = function (cb) {
    var q = db.collection('conflitti');
    if (api.puo('conflitti')) return q.onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
    // giocatori: i conflict del proprio team più le prove a cui sono invitati personalmente
    var parti = { team: [], inv: [] }, stop = [];
    function unisci() { var m = {}; parti.team.concat(parti.inv).forEach(function (c) { m[c.id] = c; }); cb(Object.keys(m).map(function (k) { return m[k]; })); }
    if (stato.me && stato.me.team) stop.push(q.where('team', 'array-contains', stato.me.team).onSnapshot(function (qs) { parti.team = lista(qs); unisci(); }, function () { parti.team = []; unisci(); }));
    stop.push(q.where('invitati', 'array-contains', stato.user.uid).onSnapshot(function (qs) { parti.inv = lista(qs); unisci(); }, function () { parti.inv = []; unisci(); }));
    return function () { stop.forEach(function (f) { f(); }); };
  };
  api.salvaConflitto = function (c) {
    var dati = JSON.parse(JSON.stringify(c)); var cid = dati.id; delete dati.id;
    return db.collection('conflitti').doc(cid).set(dati);
  };
  // a partita finita chi organizza registra il vincitore (per la carta "evento concluso")
  api.vincitoreConflitto = function (cid, v) { return db.collection('conflitti').doc(cid).update({ vincitore: v }); };
  api.eliminaConflitto = function (cid) { return db.collection('conflitti').doc(cid).delete(); };
  api.ascoltaBacheca = function (cid, cb) {
    return db.collection('conflitti/' + cid + '/bacheca').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
  };
  api.salvaPost = function (cid, p) {
    var dati = Object.assign({}, p), id = dati.id || db.collection('conflitti/' + cid + '/bacheca').doc().id; delete dati.id;
    return db.collection('conflitti/' + cid + '/bacheca').doc(id).set(dati);
  };
  api.eliminaPost = function (cid, id) { return db.collection('conflitti/' + cid + '/bacheca').doc(id).delete(); };
  // risposte agli inviti di conflict (coll 'conflitti') e allenamenti (coll 'allenamenti')
  api.ascoltaAdesioni = function (cid, cb, coll) {
    coll = coll || 'conflitti';
    var tutte = api.puo(coll === 'allenamenti' ? 'allenamenti' : 'conflitti');   // tutte le risposte: solo chi organizza
    // senza il permesso si legge solo la propria risposta
    if (!tutte) return db.collection(coll + '/' + cid + '/adesioni').doc(stato.user.uid).onSnapshot(function (s) { cb(s.exists ? [Object.assign({ id: s.id }, s.data())] : []); }, function () { cb([]); });
    return db.collection(coll + '/' + cid + '/adesioni').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
  };
  // valore: true/'si' = partecipo, false/'no' = non partecipo, 'dopo' = ricordamelo più tardi
  api.rispondiInvito = function (cid, valore, coll) {
    var me = stato.me, v = valore === true ? 'si' : valore === false ? 'no' : valore;
    return db.collection((coll || 'conflitti') + '/' + cid + '/adesioni').doc(stato.user.uid)
      .set({ team: me.team, nome: me.callsign || '', si: v === 'si', dopo: v === 'dopo', t: Date.now() });
  };
  // ---------- cartine dei campi: campi/{id} con punti e collegamenti, immagine a pezzi in campi/{id}/img/{n}
  var PEZZO = 900000;
  var cacheCampi = {};
  // Firestore non accetta liste dentro liste: collegamenti e tracce si salvano come oggetti e qui si riportano a coppie
  function normalizza(c) {
    c.link = (c.link || []).map(function (l) { return Array.isArray(l) ? l : [l.a, l.b]; });
    // le FOB non esistono più: diventano punti base senza fazione (chi le teneva all'inizio resta nel conflict)
    c.punti = (c.punti || []).map(function (p) { if (p.tipo !== 'fob') return p; var q = Object.assign({}, p, { tipo: 'base' }); delete q.fazione; return q; });
    c.tracce = (c.tracce || []).map(function (tr) { return Object.assign({}, tr, { pts: (tr.pts || []).map(function (p) { return Array.isArray(p) ? p : [p.la, p.lo]; }) }); });
    return c;
  }
  // registro dei tag programmati: { mac, f: 'blu'|'rossa', n, quando, da }
  api.ascoltaBeacon = function (cb) { return db.collection('beacon').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb(null); }); };
  api.salvaBeacon = function (mac, dati) { return db.collection('beacon').doc(mac).set(dati); };
  api.aggiornaBeacon = function (mac, dati) { return db.collection('beacon').doc(mac).set(dati, { merge: true }); };
  // report batterie (inizio / fine giocata): { tipo, quando, da, righe: [{ mac, f, n, mv, gioc }] }
  api.salvaReportBatt = function (r) { return db.collection('beaconReport').add(r); };
  api.ascoltaReportBatt = function (cb) { return db.collection('beaconReport').orderBy('quando', 'desc').limit(10).onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); }); };
  api.eliminaBeacon = function (mac) { return db.collection('beacon').doc(mac).delete(); };
  api.ascoltaCampi = function (cb) { return db.collection('campi').onSnapshot(function (qs) { cb(lista(qs).map(normalizza)); }, function () { cb([]); }); };
  api.campoInCache = function (id) { return cacheCampi[id] || null; };
  // ---- cartine salvate sul telefono (IndexedDB "ac-cartine"): usabili senza internet
  var OFF = 'cartine-offline';
  function offLista() { try { return JSON.parse(localStorage.getItem(OFF) || '[]'); } catch (e) { return []; } }
  function offScriviLista(l) { try { localStorage.setItem(OFF, JSON.stringify(l)); } catch (e) {} }
  function idb() {
    return new Promise(function (ok, ko) {
      if (!window.indexedDB) return ko(new Error('niente IndexedDB'));
      var r = indexedDB.open('ac-cartine', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('campi'); };
      r.onsuccess = function () { ok(r.result); }; r.onerror = function () { ko(r.error); };
    });
  }
  function idbFai(modo, fn) { return idb().then(function (d) { return new Promise(function (ok, ko) { var t = d.transaction('campi', modo), st = t.objectStore('campi'), r = fn(st); t.oncomplete = function () { ok(r && r.result); }; t.onerror = function () { ko(t.error); }; }); }); }
  function offLeggi(id) { return idbFai('readonly', function (st) { return st.get(id); }); }
  function offScrivi(c) { return idbFai('readwrite', function (st) { return st.put(c, c.id); }); }
  api.offline = function () { return offLista(); };   // [{ id, nome, imgVer, quando }]
  api.offlineHa = function (id) { return offLista().some(function (x) { return x.id === id; }); };
  // salva sul telefono (scarica se serve); da quel momento si aggiorna da sola quando cambia
  api.salvaOffline = function (id) {
    var l = offLista().filter(function (x) { return x.id !== id; }); l.push({ id: id, quando: Date.now() }); offScriviLista(l);
    return api.caricaCampo(id).then(function (c) { return c; });
  };
  api.togliOffline = function (id) {
    offScriviLista(offLista().filter(function (x) { return x.id !== id; }));
    return idbFai('readwrite', function (st) { return st.delete(id); }).catch(function () {});
  };
  function salvaSeOffline(c) {
    if (!c || !c.img || !api.offlineHa(c.id)) return;
    offScrivi(c).then(function () { offScriviLista(offLista().map(function (x) { return x.id === c.id ? Object.assign(x, { nome: c.nome, imgVer: c.imgVer, salvata: Date.now() }) : x; })); }).catch(function () {});
  }
  // campo completo, con l'immagine ricomposta (senza internet: la copia salvata sul telefono)
  api.caricaCampo = function (id) {
    var copia = function (e) {
      return offLeggi(id).then(function (c) { if (c && c.img) { c = normalizza(c); cacheCampi[id] = c; return c; } throw e || new Error('Cartina non salvata sul telefono'); }, function () { throw e || new Error('Cartina non salvata sul telefono'); });
    };
    if (navigator.onLine === false && api.offlineHa(id)) return copia();
    return caricaDaRete(id).then(function (c) {
      if (!c.img && (c.parti || 0) > 0) return copia(new Error('Immagine della cartina non disponibile'));
      salvaSeOffline(c); return c;
    }, function (e) { return copia(e); });
  };
  function caricaDaRete(id) {
    return db.collection('campi').doc(id).get().then(function (s) {
      if (!s.exists) throw new Error('Cartina non trovata');
      var c = normalizza(Object.assign({ id: id }, s.data())), vecchio = cacheCampi[id];
      if (vecchio && vecchio.imgVer === c.imgVer && vecchio.img) { c.img = vecchio.img; cacheCampi[id] = c; return c; }
      var n = c.parti || 0, prom = [];
      for (var i = 0; i < n; i++) prom.push(db.collection('campi/' + id + '/img').doc(String(i)).get());
      return Promise.all(prom).then(function (pz) {
        c.img = pz.map(function (p) { return p.exists ? p.data().d : ''; }).join('');
        cacheCampi[id] = c; return c;
      });
    });
  }
  api.nuovoCampoId = function () { return db.collection('campi').doc().id; };
  // img: dataURL nuovo (o null se l'immagine non è cambiata)
  api.salvaCampo = function (campo, img) {
    var id = campo.id, dati = JSON.parse(JSON.stringify(campo)); delete dati.id; delete dati.img;
    dati.link = (dati.link || []).map(function (l) { return Array.isArray(l) ? { a: l[0], b: l[1] } : l; });
    dati.tracce = (dati.tracce || []).map(function (tr) { return Object.assign({}, tr, { pts: (tr.pts || []).map(function (p) { return Array.isArray(p) ? { la: p[0], lo: p[1] } : p; }) }); });
    var scritture = [];
    if (img) {
      var pezzi = []; for (var i = 0; i < img.length; i += PEZZO) pezzi.push(img.slice(i, i + PEZZO));
      var vecchi = dati.parti || 0;
      dati.parti = pezzi.length; dati.imgVer = Date.now();
      pezzi.forEach(function (p, k) { scritture.push(db.collection('campi/' + id + '/img').doc(String(k)).set({ d: p })); });
      for (var j = pezzi.length; j < vecchi; j++) scritture.push(db.collection('campi/' + id + '/img').doc(String(j)).delete());
    }
    // merge: così restano i campi scritti altrove (es. le impronte dei QR)
    return Promise.all(scritture).then(function () { return db.collection('campi').doc(id).set(dati, { merge: true }); }).then(function () {
      var c = normalizza(Object.assign({ id: id }, dati)); c.img = img || (cacheCampi[id] && cacheCampi[id].img) || ''; cacheCampi[id] = c; return c;
    });
  };
  api.rinominaCampo = function (id, nome) { return db.collection('campi').doc(id).update({ nome: nome }).then(function () { if (cacheCampi[id]) cacheCampi[id].nome = nome; }); };
  // copia completa (aree, collegamenti, segni, immagine); i QR no: la copia ne avrà di nuovi quando li stampi
  api.copiaCampo = function (id, nome) {
    return api.caricaCampo(id).then(function (c) {
      var n = JSON.parse(JSON.stringify(c)), img = c.img; n.id = api.nuovoCampoId(); n.nome = nome;
      delete n.qrHash; delete n.parti; delete n.imgVer; delete n.img;
      return api.salvaCampo(n, img || null);
    });
  };
  api.eliminaCampo = function (id, parti) {
    var p = []; for (var i = 0; i < (parti || 0); i++) p.push(db.collection('campi/' + id + '/img').doc(String(i)).delete());
    return Promise.all(p).then(function () { delete cacheCampi[id]; return db.collection('campi').doc(id).delete(); });
  };

  // ---------- QR delle aree: il codice vero sta in campiQr (solo chi gestisce le cartine), nel campo c'è solo l'impronta
  api.impronta = function (testo) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(testo)).then(function (b) {
      return Array.prototype.map.call(new Uint8Array(b), function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    });
  };
  api.codiciQr = function (cid) { return db.collection('campiQr').doc(cid).get().then(function (s) { return s.exists ? (s.data().aree || {}) : {}; }); };
  // crea i codici mancanti (o tutti, se nuovi=true) e aggiorna le impronte nella cartina
  api.preparaQr = function (campo, nuovi) {
    return api.codiciQr(campo.id).then(function (cod) {
      var aree = {}, cambia = false;
      campo.punti.forEach(function (p) {
        if (!nuovi && cod[p.id]) aree[p.id] = cod[p.id]; else { aree[p.id] = codice(6); cambia = true; }
      });
      if (Object.keys(cod).length !== Object.keys(aree).length) cambia = true;
      var impronte = {};
      return Promise.all(campo.punti.map(function (p) { return api.impronta(campo.id + ':' + p.id + ':' + aree[p.id]).then(function (h) { impronte[p.id] = h; }); })).then(function () {
        var uguali = campo.qrHash && campo.punti.every(function (p) { return campo.qrHash[p.id] === impronte[p.id]; });
        if (!cambia && uguali) return aree;
        var b = db.batch();
        b.set(db.collection('campiQr').doc(campo.id), { aree: aree });
        b.set(db.collection('campi').doc(campo.id), { qrHash: impronte }, { merge: true });
        return b.commit().then(function () { if (cacheCampi[campo.id]) cacheCampi[campo.id].qrHash = impronte; campo.qrHash = impronte; return aree; });
      });
    });
  };
  /* testo letto dal QR (indirizzo dell'app o codice di 6 lettere scritto a mano) -> area del campo, se è valido */
  api.leggiQr = function (campo, testo) {
    testo = String(testo || '').trim();
    var m = testo.match(/[?&]qr=([^&#]+)/), cid = null, pid = null, tok;
    if (m) { var v = decodeURIComponent(m[1]).split('.'); cid = v[0]; pid = v[1]; tok = (v[2] || '').toUpperCase(); }
    else tok = testo.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (cid && cid !== campo.id) return Promise.resolve({ errore: 'Questo QR è di un altro campo.' });
    var cand = pid ? campo.punti.filter(function (p) { return p.id === pid; }) : campo.punti;
    var h = campo.qrHash || {};
    return Promise.all(cand.map(function (p) { return api.impronta(campo.id + ':' + p.id + ':' + tok).then(function (x) { return x === h[p.id] ? p : null; }); }))
      .then(function (r) { var p = r.filter(Boolean)[0]; return p ? { punto: p } : { errore: 'Codice non valido per questo campo.' }; });
  };
  // posa dei QR sul campo: chi ha messo cosa e dove
  api.ascoltaPosa = function (cid, cb) { return db.collection('campiPosa').doc(cid).onSnapshot(function (s) { cb(s.exists ? (s.data().aree || {}) : {}); }, function () { cb({}); }); };
  api.segnaPosa = function (cid, pid, dati) { var o = {}; o[pid] = dati; return db.collection('campiPosa').doc(cid).set({ aree: o }, { merge: true }); };
  api.togliPosa = function (cid, pid) { var o = {}; o['aree.' + pid] = fb.firestore.FieldValue.delete(); return db.collection('campiPosa').doc(cid).update(o); };

  // ---------- allenamenti a porte chiuse: li vedono solo i team invitati
  api.ascoltaAllenamenti = function (cb) {
    var q = db.collection('allenamenti');
    if (!api.puo('allenamenti')) {
      if (!stato.me || !stato.me.team) { cb([]); return function () {}; }
      q = q.where('team', 'array-contains', stato.me.team);
    }
    return q.onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
  };
  api.salvaAllenamento = function (a) { var d = JSON.parse(JSON.stringify(a)), id = d.id || db.collection('allenamenti').doc().id; delete d.id; return db.collection('allenamenti').doc(id).set(d).then(function () { return id; }); };
  api.eliminaAllenamento = function (id) { return db.collection('allenamenti').doc(id).delete(); };

  // ---------- combat a scenari (PCS)
  api.ascoltaScenari = function (cb) { return db.collection('scenari').onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); }); };
  api.salvaScenario = function (sc) { var d = JSON.parse(JSON.stringify(sc)), id = d.id || db.collection('scenari').doc().id; delete d.id; return db.collection('scenari').doc(id).set(d).then(function () { return id; }); };
  api.eliminaScenario = function (id) { return db.collection('scenari').doc(id).delete(); };

  // ---------- DMZ: la prepara il developer, la vedono solo i giocatori scelti
  api.ascoltaDmz = function (cb) {
    var q = db.collection('dmz');
    if (!stato.dev) { if (!stato.user) { cb([]); return function () {}; } q = q.where('giocatori', 'array-contains', stato.user.uid); }
    return q.onSnapshot(function (qs) { cb(lista(qs)); }, function () { cb([]); });
  };
  api.salvaDmz = function (x) { var d = JSON.parse(JSON.stringify(x)), id = d.id || db.collection('dmz').doc().id; delete d.id; return db.collection('dmz').doc(id).set(d).then(function () { return id; }); };
  api.eliminaDmz = function (id) { return db.collection('dmz').doc(id).delete(); };
  api.ascoltaEventiDmz = function (id, cb) {
    return db.collection('dmz/' + id + '/eventi').onSnapshot(function (qs) { cb(qs.docs.map(function (d) { return d.data(); })); }, function () { cb([]); });
  };
  api.scriviEventoDmz = function (id, e) { return db.collection('dmz/' + id + '/eventi').doc().set(e); };

  // ---------- maglia radio: radio/comune (tutti gli invitati), radio/blu e radio/rossa (solo quella fazione)
  api.ascoltaRadio = function (cid, doc, cb) {
    return db.collection('conflitti/' + cid + '/radio').doc(doc).onSnapshot(function (s) { cb(s.exists ? s.data() : null); }, function () { cb(null); });
  };
  api.leggiRadio = function (cid) {
    return Promise.all(['comune', 'blu', 'rossa'].map(function (d) { return db.collection('conflitti/' + cid + '/radio').doc(d).get().then(function (s) { return s.exists ? s.data() : null; }, function () { return null; }); }))
      .then(function (r) { return { comune: r[0], blu: r[1], rossa: r[2] }; });
  };
  api.salvaRadio = function (cid, piano) {
    var b = db.batch();
    ['comune', 'blu', 'rossa'].forEach(function (d) {
      var ref = db.collection('conflitti/' + cid + '/radio').doc(d);
      if (piano[d]) b.set(ref, JSON.parse(JSON.stringify(piano[d]))); else b.delete(ref);
    });
    return b.commit();
  };

  // eventi di gioco (posizione nei punti, ordini del comandante)
  // ---------- esercitazione bandiere (in un allenamento)
  api.statoEsercizio = function (aid, e) { return db.collection('allenamenti').doc(aid).update({ esercizio: JSON.parse(JSON.stringify(e)) }); };
  api.ascoltaEsercizio = function (aid, cb) { return db.collection('esercizi').doc(aid).onSnapshot(function (s) { cb(s.exists ? s.data() : {}); }, function () { cb({}); }); };
  // DIRETTA: la situazione vista dall'HQ, pubblicata dal PC collegato e seguita da altri dispositivi (serve internet)
  api.scriviDiretta = function (d) { return db.collection('diretta').doc('hq').set(JSON.parse(JSON.stringify(d))); };
  api.ascoltaDiretta = function (cb) { return db.collection('diretta').doc('hq').onSnapshot(function (x) { cb(x.exists ? x.data() : null); }, function () { cb(null); }); };
  api.salvaChat = function (aid, k, m) { return db.collection('esercizi').doc(aid).collection('chat').doc(k).set(m, { merge: true }); };
  api.leggiChat = function (aid) { return db.collection('esercizi').doc(aid).collection('chat').get().then(function (q) { return q.docs.map(function (x) { return x.data(); }); }); };
  api.aggiornaEsercizio = function (aid, d) { return db.collection('esercizi').doc(aid).set(JSON.parse(JSON.stringify(d)), { merge: true }); };
  api.ascoltaEventiEsercizio = function (aid, cb) { return db.collection('esercizi/' + aid + '/eventi').onSnapshot(function (qs) { cb(qs.docs.map(function (d) { return d.data(); })); }, function () { cb([]); }); };
  api.eventoEsercizio = function (aid, e) { return db.collection('esercizi/' + aid + '/eventi').doc().set(e); };
  api.ascoltaEventi = function (cid, cb) {
    return db.collection('conflitti/' + cid + '/eventi').onSnapshot(function (qs) { cb(qs.docs.map(function (d) { return d.data(); })); }, function () { cb([]); });
  };
  api.scriviEvento = function (cid, e) { db.collection('conflitti/' + cid + '/eventi').doc().set(e).catch(function (x) { console.warn('evento non salvato', x); }); };
})();
