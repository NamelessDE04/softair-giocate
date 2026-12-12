/* WORKBENCH — configurazione dei dispositivi LoRa (firmware unico 2.x)
   Si collega alla scheda col cavo USB (Web Serial) o col Bluetooth (Web Bluetooth, servizio UART Nordic),
   legge ruolo e impostazioni ("info", "schema"), le cambia ("set", "ripristina", "ruolo").
   Registro dei dispositivi e log stanno nel database (wbDispositivi, wbLog): uguali su PC e telefono. */
(function () {
  'use strict';
  var VERSIONE = '1.0.3';
  var NUS = { s: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', rx: '6e400002-b5a3-f393-e0a9-e50e24dcca9e', tx: '6e400003-b5a3-f393-e0a9-e50e24dcca9e' };
  var RUOLI = { nessuno: 'Non configurato', bandiera: 'Bandiera', hq: 'HQ', pattuglia: 'Pattuglia', ripetitore: 'Ripetitore', prog: 'Programmatore beacon' };
  var W = {
    pagina: 'dashboard', user: null, chi: '', ok: false, db: null,
    conn: null,          // { via: 'USB'|'BT', nome, scrivi(txt), chiudi() }
    info: null, schema: null, vecchio: false,
    mod: {}, esiti: {}, occupato: false,
    righe: [], attese: [], registro: [], log: [], scelto: null, filtro: ''
  };
  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function bottone(txt, cls, fn) { var b = el('button', 'btn' + (cls ? ' ' + cls : ''), txt); b.type = 'button'; b.onclick = fn; return b; }
  function toast(t) { var x = $('toast'); x.textContent = t; x.classList.add('su'); clearTimeout(toast.t); toast.t = setTimeout(function () { x.classList.remove('su'); }, 2600); }
  function ora(t) { var d = new Date(t); return d.toLocaleTimeString('it-IT'); }
  function quando(t) { if (!t) return '—'; var d = new Date(t), oggi = new Date(); return d.toDateString() === oggi.toDateString() ? ora(t) : d.toLocaleDateString('it-IT') + ' ' + ora(t).slice(0, 5); }
  function ms(v) { return v && v.toMillis ? v.toMillis() : (typeof v === 'number' ? v : 0); }
  function chiedi(testo, si) {
    return new Promise(function (ok) {
      var v = $('velo'); v.innerHTML = ''; v.hidden = false;
      var p = el('div', 'pan'); p.appendChild(el('h2', null, 'Conferma')); p.appendChild(el('p', null, testo));
      var b = el('div', 'btns');
      b.appendChild(bottone(si || 'Conferma', 'ambra', function () { v.hidden = true; ok(true); }));
      b.appendChild(bottone('Annulla', '', function () { v.hidden = true; ok(false); }));
      p.appendChild(b); v.appendChild(p);
    });
  }

  // ---------------------------------------------------------------- menu
  var ICONE = {
    dashboard: 'M3 3h8v8H3zM13 3h8v5h-8zM13 10h8v11h-8zM3 13h8v8H3z',
    devices: 'M7 2h10v20H7zM10 18h4',
    configuration: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
    monitoring: 'M2 12h4l3-7 4 14 3-7h6',
    tools: 'M14 6l4-4 4 4-4 4zM3 21l9-9M12 12l3 3',
    settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2',
    logs: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
    about: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 11v6M12 7v1'
  };
  var VOCI = [['dashboard', 'Dashboard'], ['devices', 'Devices'], ['configuration', 'Configuration'], ['monitoring', 'Monitoring'], ['tools', 'Tools'], ['settings', 'Settings'], ['logs', 'Logs'], ['about', 'About']];
  function menu() {
    var n = $('lato'); n.innerHTML = '';
    VOCI.forEach(function (v) {
      var b = el('button', W.pagina === v[0] ? 'su' : ''); b.type = 'button';
      b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + ICONE[v[0]] + '"/></svg>';
      b.appendChild(document.createTextNode(v[1].toUpperCase()));
      b.onclick = function () { vai(v[0]); };
      n.appendChild(b);
    });
    var p = el('div', 'piede'); p.appendChild(el('div', null, W.conn ? '● ' + W.conn.via + ' · ' + ((W.info && W.info.nome) || W.conn.nome || '') : '○ nessun dispositivo'));
    if (W.conn) { var d = bottone('Disconnetti', 'rosso', scollega); d.style.cssText = 'margin-top:8px;width:100%;padding:6px'; p.appendChild(d); }
    n.appendChild(p);
  }
  function vai(p) { W.pagina = p; disegna(); try { history.replaceState(null, '', '#' + p); } catch (e) {} }
  var PAGINE = {};
  function disegna() {
    menu();
    var c = $('corpo'); c.innerHTML = '';
    (PAGINE[W.pagina] || PAGINE.dashboard)(c);
  }
  // ridisegna senza perdere quello che si sta scrivendo (solo se non c'è un campo attivo)
  function aggiorna() {
    var a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'SELECT') && $('corpo').contains(a)) { menu(); return; }
    disegna();
  }

  // ---------------------------------------------------------------- collegamento
  function riga(s, dir) {
    W.righe.push({ t: Date.now(), d: dir || '<', s: s }); if (W.righe.length > 800) W.righe.splice(0, 200);
    var con = $('console'); if (con) { aggiungiRiga(con, W.righe[W.righe.length - 1]); }
    if (dir || s.charAt(0) !== '{') return;
    var j; try { j = JSON.parse(s); } catch (e) { return; }
    for (var i = 0; i < W.attese.length; i++) { var a = W.attese[i]; if (a.pred(j)) { W.attese.splice(i, 1); i--; clearTimeout(a.timer); a.ok(j); } }
    if (j.wb === 'info') { W.info = j; W.vecchio = false; salvaDispositivo(j); aggiorna(); }
    else if (j.wb === 'schema') { W.schema = j; aggiorna(); }
    else if (j.wb === 'avvio') { scrivi('Riavviato come ' + (RUOLI[j.avvio] || j.avvio)); setTimeout(function () { leggi(); }, 600); }
  }
  function linee() { var buf = ''; return function (pezzo) { buf += pezzo; var k; while ((k = buf.indexOf('\n')) >= 0) { var r = buf.slice(0, k).replace(/\r$/, ''); buf = buf.slice(k + 1); if (r.trim()) riga(r); } }; }
  function scrivi(t) { riga('-- ' + t, '#'); }
  function invia(cmd) {
    if (!W.conn) { toast('Nessun dispositivo collegato'); return Promise.reject(new Error('scollegato')); }
    riga(cmd, '>');
    return W.conn.scrivi(cmd).catch(function (e) { scrivi('invio non riuscito: ' + e.message); throw e; });
  }
  // manda un comando e aspetta la prima risposta JSON che va bene
  function richiesta(cmd, pred, tempo) {
    return new Promise(function (ok, ko) {
      var a = { pred: pred, ok: ok };
      a.timer = setTimeout(function () { var i = W.attese.indexOf(a); if (i >= 0) W.attese.splice(i, 1); ko(new Error('nessuna risposta')); }, tempo || 4000);
      W.attese.push(a);
      invia(cmd).catch(function (e) { clearTimeout(a.timer); var i = W.attese.indexOf(a); if (i >= 0) W.attese.splice(i, 1); ko(e); });
    });
  }
  function leggi() {
    if (!W.conn) return Promise.resolve();
    return richiesta('info', function (j) { return j.wb === 'info'; }, 3000).then(function () {
      return richiesta('schema', function (j) { return j.wb === 'schema'; }, 3000);
    }).then(function () { W.mod = {}; W.esiti = {}; aggiorna(); }).catch(function () {
      if (!W.info) { W.vecchio = true; scrivi('la scheda non risponde a "info": firmware vecchio o scheda occupata'); aggiorna(); }
    });
  }
  function collegato(c) {
    W.conn = c; W.info = null; W.schema = null; W.vecchio = false; W.mod = {}; W.esiti = {};
    scrivi('collegato via ' + c.via + (c.nome ? ' a ' + c.nome : ''));
    if (W.pagina === 'dashboard' || W.pagina === 'devices') W.pagina = 'configuration';
    disegna();
    setTimeout(leggi, c.via === 'USB' ? 700 : 300);
  }
  function scollegato(motivo) {
    if (!W.conn) return;
    var id = W.info && W.info.id;
    W.conn = null; W.attese.forEach(function (a) { clearTimeout(a.timer); }); W.attese = [];
    scrivi('scollegato' + (motivo ? ': ' + motivo : ''));
    if (id) registra(id, 'scollegato', motivo || '');
    aggiorna();
  }
  function usb() {
    if (!navigator.serial) { toast('USB non disponibile: serve Chrome o Edge su computer'); return; }
    navigator.serial.requestPort().then(function (porta) {
      return porta.open({ baudRate: 115200 }).then(function () {
        return porta.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(function () {});
      }).then(function () {
        var dec = new TextDecoder(), lin = linee(), lettore = null, chiuso = false;
        var c = {
          via: 'USB', nome: 'cavo USB',
          scrivi: function (t) { var w = porta.writable.getWriter(); return w.write(new TextEncoder().encode(t + '\n')).finally(function () { w.releaseLock(); }); },
          chiudi: function () { chiuso = true; try { lettore && lettore.cancel(); } catch (e) {} }
        };
        (function giro() {
          lettore = porta.readable.getReader();
          (function passo() {
            lettore.read().then(function (x) {
              if (x.done) { lettore.releaseLock(); porta.close().catch(function () {}); scollegato(chiuso ? '' : 'cavo staccato'); return; }
              lin(dec.decode(x.value, { stream: true })); passo();
            }, function (e) { try { lettore.releaseLock(); } catch (e2) {} porta.close().catch(function () {}); scollegato(chiuso ? '' : e.message); });
          })();
        })();
        collegato(c);
      });
    }).catch(function (e) { if (e && e.name !== 'NotFoundError') toast('USB: ' + e.message); });
  }
  function bt() {
    if (!navigator.bluetooth) { toast('Bluetooth web non disponibile su questo browser'); return; }
    navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'WB-' }, { namePrefix: 'AC-' }], optionalServices: [NUS.s] }).then(function (dev) {
      scrivi('collego ' + dev.name + '…');
      dev.addEventListener('gattserverdisconnected', function () { scollegato('Bluetooth perso'); });
      return dev.gatt.connect().then(function (g) { return g.getPrimaryService(NUS.s); }).then(function (s) {
        return Promise.all([s.getCharacteristic(NUS.tx), s.getCharacteristic(NUS.rx)]);
      }).then(function (cc) {
        var dec = new TextDecoder(), lin = linee();
        cc[0].addEventListener('characteristicvaluechanged', function (ev) { lin(dec.decode(ev.target.value)); });
        return cc[0].startNotifications().then(function () {
          collegato({
            via: 'BT', nome: dev.name,
            scrivi: function (t) {
              var b = new TextEncoder().encode(t + '\n'), p = Promise.resolve();
              for (var i = 0; i < b.length; i += 20) (function (pz) { p = p.then(function () { return cc[1].writeValueWithoutResponse ? cc[1].writeValueWithoutResponse(pz) : cc[1].writeValue(pz); }); })(b.slice(i, i + 20));
              return p;
            },
            chiudi: function () { try { dev.gatt.disconnect(); } catch (e) {} }
          });
        });
      });
    }).catch(function (e) { if (e && e.name !== 'NotFoundError') toast('Bluetooth: ' + e.message); });
  }
  function scollega() { if (W.conn) W.conn.chiudi(); setTimeout(function () { scollegato(''); }, 300); }

  // ---------------------------------------------------------------- database
  function salvaDispositivo(j) {
    if (!W.db || !j.id) return;
    var d = { id: j.id, ble: j.ble || '', ruolo: j.ruolo, nome: j.nome || '', fw: j.fw || '', batt: j.batt, mv: j.mv || 0, radio: j.radio || '', cfg: j.cfg || {}, visto: firebase.firestore.FieldValue.serverTimestamp(), da: W.chi, via: W.conn ? W.conn.via : '' };
    W.db.collection('wbDispositivi').doc(j.id).set(d, { merge: true }).catch(function (e) { console.warn(e); });
  }
  function registra(id, azione, testo) {
    var nome = (W.info && W.info.id === id && W.info.nome) || id;
    var r = { t: Date.now(), id: id || '', nome: nome, azione: azione, testo: testo || '', chi: W.chi, uid: W.user ? W.user.uid : '' };
    if (W.db) W.db.collection('wbLog').add(r).catch(function (e) { console.warn(e); });
    else W.log.unshift(r);
  }
  function ascolta() {
    W.db.collection('wbDispositivi').orderBy('visto', 'desc').limit(300).onSnapshot(function (s) {
      W.registro = s.docs.map(function (d) { return d.data(); }); aggiorna();
    }, function (e) { console.warn(e); });
    W.db.collection('wbLog').orderBy('t', 'desc').limit(300).onSnapshot(function (s) {
      W.log = s.docs.map(function (d) { return d.data(); }); if (W.pagina === 'logs' || W.pagina === 'dashboard') aggiorna();
    }, function (e) { console.warn(e); });
  }
  function statoDi(d) {
    if (W.conn && W.info && W.info.id === d.id) return 'online';
    var v = ms(d.visto); return v && Date.now() - v < 15 * 60000 ? 'standby' : 'offline';
  }
  function etichetta(st) { var e = el('span', 'st ' + st, st.toUpperCase()); return e; }

  // ---------------------------------------------------------------- pagine
  function titolo(c, t, sub) { var h = el('h1', null, t); if (sub) h.appendChild(el('small', null, sub)); c.appendChild(h); }
  function pannello(c, t, cls) { var p = el('div', 'pan' + (cls ? ' ' + cls : '')); if (t) p.appendChild(el('h2', null, t)); c.appendChild(p); return p; }
  function pulsantiCollega(p) {
    var b = el('div', 'btns');
    if (W.conn) { b.appendChild(bottone('Leggi', 'ambra', leggi)); b.appendChild(bottone('Disconnetti', 'rosso', scollega)); }
    else { b.appendChild(bottone('USB (cavo)', 'ambra', usb)); b.appendChild(bottone('Bluetooth', '', bt)); }
    p.appendChild(b);
  }
  function datiTesta(p, j) {
    var t = el('div', 'testa');
    [['Nome', j.nome], ['Ruolo', RUOLI[j.ruolo] || j.ruolo], ['ID', j.id], ['Firmware', j.fw], ['Batteria', (j.batt === 255 ? 'USB' : j.batt != null ? j.batt + '%' : '—') + (j.mv ? ' · ' + (j.mv / 1000).toFixed(2) + ' V' : '')],
     ['Radio', j.radio ? j.radio + (j.lora ? ' ERR ' + j.lora : '') + (j.dbm ? ' · ' + j.dbm + ' dBm' : '') : '—'], ['Bluetooth', j.ble || '—']].forEach(function (x) {
      var d = el('div', 'dato'); d.appendChild(el('b', null, x[0])); d.appendChild(el('span', null, x[1] == null || x[1] === '' ? '—' : String(x[1]))); t.appendChild(d);
    });
    p.appendChild(t);
  }
  function tabellaDispositivi(p, lista, clic) {
    if (!lista.length) { p.appendChild(el('div', 'vuoto', 'Nessun dispositivo ancora: collegane uno.')); return; }
    var t = el('table'), h = el('tr');
    ['Stato', 'Nome', 'Ruolo', 'ID', 'FW', 'Batt.', 'Ultimo collegamento'].forEach(function (x) { h.appendChild(el('th', null, x)); });
    t.appendChild(h);
    lista.forEach(function (d) {
      var r = el('tr', 'clic'), s = el('td'); s.appendChild(etichetta(statoDi(d))); r.appendChild(s);
      r.appendChild(el('td', null, d.nome || '—'));
      var ru = el('td'); ru.appendChild(el('span', 'ruolo', RUOLI[d.ruolo] || d.ruolo || '—')); r.appendChild(ru);
      r.appendChild(el('td', null, d.id)); r.appendChild(el('td', null, d.fw || '—'));
      r.appendChild(el('td', null, d.batt === 255 ? 'USB' : d.batt != null ? d.batt + '%' : '—'));
      r.appendChild(el('td', 'tenue', quando(ms(d.visto)) + (d.da ? ' · ' + d.da : '')));
      r.onclick = function () { clic(d); };
      t.appendChild(r);
    });
    var sc = el('div', 'scorre'); sc.appendChild(t); p.appendChild(sc);
  }
  function righeLog(p, n) {
    var l = W.log.slice(0, n);
    if (!l.length) { p.appendChild(el('div', 'vuoto', 'Ancora niente.')); return; }
    var t = el('table', 'log'), h = el('tr'); ['Ora', 'Dispositivo', 'Azione', 'Dettagli', 'Chi'].forEach(function (x) { h.appendChild(el('th', null, x)); }); t.appendChild(h);
    l.forEach(function (r) {
      var tr = el('tr'); tr.appendChild(el('td', 'tenue', quando(r.t))); tr.appendChild(el('td', null, r.nome || r.id)); tr.appendChild(el('td', 'ruolo', r.azione));
      tr.appendChild(el('td', null, r.testo)); tr.appendChild(el('td', 'tenue', r.chi || '')); t.appendChild(tr);
    });
    var sc = el('div', 'scorre'); sc.appendChild(t); p.appendChild(sc);
  }

  PAGINE.dashboard = function (c) {
    titolo(c, 'DASHBOARD', 'situazione dei dispositivi');
    var g = el('div', 'griglia'); c.appendChild(g);
    var p = pannello(g, 'Dispositivo collegato');
    if (W.conn && W.info) { datiTesta(p, W.info); }
    else if (W.conn) p.appendChild(el('p', 'tenue', W.vecchio ? 'La scheda non parla con Workbench: carica il firmware unico.' : 'Leggo la scheda…'));
    else p.appendChild(el('p', 'tenue', 'Nessuno. Collega una scheda col cavo o col Bluetooth.'));
    pulsantiCollega(p);
    var n = { online: 0, standby: 0, offline: 0 }; W.registro.forEach(function (d) { n[statoDi(d)]++; });
    var q = pannello(g, 'Rete');
    var t = el('div', 'testa');
    [['Online', n.online], ['Standby', n.standby], ['Offline', n.offline], ['Totale', W.registro.length]].forEach(function (x) { var d = el('div', 'dato'); d.appendChild(el('b', null, x[0])); d.appendChild(el('span', null, String(x[1]))); t.appendChild(d); });
    q.appendChild(t);
    var per = {}; W.registro.forEach(function (d) { per[d.ruolo] = (per[d.ruolo] || 0) + 1; });
    q.appendChild(el('p', 'tenue piccolo', Object.keys(per).map(function (k) { return (RUOLI[k] || k) + ': ' + per[k]; }).join(' · ') || 'Nessun dispositivo registrato.'));
    var r = pannello(g, 'Ultimi dispositivi', 'largo');
    tabellaDispositivi(r, W.registro.slice(0, 8), function (d) { W.scelto = d.id; vai('devices'); });
    var l = pannello(g, 'System log', 'largo'); righeLog(l, 8);
  };

  PAGINE.devices = function (c) {
    titolo(c, 'DEVICES', W.registro.length + ' registrati');
    var g = el('div', 'griglia'); c.appendChild(g);
    var p = pannello(g, 'Elenco', 'largo');
    pulsantiCollega(p);
    var f = el('input', 'cerca'); f.placeholder = 'Cerca per nome, ruolo o ID'; f.value = W.filtro;
    f.oninput = function () { W.filtro = f.value; disegnaLista(); };
    p.appendChild(f);
    var box = el('div'); p.appendChild(box);
    function disegnaLista() {
      box.innerHTML = '';
      var q = W.filtro.trim().toLowerCase();
      tabellaDispositivi(box, W.registro.filter(function (d) { return !q || [d.nome, d.ruolo, RUOLI[d.ruolo], d.id].join(' ').toLowerCase().indexOf(q) >= 0; }), function (d) { W.scelto = d.id; disegna(); });
    }
    disegnaLista();
    var d = W.registro.filter(function (x) { return x.id === W.scelto; })[0];
    if (d) {
      var s = pannello(g, 'Scheda ' + (d.nome || d.id), 'largo');
      if (statoDi(d) === 'online') { s.appendChild(el('p', null, 'È quella collegata adesso.')); s.appendChild(bottone('Apri la configurazione', 'ambra', function () { vai('configuration'); })); }
      else {
        s.appendChild(el('p', 'tenue', 'Ultima configurazione letta ' + quando(ms(d.visto)) + (d.da ? ' da ' + d.da : '') + '. Per cambiarla collega la scheda.'));
        datiTesta(s, d);
        var t = el('table', 'param'); Object.keys(d.cfg || {}).forEach(function (k) { var r = el('tr'); r.appendChild(el('td', 'tenue', k)); r.appendChild(el('td', null, String(d.cfg[k]))); t.appendChild(r); });
        s.appendChild(t);
        pulsantiCollega(s);
      }
    }
  };

  function valoreCampo(m, v) {
    if (m.tipo === 'bool') return v ? '1' : '0';
    if (v == null) return '';
    return String(v);
  }
  PAGINE.configuration = function (c) {
    titolo(c, 'CONFIGURATION', W.info ? (W.info.nome + ' · ' + (RUOLI[W.info.ruolo] || W.info.ruolo)) : '');
    if (!W.conn) { var p0 = pannello(c, 'Nessun dispositivo collegato'); p0.appendChild(el('p', 'tenue', 'Collega la scheda da configurare.')); pulsantiCollega(p0); return; }
    if (W.vecchio) {
      var av = el('div', 'avviso rosso'); av.innerHTML = 'Questa scheda non ha il <b>firmware unico</b>: Workbench non può configurarla. Caricalo dalla <a href="../firmware/" target="_blank">pagina firmware</a> (la prima volta cancellando la scheda), poi ricollegala.';
      c.appendChild(av); pulsantiCollega(c); return;
    }
    if (!W.info || !W.schema) { c.appendChild(el('p', 'tenue', 'Leggo la scheda…')); pulsantiCollega(c); return; }
    var g = el('div', 'griglia'); c.appendChild(g);
    var p = pannello(g, 'Dispositivo', 'largo'); datiTesta(p, W.info);
    if (W.info.lora) p.appendChild(el('div', 'avviso rosso', 'La radio LoRa non è partita (errore ' + W.info.lora + '): controlla antenna e scheda.'));
    // ruolo
    var rr = el('div', 'btns'), sel = el('select');
    Object.keys(RUOLI).forEach(function (k) { var o = el('option', null, RUOLI[k]); o.value = k; if (k === W.info.ruolo) o.selected = true; sel.appendChild(o); });
    sel.style.cssText = 'background:#0c120b;border:1px solid var(--bordo2);padding:7px 8px;min-width:200px';
    rr.appendChild(sel);
    rr.appendChild(bottone('Cambia ruolo', '', function () {
      if (sel.value === W.info.ruolo) { toast('È già ' + RUOLI[sel.value]); return; }
      chiedi('Cambiare il ruolo da ' + RUOLI[W.info.ruolo] + ' a ' + RUOLI[sel.value] + '? La scheda si riavvia e le impostazioni del ruolo nuovo partono dai valori di fabbrica (quelle comuni restano).', 'Cambia ruolo').then(function (si) {
        if (!si) return;
        registra(W.info.id, 'ruolo', W.info.ruolo + ' → ' + sel.value);
        var via = W.conn.via;
        W.info = null; W.schema = null;
        invia('ruolo ' + sel.value).then(function () { toast(via === 'BT' ? 'Riavvio: ricollega il Bluetooth tra qualche secondo' : 'Riavvio…'); }).catch(function () {});
        aggiorna();
      });
    }));
    rr.appendChild(bottone('Disconnetti', 'rosso', scollega));
    p.appendChild(rr);
    // impostazioni
    var q = pannello(g, 'Parametri', 'largo');
    var t = el('table', 'param'), h = el('tr'); ['Parametro', 'Valore', ''].forEach(function (x) { h.appendChild(el('th', null, x)); }); t.appendChild(h);
    (W.schema.imp || []).forEach(function (m) {
      var att = W.info.cfg ? W.info.cfg[m.k] : null, r = el('tr');
      if (m.k in W.mod) r.className = 'mod';
      if (W.esiti[m.k] && W.esiti[m.k].err) r.className = 'err';
      var a = el('td'); a.appendChild(el('div', null, m.nome)); a.appendChild(el('div', 'def', m.k + (m.tipo === 'int' || m.tipo === 'decimale' ? ' · ' + m.min + '…' + m.max : '') + ' · fabbrica ' + (m.def === '' ? '(vuoto)' : m.tipo === 'scelta' ? m.scelte[+m.def] : m.tipo === 'bool' ? (m.def === '1' ? 'sì' : 'no') : m.def)));
      r.appendChild(a);
      var b = el('td'), inp;
      if (m.tipo === 'bool' || m.tipo === 'scelta') {
        inp = el('select');
        (m.tipo === 'bool' ? [['1', 'SÌ'], ['0', 'NO']] : m.scelte.map(function (s) { return [s, s.toUpperCase()]; })).forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; inp.appendChild(x); });
      } else {
        inp = el('input'); inp.type = m.tipo === 'testo' ? 'text' : 'number';
        if (m.tipo !== 'testo') { inp.min = m.min; inp.max = m.max; inp.step = m.tipo === 'decimale' ? '0.001' : '1'; } else inp.maxLength = +m.max;
        inp.spellcheck = false;
      }
      var orig = valoreCampo(m, att);
      inp.value = m.k in W.mod ? W.mod[m.k] : orig;
      inp.oninput = inp.onchange = function () {
        var v = inp.value; if (m.tipo === 'testo' && m.k !== 'pwd') { v = v.toUpperCase(); }
        if (v === orig) delete W.mod[m.k]; else W.mod[m.k] = v;
        delete W.esiti[m.k];
        r.className = m.k in W.mod ? 'mod' : '';
        contaMod();
      };
      b.appendChild(inp); r.appendChild(b);
      var e = el('td');
      if (W.esiti[m.k]) e.appendChild(el('div', W.esiti[m.k].err ? 'msg' : 'ok', W.esiti[m.k].err || '✓ salvato'));
      r.appendChild(e);
      t.appendChild(r);
    });
    q.appendChild(t);
    var bb = el('div', 'btns'); bb.style.marginTop = '12px';
    var bLeggi = bottone('Leggi', '', function () { W.mod = {}; W.esiti = {}; leggi(); });
    var bApplica = bottone('Applica', 'ambra', applica);
    var bRip = bottone('Ripristina', 'rosso', ripristina);
    [bLeggi, bApplica, bRip].forEach(function (x) { x.disabled = W.occupato; bb.appendChild(x); });
    var nm = el('span', 'tenue piccolo'); nm.style.alignSelf = 'center'; bb.appendChild(nm);
    function contaMod() { var n = Object.keys(W.mod).length; nm.textContent = n ? n + ' da applicare' : ''; bApplica.disabled = W.occupato || !n; }
    contaMod();
    q.appendChild(bb);
  };
  function applica() {
    var chiavi = Object.keys(W.mod); if (!chiavi.length || !W.info) return;
    W.occupato = true; aggiorna();
    var id = W.info.id, fatti = [], p = Promise.resolve();
    chiavi.forEach(function (k) {
      p = p.then(function () {
        return richiesta('set ' + k + ' ' + (W.mod[k] === '' ? '-' : W.mod[k]), function (j) { return (j.wb === 'ok' || j.wb === 'errore') && j.k === k; }, 4000).then(function (j) {
          if (j.wb === 'errore') W.esiti[k] = { err: j.testo }; else { W.esiti[k] = { ok: true }; fatti.push(k + '=' + W.mod[k]); }
        }, function (e) { W.esiti[k] = { err: e.message }; });
      });
    });
    p.then(function () { return richiesta('info', function (j) { return j.wb === 'info'; }, 4000).catch(function () {}); }).then(function () {
      // controllo: il valore riletto deve essere quello mandato
      var sch = (W.schema && W.schema.imp) || [];
      chiavi.forEach(function (k) {
        if (!W.esiti[k] || W.esiti[k].err) return;
        var m = sch.filter(function (x) { return x.k === k; })[0]; if (!m || !W.info || !W.info.cfg) return;
        var letto = valoreCampo(m, W.info.cfg[k]), voluto = W.mod[k];
        var uguale = m.tipo === 'decimale' || m.tipo === 'int' ? Math.abs(parseFloat(letto) - parseFloat(voluto)) < 0.0005 : letto === voluto;
        if (!uguale) W.esiti[k] = { err: 'riletto ' + letto + ': non confermato' };
        else delete W.mod[k];
      });
      if (fatti.length) registra(id, 'applica', fatti.join(', '));
      var errori = chiavi.filter(function (k) { return W.esiti[k] && W.esiti[k].err; }).length;
      toast(errori ? errori + ' parametri NON salvati' : 'Salvato e controllato');
      W.occupato = false; aggiorna();
    });
  }
  function ripristina() {
    if (!W.info) return;
    chiedi('Riportare ' + W.info.nome + ' ai valori di fabbrica del ruolo ' + (RUOLI[W.info.ruolo] || W.info.ruolo) + '? Il ruolo resta.', 'Ripristina').then(function (si) {
      if (!si) return;
      W.occupato = true; aggiorna();
      var id = W.info.id;
      richiesta('ripristina', function (j) { return j.wb === 'ok' && j.k === 'ripristina'; }, 4000).then(function () {
        registra(id, 'ripristina', 'valori di fabbrica'); toast('Valori di fabbrica');
        return richiesta('info', function (j) { return j.wb === 'info'; }, 4000);
      }).catch(function (e) { toast('Ripristino: ' + e.message); }).then(function () { W.mod = {}; W.esiti = {}; W.occupato = false; aggiorna(); });
    });
  }

  function aggiungiRiga(con, r) {
    var cls = r.d === '>' ? 'out' : r.d === '#' ? 'sis' : r.s.charAt(0) === '{' ? 'js' : 'in';
    var d = el('div', cls, ora(r.t) + ' ' + (r.d === '>' ? '> ' : r.d === '#' ? '' : '') + r.s);
    var giu = con.scrollTop + con.clientHeight >= con.scrollHeight - 30;
    con.appendChild(d); if (con.childNodes.length > 800) con.removeChild(con.firstChild);
    if (giu) con.scrollTop = con.scrollHeight;
  }
  PAGINE.monitoring = function (c) {
    titolo(c, 'MONITORING', 'tutto quello che dice la scheda');
    var p = pannello(c, W.conn ? 'Collegato via ' + W.conn.via : 'Nessun dispositivo collegato', 'largo');
    pulsantiCollega(p);
    var con = el('div', 'console'); con.id = 'console'; con.style.marginTop = '10px'; p.appendChild(con);
    W.righe.forEach(function (r) { aggiungiRiga(con, r); }); con.scrollTop = con.scrollHeight;
    var f = el('form', 'cmd'), i = el('input'); i.placeholder = 'comando (info, stato, set nome NORD, gpsreset…)'; i.spellcheck = false;
    f.appendChild(i); var b = bottone('Invia', 'ambra'); b.type = 'submit'; f.appendChild(b);
    f.onsubmit = function (e) { e.preventDefault(); var v = i.value.trim(); if (!v) return; invia(v).catch(function () {}); i.value = ''; };
    p.appendChild(f);
    p.appendChild(bottone('Svuota', '', function () { W.righe = []; con.innerHTML = ''; }));
  };
  PAGINE.tools = function (c) {
    titolo(c, 'TOOLS');
    var g = el('div', 'griglia'); c.appendChild(g);
    var a = pannello(g, 'Firmware'); a.appendChild(el('p', 'tenue', 'Carica il firmware unico sulle schede col cavo (Chrome o Edge su computer). La prima volta cancellando la scheda, dopo mai.'));
    var l = el('a', 'btn ambra', 'Apri la pagina firmware'); l.href = '../firmware/'; l.target = '_blank'; l.style.display = 'inline-block'; l.style.textDecoration = 'none'; a.appendChild(l);
    var b = pannello(g, 'Programmatore beacon'); b.appendChild(el('p', 'tenue', 'In arrivo: programmazione dei tag con una scheda in ruolo "Programmatore beacon".'));
    var d = pannello(g, 'Prova di portata'); d.appendChild(el('p', 'tenue', 'In arrivo: due schede si scambiano messaggi e vedi segnale e distanza.'));
  };
  PAGINE.settings = function (c) {
    titolo(c, 'SETTINGS');
    var p = pannello(c, 'Account');
    p.appendChild(el('p', null, (W.chi || '') + (W.user && W.user.email ? ' · ' + W.user.email : '')));
    p.appendChild(bottone('Esci', '', function () { firebase.auth().signOut(); }));
    var q = pannello(c, 'Installazione');
    q.appendChild(el('p', 'tenue', 'Su Windows: in Chrome o Edge, icona "Installa" nella barra dell\'indirizzo. Workbench avrà la sua icona e la sua finestra e funziona anche senza internet (dopo il primo accesso).'));
  };
  PAGINE.logs = function (c) {
    titolo(c, 'LOGS', W.log.length + ' righe');
    var p = pannello(c, 'Registro', 'largo');
    p.appendChild(bottone('Esporta CSV', '', function () {
      var csv = 'ora;dispositivo;id;azione;dettagli;chi\n' + W.log.map(function (r) { return [new Date(r.t).toISOString(), r.nome, r.id, r.azione, r.testo, r.chi].map(function (x) { return '"' + String(x == null ? '' : x).replace(/"/g, '""') + '"'; }).join(';'); }).join('\n');
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })); a.download = 'workbench-log.csv'; a.click();
    }));
    p.appendChild(el('div', null, ' '));
    righeLog(p, 300);
  };
  PAGINE.about = function (c) {
    titolo(c, 'ABOUT');
    var p = pannello(c, null);
    var i = el('img'); i.src = 'img/logo.svg'; i.style.width = '96px'; p.appendChild(i);
    p.appendChild(el('h2', null, 'Workbench ' + VERSIONE));
    p.appendChild(el('p', null, 'Configurazione dei dispositivi LoRa di Airsoft Conflict: bandiere, HQ, pattuglie, ripetitori, programmatore beacon.'));
    p.appendChild(el('p', 'tenue', 'Serve il firmware unico 2.x sulle schede.'));
  };

  // ---------------------------------------------------------------- orologio e rete
  function orologio() { $('orologio').textContent = new Date().toLocaleTimeString('it-IT'); }
  setInterval(orologio, 1000); orologio();
  function rete() { var s = $('sys'); var on = navigator.onLine; s.className = 'sys' + (on ? '' : ' off'); s.querySelector('span').textContent = on ? 'SYSTEM ONLINE' : 'OFFLINE · LOCALE'; }
  window.addEventListener('online', rete); window.addEventListener('offline', rete); rete();

  // ---------------------------------------------------------------- accesso
  function gate(html, fn) { var g = $('gate'); g.hidden = false; g.innerHTML = '<div class="box"><img src="img/logo.svg" alt=""><h2>WORKBENCH</h2>' + html + '</div>'; if (fn) fn(g); }
  function avvia() {
    var C = window.S40_CONFIG;
    if (!window.firebase || !C) { gate('<p>Database non raggiungibile.</p>'); return; }
    firebase.initializeApp(C.firebase);
    var db = firebase.firestore();
    try { db.enablePersistence({ synchronizeTabs: true }).catch(function () {}); } catch (e) {}
    gate('<p class="tenue">Caricamento…</p>');
    firebase.auth().onAuthStateChanged(function (u) {
      W.user = u;
      if (!u) {
        gate('<p class="tenue">Accedi con lo stesso account dell\'app.</p><button class="btn ambra" id="entra">Accedi con Google</button>', function (g) {
          g.querySelector('#entra').onclick = function () { firebase.auth().signInWithPopup(new firebase.auth.GoogleAuthProvider()).catch(function (e) { toast(e.message); }); };
        });
        return;
      }
      var dev = (u.email || '').toLowerCase() === String(C.adminEmail || '').toLowerCase();
      Promise.all([db.collection('utenti').doc(u.uid).get().catch(function () { return null; }), db.collection('config').doc('permessi').get().catch(function () { return null; })]).then(function (r) {
        var me = r[0] && r[0].exists ? r[0].data() : {}, tab = r[1] && r[1].exists ? r[1].data() : null;
        var ruolo = me.ruolo || 'truppa';
        var def = { organizzatore: true };
        var ok = dev || (tab && tab[ruolo] && 'workbench' in tab[ruolo] ? tab[ruolo].workbench === true : !!def[ruolo]);
        W.chi = me.callsign || u.displayName || u.email;
        $('utente').textContent = W.chi;
        if (!ok) {
          gate('<p>Il tuo account non ha il permesso <b>Workbench</b>.</p><p class="tenue">Chiedilo al developer (Ruoli e permessi nell\'app).</p><button class="btn" id="esci">Esci</button>', function (g) { g.querySelector('#esci').onclick = function () { firebase.auth().signOut(); }; });
          return;
        }
        W.ok = true; W.db = db; $('gate').hidden = true;
        ascolta();
        var h = (location.hash || '').slice(1); if (PAGINE[h]) W.pagina = h;
        disegna();
      });
    });
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () {});
  avvia();
})();
