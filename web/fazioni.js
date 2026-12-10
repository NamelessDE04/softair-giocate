/* Airsoft Conflict — giocate a fazioni (modello Arma Reforger: Conflict).
   Lo stato della partita si ricalcola sempre dall'elenco degli eventi con il loro orario:
   - { tipo:'zona', uid, team, pt, t }      il giocatore è nel cerchio del punto pt (pt null = fuori); ripetuto ogni 45 s
   - { tipo:'ordine', team, pt, azione, t } ordine del comandante umano alla sua fazione
   Così ogni telefono arriva allo stesso risultato anche se gli eventi arrivano in ritardo (zone senza rete). */
(function () {
  'use strict';

  var REGOLE = { raggio: 30, tConquista: 300, tNeutro: 180, minGiocatori: 1, chiavi: 2, tVittoria: 600 };
  var SCADENZA = 100000;   // una presenza vale 100 s dopo l'ultimo segnale
  var PASSO = 2000;        // il motore ragiona a passi di 2 s

  function regole(g) { return Object.assign({}, REGOLE, g.regole || {}); }
  function punto(campo, id) { return campo.punti.filter(function (p) { return p.id === id; })[0]; }
  function vicini(campo, id) {
    var v = []; campo.link.forEach(function (l) { if (l[0] === id) v.push(l[1]); else if (l[1] === id) v.push(l[0]); }); return v;
  }
  // posizione di un punto sull'immagine: pixel salvati dall'editor, oppure calcolati dalle coordinate
  function pxP(campo, p) { return p.x != null ? { x: p.x, y: p.y } : px(campo, p.lat, p.lon); }
  function mpp(campo) { return campo.mPerPx || 1; }
  function px(campo, lat, lon) { var c = campo.geo; return { x: c.cx[0] * lon + c.cx[1] * lat + c.cx[2], y: c.cy[0] * lon + c.cy[1] * lat + c.cy[2] }; }
  function latlon(campo, x, y) {
    var c = campo.geo, a = c.cx[0], b = c.cx[1], d = c.cy[0], e = c.cy[1], X = x - c.cx[2], Y = y - c.cy[2], det = a * e - b * d;
    return { lon: (X * e - b * Y) / det, lat: (a * Y - d * X) / det };
  }
  function metri(a, b) {
    var R = 6371000, la = (a.lat + b.lat) / 2 * Math.PI / 180;
    var dx = (b.lon - a.lon) * Math.PI / 180 * Math.cos(la) * R, dy = (b.lat - a.lat) * Math.PI / 180 * R;
    return Math.sqrt(dx * dx + dy * dy);
  }
  // in quale cerchio si trova una posizione (il più vicino)
  function zonaDi(g, campo, pos) {
    var r0 = regole(g).raggio, best = null, bd = 1e9;
    campo.punti.forEach(function (p) {
      if (p.tipo === 'mob' || p.lat == null) return;
      var r = p.raggio || r0, d = metri(pos, p); if (d <= r && d < bd) { bd = d; best = p.id; }
    });
    return best;
  }

  // ---------- motore
  function stato(g, campo, eventi, tNow) {
    var R = regole(g), owner = {}, prog = {}, conteso = {}, presenti = {};
    var squadre = g.fazioni.map(function (f) { return f.team; });
    campo.punti.forEach(function (p) { owner[p.id] = null; });
    g.fazioni.forEach(function (f) { owner[f.mob] = f.team; (f.partenza || []).forEach(function (q) { owner[q] = f.team; }); });
    var chiavi = campo.punti.filter(function (p) { return p.tipo === 'chiave'; }).map(function (p) { return p.id; });
    var ev = eventi.filter(function (e) { return e.tipo === 'zona'; }).sort(function (a, b) { return a.t - b.t; });
    var ultimo = {}, k = 0, trans = [], vitDa = {}, vincitore = null, tFine = g.inizio + g.durata * 60000;
    var fine = Math.min(tNow, tFine);
    function attaccabile(team, pid) { return vicini(campo, pid).some(function (q) { return owner[q] === team; }); }
    function conta(t) {
      var c = {}; campo.punti.forEach(function (p) { c[p.id] = {}; });
      Object.keys(ultimo).forEach(function (u) {
        var e = ultimo[u]; if (!e.pt || (t - e.t > SCADENZA && !(e.sim && String(e.uid).indexOf('sim-') === 0)) || !c[e.pt]) return;   // i pallini simulati restano finché non si spostano
        c[e.pt][e.team] = (c[e.pt][e.team] || 0) + 1;
      });
      return c;
    }
    for (var t = g.inizio; t <= fine && !vincitore; t += PASSO) {
      while (k < ev.length && ev[k].t <= t) { ultimo[ev[k].uid] = ev[k]; k++; }
      presenti = conta(t);
      campo.punti.forEach(function (p) {
        if (p.tipo === 'mob') return;
        var pres = presenti[p.id], qui = Object.keys(pres).filter(function (s) { return pres[s] > 0 && squadre.indexOf(s) >= 0; });
        // conta la differenza: 2 rossi e 1 blu = i rossi avanzano come se fossero 1; pari = conteso, tutto fermo
        qui.sort(function (a, b) { return pres[b] - pres[a]; });
        var vantaggio = qui.length ? pres[qui[0]] - (qui.length > 1 ? pres[qui[1]] : 0) : 0;
        conteso[p.id] = qui.length > 1 && vantaggio === 0;
        if (conteso[p.id]) return;                       // conteso: tutto fermo
        var pr = prog[p.id];
        if (qui.length >= 1) {
          var X = qui[0], n = vantaggio;
          if (owner[p.id] === X) { if (pr && pr.team !== X) { pr.v -= PASSO; if (pr.v <= 0) delete prog[p.id]; } return; }
          if (!attaccabile(X, p.id) || n < R.minGiocatori) return;
          var rate = Math.min(2, 1 + 0.5 * (n - 1));
          if (!pr || pr.team !== X) {
            pr = prog[p.id] = { team: X, v: 0 };
            trans.push({ t: t, tipo: owner[p.id] ? 'attacco' : 'avanzata', pt: p.id, team: X, contro: owner[p.id] });
          }
          pr.v += rate * PASSO;
          var serve = (owner[p.id] ? R.tConquista : R.tNeutro) * 1000;
          if (pr.v >= serve) {
            trans.push({ t: t, tipo: 'conquista', pt: p.id, team: X, contro: owner[p.id] });
            owner[p.id] = X; delete prog[p.id];
          }
        } else if (pr) { pr.v -= PASSO / 2; if (pr.v <= 0) delete prog[p.id]; }
      });
      squadre.forEach(function (s) {
        if (R.attacco && s !== R.attacco) return;   // addestramento: vince in anticipo solo l'attacco, la difesa vince allo scadere
        var n = chiavi.filter(function (c) { return owner[c] === s; }).length;
        if (chiavi.length && n >= Math.min(R.chiavi, chiavi.length)) {
          if (vitDa[s] == null) { vitDa[s] = t; trans.push({ t: t, tipo: 'contovittoria', team: s }); }
          if (t - vitDa[s] >= R.tVittoria * 1000) { vincitore = s; trans.push({ t: t, tipo: 'vittoria', team: s }); }
        } else if (vitDa[s] != null) { vitDa[s] = null; trans.push({ t: t, tipo: 'stopvittoria', team: s }); }
      });
    }
    if (!vincitore && tNow >= tFine) {
      var conti = squadre.map(function (s) { return { s: s, n: chiavi.filter(function (c) { return owner[c] === s; }).length, tot: Object.keys(owner).filter(function (q) { return owner[q] === s; }).length }; })
        .sort(function (a, b) { return b.n - a.n || b.tot - a.tot; });
      if (R.attacco) { vincitore = squadre.filter(function (q) { return q !== R.attacco; })[0]; trans.push({ t: tFine, tipo: 'vittoria', team: vincitore, aTempo: true }); }
      else if (conti.length > 1 && (conti[0].n > conti[1].n || conti[0].tot > conti[1].tot)) { vincitore = conti[0].s; trans.push({ t: tFine, tipo: 'vittoria', team: vincitore, aTempo: true }); }
      else trans.push({ t: tFine, tipo: 'pareggio' });
    }
    var serveDi = function (pid) { return (owner[pid] ? R.tConquista : R.tNeutro) * 1000; };
    return {
      owner: owner, prog: prog, conteso: conteso, presenti: presenti, chiavi: chiavi, transizioni: trans, vincitore: vincitore,
      finita: !!vincitore || tNow >= tFine, regole: R, serveDi: serveDi,
      attaccabile: function (team, pid) { return vicini(campo, pid).some(function (q) { return owner[q] === team; }); },
      chiaviDi: function (s) { return chiavi.filter(function (c) { return owner[c] === s; }).length; },
      vittoriaTra: function (s) { return vitDa[s] == null ? null : vitDa[s] + R.tVittoria * 1000 - Math.min(tNow, tFine); }
    };
  }

  // ---------- comandante automatico: ordini ricavati dallo stato, uguali su ogni telefono della fazione
  function distanzaHop(campo, da, a) {
    var vis = {}; vis[da] = 0; var coda = [da];
    while (coda.length) { var x = coda.shift(); if (x === a) return vis[x]; vicini(campo, x).forEach(function (y) { if (vis[y] == null) { vis[y] = vis[x] + 1; coda.push(y); } }); }
    return 99;
  }
  function ordiniIA(g, campo, st, team) {
    var f = g.fazioni.filter(function (x) { return x.team === team; })[0], nemici = g.fazioni.filter(function (x) { return x.team !== team; });
    var o = [], nome = function (id) { return punto(campo, id).nome; };
    Object.keys(st.prog).forEach(function (pid) {
      var pr = st.prog[pid];
      if (st.owner[pid] === team && pr.team !== team) o.push({ prio: punto(campo, pid).tipo === 'chiave' ? 9 : 6, azione: 'difendi', pt: pid, testo: nome(pid) + ' sotto attacco: serve rinforzo!' });
    });
    Object.keys(st.conteso).forEach(function (pid) {
      if (st.conteso[pid] && st.owner[pid] === team) o.push({ prio: 7, azione: 'difendi', pt: pid, testo: 'Scontro a ' + nome(pid) + ': tenete la posizione' });
    });
    nemici.forEach(function (n) {
      var tra = st.vittoriaTra(n.team);
      if (tra != null) {
        var bersaglio = st.chiavi.filter(function (c) { return st.owner[c] === n.team && st.attaccabile(team, c); })[0];
        if (bersaglio) o.push({ prio: 10, azione: 'attacca', pt: bersaglio, testo: 'Il nemico vince tra ' + mmss(tra) + ': attaccate ' + nome(bersaglio) + '!' });
      }
    });
    var mia = st.vittoriaTra(team);
    if (mia != null) o.push({ prio: 8, azione: 'tieni', testo: 'Tenete i punti chiave: vittoria tra ' + mmss(mia) });
    var libere = st.chiavi.filter(function (c) { return st.owner[c] !== team && st.attaccabile(team, c); })
      .sort(function (a, b) { return distanzaHop(campo, f.mob, a) - distanzaHop(campo, f.mob, b); });
    if (libere.length) o.push({ prio: 5, azione: 'attacca', pt: libere[0], testo: (st.owner[libere[0]] ? 'Attaccate ' : 'Conquistate ') + nome(libere[0]) + ' (punto chiave)' });
    else {
      // nessuna chiave raggiungibile: allargare la rete verso la chiave più vicina
      var verso = campo.punti.filter(function (p) { return p.tipo !== 'mob' && st.owner[p.id] !== team && st.attaccabile(team, p.id); })
        .sort(function (a, b) { return Math.min.apply(null, st.chiavi.map(function (c) { return distanzaHop(campo, a.id, c); })) - Math.min.apply(null, st.chiavi.map(function (c) { return distanzaHop(campo, b.id, c); })); })[0];
      if (verso) o.push({ prio: 4, azione: 'attacca', pt: verso.id, testo: 'Prendete ' + verso.nome + ' per aprire la strada' });
    }
    return o.sort(function (a, b) { return b.prio - a.prio; }).slice(0, 2);
  }
  /* ---------- addestramento: il comandante automatico della difesa dà a ogni difensore il suo posto.
     difensori: elenco degli uid in difesa (stesso ordine su ogni telefono). Risultato: { uid: { pt, testo, rinforzo } }.
     I posti ruotano ogni 8 minuti tra le aree di pari importanza, così l'attacco non trova sempre gli stessi. */
  function postiDifesa(g, campo, st, team, difensori, tNow) {
    var nemico = g.fazioni.filter(function (f) { return f.team !== team; })[0];
    var tipo = function (id) { return punto(campo, id).tipo; }, nome = function (id) { return punto(campo, id).nome; };
    var mie = campo.punti.filter(function (p) { return p.tipo !== 'mob' && st.owner[p.id] === team; }).map(function (p) { return p.id; });
    var turno = Math.max(0, Math.floor((tNow - g.inizio) / 480000));
    function caso(id) { var h = turno * 2654435761 % 4294967296; for (var i = 0; i < id.length; i++) h = (h ^ id.charCodeAt(i)) * 16777619 % 4294967296; return h / 4294967296; }
    var lista = mie.map(function (id) {
      var fronte = vicini(campo, id).some(function (q) { return nemico && st.owner[q] === nemico.team; });
      var pr = st.prog[id], attaccato = (pr && pr.team !== team) || st.conteso[id];
      var peso = (tipo(id) === 'chiave' ? 3 : 1) + (fronte ? 2 : 0) + (attaccato ? 6 : 0) + caso(id) * 0.9;
      return { id: id, peso: peso, attaccato: !!attaccato };
    });
    // nessuna area da difendere: si va a riprendere quella collegata più vicina
    if (!lista.length) {
      var f = g.fazioni.filter(function (x) { return x.team === team; })[0];
      var bers = campo.punti.filter(function (p) { return p.tipo !== 'mob' && st.attaccabile(team, p.id); })[0];
      var r0 = {}; difensori.forEach(function (u) { r0[u] = bers ? { pt: bers.id, testo: 'Contrattacco: riprendete ' + bers.nome } : { pt: f && f.mob, testo: 'Tornate alla base' }; });
      return r0;
    }
    lista.sort(function (a, b) { return b.peso - a.peso; });
    // prima un difensore per ognuna delle aree più importanti, poi i restanti dove serve di più (le aree attaccate per prime)
    var posti = [], n = difensori.length;
    lista.slice(0, n).forEach(function (a) { posti.push(a); });
    var i = 0, urgenti = lista.filter(function (a) { return a.attaccato; }), pool = urgenti.length ? urgenti : lista.slice(0, Math.max(1, Math.ceil(n / 2)));
    while (posti.length < n) { posti.push(pool[i % pool.length]); i++; }
    var out = {};
    difensori.forEach(function (u, k) {
      var a = posti[k];
      out[u] = { pt: a.id, rinforzo: a.attaccato, testo: a.attaccato ? 'Rinforzo! ' + nome(a.id) + ' è sotto attacco' : 'Il tuo posto: difendi ' + nome(a.id) };
    });
    return out;
  }

  function ordiniUmani(eventi, team) {
    return eventi.filter(function (e) { return e.tipo === 'ordine' && e.team === team; }).sort(function (a, b) { return b.t - a.t; }).slice(0, 2)
      .map(function (e) { return { azione: e.azione, pt: e.pt, testo: e.testo, t: e.t }; });
  }
  function mmss(ms) { ms = Math.max(0, ms); var s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + ('0' + s % 60).slice(-2); }

  // ---------- mappa di gioco (simbologia del video: cerchi, stelle, bandiere, collegamenti tratteggiati)
  /* opts: { g, campo, team (la mia fazione), colori:{fazione:hex}, nomi:{fazione:nome}, ora():ms,
             anteprima: bool (solo cartina, niente partita), comandante: bool, onOrdine(pt, azione, testo),
             onTocco(lat,lon) (solo prova), gps: bool, onZona(pt), extra(): [{lat,lon,team}], onMenu() } */
  function hms(ms) {
    ms = Math.max(0, ms); var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    return (h ? h + ':' + ('0' + m).slice(-2) : m) + ':' + ('0' + s % 60).slice(-2);
  }
  // ---------- stile della mappa in gioco: la cartina viene "ridisegnata" scura, come un'incisione (solo a schermo)
  var TEMI = {
    seppia: { nome: 'Incisione seppia', bg: [38, 32, 27], ink: [222, 204, 172] },
    militare: { nome: 'Verde militare', bg: [30, 33, 26], ink: [196, 206, 170] },
    notte: { nome: 'Notte', bg: [22, 24, 28], ink: [190, 200, 215] },
    originale: { nome: 'Originale (colori della cartina)' }
  };
  var cacheTemi = {};
  function applicaTema(src, tema) {
    var T = TEMI[tema];
    if (!T || !T.bg || !src) return Promise.resolve(null);
    var chiave = tema + ':' + src.length + ':' + src.slice(-40);
    if (cacheTemi[chiave]) return cacheTemi[chiave];
    cacheTemi[chiave] = new Promise(function (ok) {
      var im = new Image();
      im.onload = function () {
        try {
          var cv = document.createElement('canvas'); cv.width = im.naturalWidth; cv.height = im.naturalHeight;
          var x = cv.getContext('2d'); x.drawImage(im, 0, 0);
          var d = x.getImageData(0, 0, cv.width, cv.height), p = d.data, i;
          // il colore di fondo della cartina (il più frequente, chiaro) diventa lo sfondo scuro; le linee diventano chiare
          var h = new Uint32Array(256), tot = 0;
          for (i = 0; i < p.length; i += 16) { h[Math.round(0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2])]++; tot++; }
          var acc = 0, med = 200; for (var k = 255; k >= 0; k--) { acc += h[k]; if (acc > tot * 0.5) { med = k; break; } }
          var off = 1 - med / 255 + 0.04, gain = 1 / Math.max(0.25, (med / 255) * 0.75), bg = T.bg, ink = T.ink;
          for (i = 0; i < p.length; i += 4) {
            var L = (0.3 * p[i] + 0.59 * p[i + 1] + 0.11 * p[i + 2]) / 255;
            var t = Math.min(1, Math.max(0, (1 - L - off) * gain)); t = Math.pow(t, 0.7);
            var n = (Math.random() - 0.5) * 6;
            p[i] = bg[0] + (ink[0] - bg[0]) * t + n; p[i + 1] = bg[1] + (ink[1] - bg[1]) * t + n; p[i + 2] = bg[2] + (ink[2] - bg[2]) * t + n;
          }
          x.putImageData(d, 0, 0);
          cv.toBlob(function (b) { ok(b ? URL.createObjectURL(b) : null); }, 'image/jpeg', 0.9);
        } catch (e) { ok(null); }
      };
      im.onerror = function () { ok(null); };
      im.src = src;
    });
    return cacheTemi[chiave];
  }
  function temaDi(campo) { return campo.tema || 'seppia'; }

  // nomi delle aree come li vede una fazione (es. "Cervino" per una, "Atlanta" per l'altra)
  function localizza(campo, team) {
    if (!team) return campo;
    var c2 = Object.assign({}, campo);
    c2.punti = campo.punti.map(function (p) { var n = p.nomi && p.nomi[team]; return n ? Object.assign({}, p, { nome: n }) : p; });
    return c2;
  }
  function vista(box, opts) {
    var campo = localizza(opts.campo, opts.team), g = opts.g, ante = !!opts.anteprima;
    // anteprima: cartina fissa e centrata (niente trascinamento né zoom), salvo chi deve muoversi sul campo (posa dei QR)
    var fissa = ante && !opts.mobile;
    box.innerHTML = '';
    box.classList.add('fz'); if (fissa) box.classList.add('fz-fissa');
    var mapBox = el('div', 'fz-map'), inner = el('div', 'fz-inner'), img = new Image();
    var tema = temaDi(campo);
    img.className = 'fz-img'; img.draggable = false;
    if (TEMI[tema] && TEMI[tema].bg) {
      box.classList.add('tema-scuro'); img.classList.add('con-tema'); img.style.visibility = 'hidden';
      applicaTema(campo.img, tema).then(function (u) {
        if (u) img.src = u; else { img.classList.remove('con-tema'); img.src = campo.img; }
        img.style.visibility = '';
      });
    } else img.src = campo.img;
    var svgNS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + campo.w + ' ' + campo.h); svg.setAttribute('class', 'fz-svg');
    inner.style.width = campo.w + 'px'; inner.style.height = campo.h + 'px';
    inner.appendChild(img); inner.appendChild(svg); mapBox.appendChild(inner);
    box.appendChild(mapBox);
    var top = el('div', 'fz-top'), pop = el('div', 'fz-pop'), ordine = el('div', 'fz-ordine'), stato_ = el('div', 'fz-stato'), score = el('div', 'fz-score');
    if (!ante) { box.appendChild(top); box.appendChild(ordine); box.appendChild(pop); box.appendChild(stato_); box.appendChild(score); }
    else box.appendChild(pop);
    var btnCentra = el('button', 'fz-centra', '◎'); btnCentra.type = 'button'; btnCentra.setAttribute('aria-label', 'Centra la mappa');
    btnCentra.onclick = function () { if (mia && campo.geo) centraSu(mia); else adatta(); };
    if (!fissa) box.appendChild(btnCentra);

    // --- pan e zoom
    var vw = 0, vh = 0, sc = 1, tx = 0, ty = 0, minSc = 0.2;
    function adatta() {
      vw = mapBox.clientWidth; vh = mapBox.clientHeight;
      if (!vw || !vh) return;
      minSc = Math.min(vw / campo.w, vh / campo.h);
      // i punti riempiono lo schermo (lasciando spazio alle barre)
      var xs = [], ys = [];
      campo.punti.forEach(function (p) { var q = pxP(campo, p); xs.push(q.x); ys.push(q.y); });
      if (opts.inquadra && campo.geo) opts.inquadra().forEach(function (g) { var q = px(campo, g.lat, g.lon); xs.push(q.x); ys.push(q.y); });
      if (!xs.length) { xs = [70, campo.w - 70]; ys = [80, campo.h - 80]; }
      var x0 = Math.min.apply(null, xs) - 70, x1 = Math.max.apply(null, xs) + 70, y0 = Math.min.apply(null, ys) - 80, y1 = Math.max.apply(null, ys) + 80;
      var padT = ante ? 20 : 110, padB = ante ? 20 : 150;
      sc = Math.max(minSc, Math.min(vw / (x1 - x0), (vh - padT - padB) / (y1 - y0)));
      tx = vw / 2 - (x0 + x1) / 2 * sc; ty = padT + (vh - padT - padB) / 2 - (y0 + y1) / 2 * sc; applica();
    }
    function centraSu(pos) { var q = px(campo, pos.lat, pos.lon); tx = vw / 2 - q.x * sc; ty = vh / 2 - q.y * sc; applica(); }
    function limita() {
      sc = Math.max(minSc, Math.min(3, sc));
      var w = campo.w * sc, h = campo.h * sc;
      tx = w <= vw ? (vw - w) / 2 : Math.min(0, Math.max(vw - w, tx));
      ty = h <= vh ? (vh - h) / 2 : Math.min(0, Math.max(vh - h, ty));
    }
    function applica() { limita(); inner.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + sc + ')'; disegna(); }
    function zoomA(f, cx, cy) { var ns = Math.max(minSc, Math.min(3, sc * f)); tx = cx - (cx - tx) * ns / sc; ty = cy - (cy - ty) * ns / sc; sc = ns; applica(); }
    var ptr = {}, mosso = false, start = null;
    // pallini simulati (conflict di prova): si prendono e si trascinano su un'area
    var trascina = null;
    function inMappa(e) { var r = mapBox.getBoundingClientRect(); return { x: (e.clientX - r.left - tx) / sc, y: (e.clientY - r.top - ty) / sc }; }
    function pallinoSotto(e) {
      if (!opts.sim || !opts.sim.attivo) return null;
      var m = inMappa(e), k = Math.max(.72, Math.min(1, sc / .6)) / sc;
      return opts.sim.pallini().filter(function (b) { return b.x != null && Math.hypot(b.x - m.x, b.y - m.y) < 22 * k; }).pop() || null;
    }
    mapBox.addEventListener('pointerdown', function (e) {
      mapBox.setPointerCapture(e.pointerId);
      var b = pallinoSotto(e);
      if (b) { trascina = { id: b.id, team: b.team, nome: b.nome, x: b.x, y: b.y }; disegna(); return; }
      ptr[e.pointerId] = { x: e.clientX, y: e.clientY }; mosso = false; start = { x: e.clientX, y: e.clientY };
    });
    mapBox.addEventListener('pointermove', function (e) {
      if (trascina) { var m = inMappa(e); trascina.x = m.x; trascina.y = m.y; disegna(); return; }
      if (!ptr[e.pointerId]) return;
      var ids = Object.keys(ptr), p = ptr[e.pointerId];
      if (fissa) { if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) mosso = true; return; }
      if (ids.length === 1) { tx += e.clientX - p.x; ty += e.clientY - p.y; applica(); }
      else if (ids.length === 2) {
        var o = ptr[ids[0] === String(e.pointerId) ? ids[1] : ids[0]];
        var d0 = Math.hypot(p.x - o.x, p.y - o.y), d1 = Math.hypot(e.clientX - o.x, e.clientY - o.y), r = mapBox.getBoundingClientRect();
        if (d0 > 0) zoomA(d1 / d0, (e.clientX + o.x) / 2 - r.left, (e.clientY + o.y) / 2 - r.top);
      }
      p.x = e.clientX; p.y = e.clientY;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) mosso = true;
    });
    function su(e) {
      if (trascina) {
        var d = trascina; trascina = null;
        // l'area in cui è stato lasciato (la più vicina, se dentro il suo raggio)
        var best = null, bd = 1e9;
        campo.punti.forEach(function (p) { var q = pxP(campo, p), dd = Math.hypot(q.x - d.x, q.y - d.y), rr = Math.max((p.raggio || regole(g).raggio) / mpp(campo), 30 / sc); if (dd < rr && dd < bd) { bd = dd; best = p; } });
        opts.sim.muovi(d.id, d.x, d.y, best ? best.id : null);
        return;
      }
      var era = ptr[e.pointerId]; delete ptr[e.pointerId];
      if (era && !mosso && !Object.keys(ptr).length) tocco(e);
    }
    mapBox.addEventListener('pointerup', su); mapBox.addEventListener('pointercancel', function (e) { delete ptr[e.pointerId]; });
    mapBox.addEventListener('wheel', function (e) { if (fissa) return; e.preventDefault(); var r = mapBox.getBoundingClientRect(); zoomA(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
    function tocco(e) {
      var r = mapBox.getBoundingClientRect(), x = (e.clientX - r.left - tx) / sc, y = (e.clientY - r.top - ty) / sc;
      if (opts.onTocco && campo.geo) { var ll = latlon(campo, x, y); opts.onTocco(ll.lat, ll.lon); return; }
      var hit = campo.punti.filter(function (p) { var q = pxP(campo, p); return Math.hypot(q.x - x, q.y - y) < Math.max(50, 30 / sc); })[0];
      if (hit) schedaPunto(hit);
    }

    // --- GPS reale
    var mia = null, zonaMia = null, battito = null, watch = null, lock = null, qrFino = 0;
    function impostaPos(lat, lon, acc) {
      mia = { lat: lat, lon: lon, acc: acc || 0 };
      var z = acc > 35 || opts.ora() < qrFino ? zonaMia : zonaDi(g, campo, mia);   // GPS impreciso o QR appena scansionato: la zona non cambia
      if (z !== zonaMia) { zonaMia = z; if (opts.onZona) opts.onZona(z); }
      disegna();
    }
    // QR scansionato nell'area: si conta lì per 6 minuti, qualunque cosa dica il GPS
    function zonaQr(pt, durata) {
      zonaMia = pt; qrFino = opts.ora() + (durata || 360000);
      if (opts.onZona) opts.onZona(pt);
      mostraPop('Registrato con il QR: ' + punto(campo, pt).nome, 'ok', opts.team); vibra(120);
      aggiorna();
    }
    if (opts.gps && navigator.geolocation) {
      watch = navigator.geolocation.watchPosition(function (p) { impostaPos(p.coords.latitude, p.coords.longitude, p.coords.accuracy); },
        function () { mostraPop('GPS non disponibile: controlla i permessi di posizione', 'ko'); }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
    }
    if (opts.gps || opts.qr) battito = setInterval(function () {
      if (qrFino && opts.ora() > qrFino) {
        // finito il tempo del QR: torna a valere il GPS (o niente, se il GPS non c'è)
        qrFino = 0;
        var z = mia && mia.acc <= 35 ? zonaDi(g, campo, mia) : null;
        if (z !== zonaMia) { zonaMia = z; if (opts.onZona) opts.onZona(z); return; }
      }
      if (zonaMia && opts.onZona) opts.onZona(zonaMia);
    }, 45000);
    function tieniAcceso() {
      if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      navigator.wakeLock.request('screen').then(function (l) { lock = l; }, function () {});
    }
    if (opts.gps) { tieniAcceso(); document.addEventListener('visibilitychange', tieniAcceso); }

    // --- disegno
    var st = null, eventi = [], visti = 0, ultimoOrdine = '', primo = true, posto = null;
    var NEUTRO = '#9a9a8c';
    function col(team) { return team ? (opts.colori[team] || '#888') : opts.allenamento ? '#3fae5a' : NEUTRO; }
    var evid = null;   // area evidenziata (allenamento: argomento scelto)
    function evidenzia(id) {
      evid = id || null;
      var p = id && punto(campo, id);
      if (p && !fissa) { var q = pxP(campo, p); tx = vw / 2 - q.x * sc; ty = vh / 2 - q.y * sc; applica(); } else disegna();
    }
    function nomeF(team) { return team ? (opts.nomi[team] || 'Fazione') : 'Neutrale'; }
    function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    function testo(s, x, y, size, cls, fill) {
      return '<text x="' + x + '" y="' + y + '" font-size="' + size + '" text-anchor="middle" dominant-baseline="central" class="' + cls + '"' + (fill ? ' fill="' + fill + '"' : '') + '>' + esc(s) + '</text>';
    }
    function disegna() {
      if (!st) return;
      var R = st.regole, k = Math.max(.72, Math.min(1, sc / .6)) / sc, s = '';
      var rMin = 24 * k;
      // sentieri importati dalle tracce GPS
      tracceD().forEach(function (d) {
        s += '<path d="' + d + '" fill="none" stroke="#000" stroke-opacity=".4" stroke-width="' + (5 * k) + '" stroke-linejoin="round" stroke-linecap="round"/>';
        s += '<path d="' + d + '" fill="none" stroke="#e9dcb8" stroke-opacity=".9" stroke-width="' + (2.2 * k) + '" stroke-dasharray="' + (7 * k) + ' ' + (4 * k) + '" stroke-linejoin="round" stroke-linecap="round"/>';
      });
      // simboli messi sulla cartina dall'editor
      if (window.AC_SIMB) (campo.segni || []).forEach(function (g) {
        var q = g.lat != null && campo.geo ? px(campo, g.lat, g.lon) : { x: g.x, y: g.y };
        s += window.AC_SIMB.svg(g.sym, q.x, q.y, 12 * (g.dim || 1) * k, { k: k, nome: g.nome });
      });
      // collegamenti: grigi tratteggiati; pieni se entrambi i capi sono della stessa fazione; tratteggio colorato in movimento se ne tiene uno solo
      (opts.allenamento ? [] : campo.link).forEach(function (l) {
        var a = punto(campo, l[0]), b = punto(campo, l[1]); if (!a || !b) return;
        var pa = pxP(campo, a), pb = pxP(campo, b);
        var oa = st.owner[a.id], ob = st.owner[b.id], c2 = 'rgba(230,226,210,.5)', dash = (9 * k) + ' ' + (8 * k), w = 2.6 * k, cls = '';
        if (oa && oa === ob) { c2 = col(oa); dash = ''; w = 3.6 * k; }
        else if (oa || ob) { c2 = col(oa || ob); dash = (11 * k) + ' ' + (7 * k); w = 3.6 * k; cls = ' class="lk-run" style="--d:' + (18 * k) + 'px"'; }
        var xy = 'x1="' + pa.x + '" y1="' + pa.y + '" x2="' + pb.x + '" y2="' + pb.y + '"';
        s += '<line ' + xy + ' stroke="#000" stroke-opacity=".45" stroke-linecap="round" stroke-width="' + (6 * k) + '"/>';
        s += '<line ' + xy + cls + ' stroke="' + c2 + '" stroke-linecap="round" stroke-width="' + w + '"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + '/>';
      });
      campo.punti.forEach(function (p) {
        var q = pxP(campo, p), o = st.owner[p.id], c = col(o), pr = st.prog[p.id], cont = st.conteso[p.id];
        var rBase = Math.max((p.raggio || R.raggio) / mpp(campo), rMin), mob = p.tipo === 'mob', r = mob ? rBase * 1.25 : rBase;
        s += '<circle cx="' + q.x + '" cy="' + q.y + '" r="' + r + '" fill="' + c + '" fill-opacity="' + (mob ? .75 : .55) + '" stroke="' + c + '" stroke-width="' + ((mob ? 4 : 2.6) * k) + '"/>';
        if (pr) {
          var rr = r + 6 * k, giro = 2 * Math.PI * rr, frac = Math.min(1, pr.v / st.serveDi(p.id));
          s += '<circle cx="' + q.x + '" cy="' + q.y + '" r="' + rr + '" fill="none" stroke="#000" stroke-opacity=".5" stroke-width="' + (6 * k) + '"/>';
          s += '<circle cx="' + q.x + '" cy="' + q.y + '" r="' + rr + '" fill="none" stroke="' + col(pr.team) + '" stroke-width="' + (5 * k) + '" stroke-dasharray="' + (giro * frac) + ' ' + giro + '" transform="rotate(-90 ' + q.x + ' ' + q.y + ')"/>';
        }
        if (evid === p.id) s += '<circle class="fz-evid" cx="' + q.x + '" cy="' + q.y + '" r="' + (r + 16 * k) + '" fill="#3fae5a" fill-opacity=".18" stroke="#5fe07a" stroke-width="' + (4 * k) + '" stroke-dasharray="' + (10 * k) + ' ' + (7 * k) + '"/>';
        if (posto === p.id) s += '<circle class="fz-posto" cx="' + q.x + '" cy="' + q.y + '" r="' + (r + 20 * k) + '" fill="none" stroke="#e8c96a" stroke-width="' + (3 * k) + '" stroke-dasharray="' + (4 * k) + ' ' + (6 * k) + '"/>';
        if (cont) s += '<circle class="fz-cont" cx="' + q.x + '" cy="' + q.y + '" r="' + (r + 13 * k) + '" fill="none" stroke="#ffd23f" stroke-width="' + (4 * k) + '" stroke-dasharray="' + (10 * k) + ' ' + (7 * k) + '"/>';
        // simbolo al centro
        if (mob) s += testo('⚑', q.x, q.y, 30 * k, 'fz-sim', '#fff');
        else if (p.tipo === 'chiave') s += testo('★', q.x, q.y, 28 * k, 'fz-sim', '#ffe08a');
        else if (p.tipo === 'torre') s += torre(q.x, q.y, k);
        s += testo(p.nome.toUpperCase(), q.x, q.y + r + 13 * k, 15 * k, 'fz-lab');
        // fuori rete: sono in un punto che la mia fazione non può conquistare
        if (!ante && zonaMia === p.id && opts.team && o !== opts.team && !st.attaccabile(opts.team, p.id)) {
          var d = r * .6;
          s += '<path class="fz-x" d="M' + (q.x - d) + ' ' + (q.y - d) + 'L' + (q.x + d) + ' ' + (q.y + d) + 'M' + (q.x + d) + ' ' + (q.y - d) + 'L' + (q.x - d) + ' ' + (q.y + d) + '" stroke="#ff5a4a" stroke-width="' + (5 * k) + '" stroke-linecap="round"/>';
          s += testo('FUORI RETE', q.x, q.y - r - 30 * k, 19 * k, 'fz-fuori');
          s += testo('conquista bloccata', q.x, q.y - r - 13 * k, 13 * k, 'fz-lab');
        }
        // compagni presenti negli altri punti (se il ruolo lo permette)
        if (!ante && opts.presenze && opts.team && zonaMia !== p.id) {
          var noiQui = (st.presenti[p.id] || {})[opts.team] || 0;
          if (noiQui) {
            var cx2 = q.x + r * .75, cy2 = q.y - r * .75;
            s += '<circle cx="' + cx2 + '" cy="' + cy2 + '" r="' + (11 * k) + '" fill="' + col(opts.team) + '" stroke="#fff" stroke-width="' + (2 * k) + '"/>';
            s += testo(String(noiQui), cx2, cy2, 13 * k, 'fz-vs', '#fff');
          }
        }
        // conteggio giocatori nel punto dove sono io
        if (!ante && zonaMia === p.id && opts.team) {
          var n = st.presenti[p.id] || {}, noi = n[opts.team] || 0, loro = 0;
          Object.keys(n).forEach(function (t) { if (t !== opts.team) loro += n[t]; });
          var nem = g.fazioni.filter(function (f) { return f.team !== opts.team; })[0];
          var bx = q.x + r + 46 * k, by = q.y;
          s += '<rect x="' + (bx - 40 * k) + '" y="' + (by - 15 * k) + '" width="' + (80 * k) + '" height="' + (30 * k) + '" rx="' + (7 * k) + '" fill="rgba(10,12,8,.88)"/>';
          s += '<text x="' + bx + '" y="' + by + '" font-size="' + (19 * k) + '" text-anchor="middle" dominant-baseline="central" class="fz-vs"><tspan fill="' + col(opts.team) + '">' + noi + '</tspan><tspan font-size="' + (13 * k) + '" fill="#f1ece0"> vs </tspan><tspan fill="' + col(nem && nem.team) + '">' + loro + '</tspan></text>';
        }
      });
      if (mia && campo.geo) {
        var m = px(campo, mia.lat, mia.lon);
        if (mia.acc) s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (mia.acc / mpp(campo)) + '" fill="#4ea4ff" fill-opacity=".15" stroke="none"/>';
        s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (8 * k) + '" fill="' + (opts.team ? col(opts.team) : '#2f8cff') + '" stroke="#fff" stroke-width="' + (3 * k) + '"/>';
      }
      // segni aggiuntivi (mortaio, bersagli, impatti) in coordinate geografiche
      if (campo.geo && opts.segni) opts.segni().forEach(function (q) {
        var m = px(campo, q.lat, q.lon), c = q.colore || '#fff';
        if (q.raggio) s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (q.raggio / mpp(campo)) + '" fill="' + c + '" fill-opacity="' + (q.opacita || .18) + '" stroke="' + c + '" stroke-width="' + (1.5 * k) + '" stroke-dasharray="' + (q.tratteggio ? 5 * k + ' ' + 4 * k : 'none') + '"/>';
        if (q.tipo === 'mortaio') s += '<rect x="' + (m.x - 11 * k) + '" y="' + (m.y - 11 * k) + '" width="' + (22 * k) + '" height="' + (22 * k) + '" rx="' + (4 * k) + '" fill="' + c + '" stroke="#fff" stroke-width="' + (2 * k) + '"/><path d="M' + (m.x - 5 * k) + ' ' + (m.y + 6 * k) + 'L' + (m.x + 5 * k) + ' ' + (m.y - 7 * k) + '" stroke="#fff" stroke-width="' + (3.4 * k) + '" stroke-linecap="round"/>';
        else if (q.tipo === 'bersaglio') s += '<g stroke="' + c + '" stroke-width="' + (2.6 * k) + '" fill="none"><circle cx="' + m.x + '" cy="' + m.y + '" r="' + (11 * k) + '"/><path d="M' + (m.x - 17 * k) + ' ' + m.y + 'h' + (34 * k) + 'M' + m.x + ' ' + (m.y - 17 * k) + 'v' + (34 * k) + '"/></g>';
        else if (q.tipo === 'impatto') s += '<path d="M' + m.x + ' ' + (m.y - 13 * k) + 'L' + (m.x + 4 * k) + ' ' + (m.y - 4 * k) + 'L' + (m.x + 13 * k) + ' ' + m.y + 'L' + (m.x + 4 * k) + ' ' + (m.y + 4 * k) + 'L' + m.x + ' ' + (m.y + 13 * k) + 'L' + (m.x - 4 * k) + ' ' + (m.y + 4 * k) + 'L' + (m.x - 13 * k) + ' ' + m.y + 'L' + (m.x - 4 * k) + ' ' + (m.y - 4 * k) + 'Z" fill="' + c + '" stroke="#fff" stroke-width="' + (1.4 * k) + '"/>';
        else if (q.tipo === 'area') {
          // area disegnata da fuori (es. bandiera col suo GPS): colore di chi la tiene, anello della conquista, contesa
          var ra = Math.max((q.r || 15) / mpp(campo), 22 * k);
          s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + ra + '" fill="' + c + '" fill-opacity=".55" stroke="' + c + '" stroke-width="' + (3 * k) + '"/>';
          if (q.pct) { var rr2 = ra + 6 * k, gi = 2 * Math.PI * rr2; s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + rr2 + '" fill="none" stroke="#000" stroke-opacity=".5" stroke-width="' + (6 * k) + '"/><circle cx="' + m.x + '" cy="' + m.y + '" r="' + rr2 + '" fill="none" stroke="' + (q.colConq || '#fff') + '" stroke-width="' + (5 * k) + '" stroke-dasharray="' + (gi * Math.min(1, q.pct / 100)) + ' ' + gi + '" transform="rotate(-90 ' + m.x + ' ' + m.y + ')"/>'; }
          if (q.contesa) s += '<circle class="fz-cont" cx="' + m.x + '" cy="' + m.y + '" r="' + (ra + 13 * k) + '" fill="none" stroke="#ffd23f" stroke-width="' + (4 * k) + '" stroke-dasharray="' + (10 * k) + ' ' + (7 * k) + '"/>';
          s += testo(q.sim || '⚑', m.x, m.y, (q.sim && q.sim.length > 1 ? 16 : 28) * k, 'fz-sim', '#fff');
          if (q.nome) s += testo(String(q.nome).toUpperCase(), m.x, m.y + ra + 13 * k, 15 * k, 'fz-lab');
          if (q.sotto) s += testo(q.sotto, m.x, m.y + ra + 30 * k, 12 * k, 'fz-lab');
        }
        else if (q.tipo === 'unita') {
          // unità (pattuglia): triangolo col nome e l'età del dato; sbiadita se il dato è vecchio
          var kk = 13 * k, op = q.vecchio ? ' opacity=".5"' : '';
          if (q.scelto) s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (kk * 1.9) + '" fill="none" stroke="#f2a71b" stroke-width="' + (2.5 * k) + '"/>';
          s += '<path' + op + ' d="M' + m.x + ' ' + (m.y - kk) + 'L' + (m.x + kk * .95) + ' ' + (m.y + kk * .75) + 'L' + (m.x - kk * .95) + ' ' + (m.y + kk * .75) + 'Z" fill="' + c + '" stroke="#fff" stroke-width="' + (2.2 * k) + '" stroke-linejoin="round"/>';
          if (q.nome) s += '<g' + op + '>' + testo(String(q.nome).toUpperCase(), m.x, m.y + kk + 11 * k, 13 * k, 'fz-lab') + (q.sotto ? testo(q.sotto, m.x, m.y + kk + 25 * k, 11 * k, 'fz-lab') : '') + '</g>';
        }
        else if (q.tipo === 'pallino') s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (12 * k) + '" fill="' + c + '" stroke="#fff" stroke-width="' + (2.4 * k) + '"/><text x="' + m.x + '" y="' + m.y + '" font-size="' + (10 * k) + '" text-anchor="middle" dominant-baseline="central" style="fill:#fff;font-weight:700;font-family:sans-serif">' + esc(q.nome || '') + '</text>';
        else if (q.tipo === 'linea' && q.a) { var a2 = px(campo, q.a.lat, q.a.lon); s += '<path d="M' + a2.x + ' ' + a2.y + 'L' + m.x + ' ' + m.y + '" stroke="' + c + '" stroke-width="' + (2 * k) + '" stroke-dasharray="' + (6 * k) + ' ' + (5 * k) + '"/>'; }
        if (q.testo) s += '<text x="' + m.x + '" y="' + (m.y + 26 * k) + '" font-size="' + (13 * k) + '" text-anchor="middle" class="fz-lab" style="fill:' + c + '">' + esc(q.testo) + '</text>';
      });
      if (opts.sim) opts.sim.pallini().forEach(function (b0) {
        var b = trascina && trascina.id === b0.id ? trascina : b0; if (b.x == null) return;
        s += '<circle cx="' + b.x + '" cy="' + b.y + '" r="' + (12 * k) + '" fill="' + col(b.team) + '" stroke="#fff" stroke-width="' + (2.4 * k) + '"' + (trascina && trascina.id === b0.id ? ' opacity=".75"' : '') + '/>';
        s += '<text x="' + b.x + '" y="' + b.y + '" font-size="' + (10 * k) + '" text-anchor="middle" dominant-baseline="central" style="fill:#fff;font-weight:700;font-family:sans-serif">' + esc(b.nome || '') + '</text>';
      });
      if (campo.geo) (opts.extra ? opts.extra() : []).forEach(function (b) {
        var m = px(campo, b.lat, b.lon);
        s += '<circle cx="' + m.x + '" cy="' + m.y + '" r="' + (5.5 * k) + '" fill="' + col(b.team) + '" stroke="#fff" stroke-width="' + (1.6 * k) + '"/>';
      });
      svg.innerHTML = s;
    }
    var _tracce = null;
    function tracceD() {
      if (_tracce) return _tracce;
      _tracce = !campo.geo ? [] : (campo.tracce || []).filter(function (tr) { return !tr.nascosta; }).map(function (tr) {
        return tr.pts.map(function (p, i) { var q = px(campo, p[0], p[1]); return (i ? 'L' : 'M') + q.x.toFixed(1) + ' ' + q.y.toFixed(1); }).join('');
      });
      return _tracce;
    }
    function torre(x, y, k) {
      var h = 16 * k;
      return '<path d="M' + x + ' ' + (y - h) + 'L' + (x - h * .55) + ' ' + (y + h) + 'M' + x + ' ' + (y - h) + 'L' + (x + h * .55) + ' ' + (y + h) +
        'M' + (x - h * .3) + ' ' + (y + h * .2) + 'L' + (x + h * .3) + ' ' + (y + h * .2) + '" stroke="#fff" stroke-width="' + (2.6 * k) + '" fill="none" stroke-linecap="round"/>' +
        '<circle cx="' + x + '" cy="' + (y - h) + '" r="' + (3 * k) + '" fill="#fff"/>' +
        '<path d="M' + (x - 8 * k) + ' ' + (y - h - 7 * k) + 'a' + (10 * k) + ' ' + (10 * k) + ' 0 0 1 ' + (16 * k) + ' 0" stroke="#fff" stroke-width="' + (2 * k) + '" fill="none"/>';
    }

    // --- barre, stato, ordini, avvisi
    var fineDetta = false;
    function aggiorna(evs) {
      if (evs) eventi = evs;
      var now = opts.ora();
      st = stato(g, campo, ante ? [] : eventi, ante ? g.inizio : now);
      if (ante) { disegna(); return; }
      if (st.finita && opts.onFine && !fineDetta) { fineDetta = true; opts.onFine(st.vincitore || null); }
      var fine = g.inizio + g.durata * 60000;
      var fz = g.fazioni, A = fz[0], B = fz[1];
      // in alto: tempo trascorso e rimanente
      top.innerHTML = '';
      var menu = el('button', 'fz-menu', '☰'); menu.type = 'button'; menu.setAttribute('aria-label', 'Menu');
      menu.onclick = function () { if (opts.onMenu) opts.onMenu(); };
      var t1 = el('div', 'fz-t'), t2 = el('div', 'fz-t dx');
      t1.appendChild(el('small', null, now < g.inizio ? 'INIZIO TRA' : 'TRASCORSO'));
      t1.appendChild(el('b', null, now < g.inizio ? hms(g.inizio - now) : hms(Math.min(now, fine) - g.inizio)));
      t2.appendChild(el('small', null, 'RIMANENTE'));
      t2.appendChild(el('b', null, hms(fine - Math.max(now, g.inizio))));
      top.appendChild(menu); top.appendChild(t1);
      if (opts.team) { var ch = el('span', 'fz-chip', nomeF(opts.team)); ch.style.background = col(opts.team); top.appendChild(ch); }
      else top.appendChild(el('span', 'fz-sp'));
      top.appendChild(t2);
      // in basso: punti chiave
      score.innerHTML = '';
      score.appendChild(el('small', null, 'PUNTI CHIAVE'));
      var riga = el('div', 'fz-sc-riga');
      var nA = el('span', 'fz-sc-nome', nomeF(A.team)); nA.style.color = col(A.team);
      var nB = el('span', 'fz-sc-nome', nomeF(B.team)); nB.style.color = col(B.team);
      [nA, nB].forEach(function (n) { var L = n.textContent.length; n.style.fontSize = L > 11 ? '15px' : L > 7 ? '18px' : ''; });
      riga.appendChild(nA); riga.appendChild(el('b', 'fz-sc-n', String(st.chiaviDi(A.team))));
      riga.appendChild(el('span', 'fz-sc-tr', '–'));
      riga.appendChild(el('b', 'fz-sc-n', String(st.chiaviDi(B.team)))); riga.appendChild(nB);
      score.appendChild(riga);
      var vA = st.vittoriaTra(A.team), vB = st.vittoriaTra(B.team);
      if (vA != null || vB != null) {
        var vt = el('div', 'fz-sc-vit', (vA != null ? nomeF(A.team) : nomeF(B.team)) + ' vince tra ' + mmss(vA != null ? vA : vB));
        score.appendChild(vt);
      }
      // la mia posizione
      var testoS = '', cls = '';
      if (now < g.inizio) testoS = 'In attesa dell\'inizio';
      else if (st.finita) { testoS = st.vincitore ? (st.vincitore === opts.team ? 'VITTORIA!' : 'Vince ' + nomeF(st.vincitore)) : 'Pareggio'; cls = st.vincitore === opts.team ? ' ok' : ''; }
      else if (!opts.team) testoS = 'Modalità spettatore';
      else if (!mia && !zonaMia) testoS = opts.gps ? 'In attesa del GPS…' : 'Tocca la mappa per spostarti';
      else if (!zonaMia) testoS = 'Fuori dai punti' + (mia.acc ? ' · GPS ±' + Math.round(mia.acc) + ' m' : '');
      else {
        var p = punto(campo, zonaMia), pr = st.prog[zonaMia], o = st.owner[zonaMia];
        if (st.conteso[zonaMia]) { testoS = p.nome + ' CONTESO: conquista ferma'; cls = ' warn'; }
        else if (pr && pr.team === opts.team) { testoS = 'Conquista di ' + p.nome + ': ' + mmss(st.serveDi(zonaMia) - pr.v); cls = ' ok'; }
        else if (o === opts.team) testoS = 'Sei a ' + p.nome + ' (nostro)';
        else if (!st.attaccabile(opts.team, zonaMia)) { testoS = p.nome + ' fuori rete: prima un punto collegato'; cls = ' ko'; }
        else testoS = p.nome;
        if (now < qrFino) testoS += ' · QR ' + mmss(qrFino - now);
      }
      stato_.textContent = testoS; stato_.className = 'fz-stato' + cls;
      // ordine attuale
      var f = g.fazioni.filter(function (x) { return x.team === opts.team; })[0];
      // ordini di una persona (comandante scelto o chi ha il permesso) negli ultimi 15 minuti; altrimenti il comandante automatico
      var designato = f && f.comandante && f.comandante !== 'ia';
      var umani = ordiniUmani(eventi, opts.team).filter(function (o) { return now - o.t < 900000; });
      var umano = umani.length > 0;
      var ord = !opts.team || st.finita || now < g.inizio ? [] : opts.ordiniPersonali ? opts.ordiniPersonali(st, now, campo) : umano ? umani : designato ? [] : ordiniIA(g, campo, st, opts.team);
      posto = opts.ordiniPersonali && ord[0] ? ord[0].pt : null;
      ordine.innerHTML = '';
      ordine.hidden = !ord.length;
      if (ord.length) {
        ordine.style.borderLeftColor = col(opts.team);
        ordine.appendChild(el('small', null, opts.ordiniPersonali ? 'IL TUO POSTO · COMANDANTE AUTOMATICO' : umano ? 'ORDINE DEL COMANDANTE' : 'COMANDANTE AUTOMATICO'));
        ordine.appendChild(el('b', null, ord[0].testo || (ord[0].azione + ' ' + ord[0].pt)));
      }
      var firmaO = ord.length ? ord[0].testo : '';
      if (primo) { primo = false; visti = st.transizioni.length; ultimoOrdine = firmaO; disegna(); return; }
      if (firmaO && firmaO !== ultimoOrdine) vibra([60, 40, 60]);
      ultimoOrdine = firmaO;
      st.transizioni.slice(visti).forEach(function (tr) {
        var nm = tr.pt ? punto(campo, tr.pt).nome : '';
        if (tr.tipo === 'attacco' && tr.contro === opts.team) { mostraPop('Ci stanno attaccando ' + nm + '!', 'ko', tr.team); vibra([300, 100, 300]); }
        else if (tr.tipo === 'conquista' && tr.team === opts.team) { mostraPop(nm + ' conquistato!', 'ok', tr.team); vibra(120); }
        else if (tr.tipo === 'conquista' && tr.contro === opts.team) { mostraPop('Abbiamo perso ' + nm, 'ko', tr.team); vibra([300, 100, 300]); }
        else if (tr.tipo === 'conquista') mostraPop(nomeF(tr.team) + ' ha preso ' + nm, '', tr.team);
        else if (tr.tipo === 'contovittoria') mostraPop(tr.team === opts.team ? 'Teniamo ' + st.regole.chiavi + ' punti chiave: vittoria tra ' + mmss(st.regole.tVittoria * 1000) : 'Il nemico tiene ' + st.regole.chiavi + ' punti chiave: contrattaccate!', tr.team === opts.team ? 'ok' : 'ko', tr.team);
        else if (tr.tipo === 'vittoria') mostraPop(tr.team === opts.team ? 'Vittoria!' : 'Partita persa', tr.team === opts.team ? 'ok' : 'ko', tr.team);
      });
      visti = st.transizioni.length;
      disegna();
    }
    function mostraPop(t, cls, team) {
      var p = el('div', 'fz-msg ' + (cls || ''), t); if (team) p.style.borderLeftColor = col(team);
      pop.appendChild(p);
      while (pop.children.length > 3) pop.removeChild(pop.firstChild);
      setTimeout(function () { p.classList.add('via'); setTimeout(function () { p.remove(); }, 400); }, 6000);
    }
    function vibra(v) { try { if (navigator.vibrate) navigator.vibrate(v); } catch (e) {} }
    function schedaPunto(p) {
      var o = st && st.owner[p.id], fp = el('div', 'fz-scheda');
      var tipo = { mob: 'Base principale', chiave: 'Punto chiave ★', torre: 'Torre radio', deposito: 'Deposito', base: 'Punto base' }[p.tipo];
      var tt = el('b', null, p.nome.toUpperCase()); fp.appendChild(tt);
      var sub = el('small', null, tipo + ' · ' + nomeF(o)); fp.appendChild(sub);
      if (!ante && p.tipo !== 'mob' && st && opts.team) fp.appendChild(el('span', null, o === opts.team ? 'Nostro' : st.attaccabile(opts.team, p.id) ? 'Nella nostra rete: conquistabile' : 'Fuori dalla nostra rete'));
      if (!ante && opts.comandante && opts.onOrdine && p.tipo !== 'mob') {
        var r = el('div', 'fz-az');
        [['attacca', 'Attaccate'], ['difendi', 'Difendete'], ['raggruppa', 'Raggruppatevi']].forEach(function (a) {
          var b = el('button', 'btn', a[1]); b.type = 'button';
          b.onclick = function () { opts.onOrdine(p.id, a[0], a[1] + ' ' + p.nome); fp.remove(); mostraPop('Ordine inviato: ' + a[1] + ' ' + p.nome, 'ok', opts.team); };
          r.appendChild(b);
        });
        fp.appendChild(r);
      }
      var x = el('button', 'btn', 'Chiudi'); x.type = 'button'; x.onclick = function () { fp.remove(); }; fp.appendChild(x);
      var vecchia = box.querySelector('.fz-scheda'); if (vecchia) vecchia.remove();
      box.appendChild(fp);
    }
    function el(tag, cls, testo) { var e = document.createElement(tag); if (cls) e.className = cls; if (testo != null) e.textContent = testo; return e; }

    img.onload = adatta;
    window.addEventListener('resize', adatta);
    var tic = setInterval(function () { aggiorna(); }, 1000);
    aggiorna();
    return {
      aggiorna: aggiorna, posizione: impostaPos, centra: adatta, zonaQr: zonaQr, evidenzia: evidenzia,
      centraSu: function (pos) { if (campo.geo) centraSu(pos); }, mpp: function () { return mpp(campo) / sc; },
      ridisegna: function () { disegna(); }, miaPos: function () { return mia; }, zona: function () { return zonaMia; },
      chiudi: function () {
        clearInterval(tic); clearInterval(battito); window.removeEventListener('resize', adatta);
        if (watch != null) navigator.geolocation.clearWatch(watch);
        document.removeEventListener('visibilitychange', tieniAcceso);
        if (lock) lock.release().catch(function () {});
        box.innerHTML = ''; box.classList.remove('fz');
      }
    };
  }

  // ---------- modalità prova: partita simulata con giocatori finti, tempo accelerato
  function prova(box, onMenu, extraOpts, campo) {
    var addestra = !!(extraOpts && extraOpts.addestramento);
    var vel = 10, t0 = Date.now(), base = Date.now();
    var ora = function () { return base + (Date.now() - t0) * vel; };
    var mobs = campo.punti.filter(function (p) { return p.tipo === 'mob'; }).sort(function (a, b) { return (a.fazione === 'rossa') - (b.fazione === 'rossa'); });
    var g = { id: 'prova', titolo: 'Prova fazioni', inizio: base + 5000, durata: 90, campo: campo.id,
      fazioni: [{ team: 'blu', mob: mobs[0].id, partenza: [], comandante: 'ia' }, { team: 'rossa', mob: mobs[1].id, partenza: [], comandante: 'ia' }] };
    if (addestra) {
      // la difesa parte con tutte le aree tranne quelle dell'attacco
      g.fazioni[1].partenza = campo.punti.filter(function (p) { return p.tipo !== 'mob'; }).map(function (p) { return p.id; });
      g.regole = { attacco: 'blu' };
    }
    var eventi = [], bots = [];
    ['blu', 'rossa'].forEach(function (team) {
      var mob = team === 'blu' ? mobs[0] : mobs[1];
      for (var i = 0; i < 4; i++) bots.push({ uid: team + i, team: team, lat: mob.lat + (Math.random() - .5) * 2e-4, lon: mob.lon + (Math.random() - .5) * 2e-4, meta: null, sosta: 0, zona: null, ultimo: 0 });
    });
    var mioLato = addestra && extraOpts.lato === 'difesa' ? 'rossa' : 'blu';
    var io = { uid: 'io', team: mioLato, zona: null };
    // in addestramento i difensori (io compreso, se sono in difesa) prendono il posto dal comandante automatico
    var difensori = bots.filter(function (b) { return b.team === 'rossa'; }).map(function (b) { return b.uid; });
    if (mioLato === 'rossa') { difensori.push('io'); bots = bots.filter(function (b) { return b.uid !== 'rossa3'; }); difensori = difensori.filter(function (u) { return u !== 'rossa3'; }); }
    difensori.sort();
    var v = vista(box, {
      g: g, campo: campo, team: mioLato, uid: 'io', colori: { blu: '#2f7fd6', rossa: '#d23a2c' }, nomi: addestra ? { blu: 'Attacco', rossa: 'Difesa' } : { blu: 'Blu', rossa: 'Rossa' }, ora: ora,
      ordiniPersonali: mioLato === 'rossa' ? function (st, now, cl) { var p = postiDifesa(g, cl, st, 'rossa', difensori, now)['io']; return p ? [p] : []; } : null,
      onTocco: function (lat, lon) { v.posizione(lat, lon, 6); },
      onZona: function (pt) { eventi.push({ tipo: 'zona', uid: 'io', team: mioLato, pt: pt, t: ora() }); io.zona = pt; },
      extra: function () { return bots; }, onMenu: onMenu, presenze: !!(extraOpts && extraOpts.presenze), comandante: !!(extraOpts && extraOpts.comandante),
      onOrdine: function (pt, azione, testo) { eventi.push({ tipo: 'ordine', uid: 'io', team: mioLato, pt: pt, azione: azione, testo: testo, t: ora() }); }
    });
    var partenzaIo = mioLato === 'blu' ? mobs[0] : mobs[1];
    v.posizione(partenzaIo.lat - 1e-4, partenzaIo.lon - 1e-4, 6);
    // difensori finti piazzati subito ai loro posti
    if (addestra) {
      var st0 = stato(g, campo, [], g.inizio), p0 = postiDifesa(g, campo, st0, 'rossa', difensori, g.inizio);
      bots.forEach(function (b) { if (b.team !== 'rossa' || !p0[b.uid]) return; var q = punto(campo, p0[b.uid].pt); b.lat = q.lat + (Math.random() - .5) * 2e-4; b.lon = q.lon + (Math.random() - .5) * 2e-4; b.posto = q.id; b.meta = { lat: b.lat, lon: b.lon }; b.sosta = 1e9; });
    }
    // i giocatori finti seguono gli ordini del comandante automatico della loro fazione
    var ultimoPasso = ora();
    var sim = setInterval(function () {
      var now = ora(), dt = (now - ultimoPasso) / 1000; ultimoPasso = now;
      if (now < g.inizio) { v.aggiorna(eventi); return; }
      var st = stato(g, campo, eventi, now);
      if (st.finita) { v.aggiorna(eventi); return; }
      var posti = addestra ? postiDifesa(g, campo, st, 'rossa', difensori, now) : null;
      bots.forEach(function (b, i) {
        if (posti && b.team === 'rossa' && posti[b.uid]) {
          if (b.posto !== posti[b.uid].pt) { var pp = punto(campo, posti[b.uid].pt); b.posto = pp.id; b.meta = { lat: pp.lat + (Math.random() - .5) * 2e-4, lon: pp.lon + (Math.random() - .5) * 2e-4 }; b.sosta = 1e9; }
        } else if (!b.meta || (b.sosta <= 0 && arrivato(b))) {
          var ord = ordiniIA(g, campo, st, b.team), scelta;
          var conPt = ord.filter(function (o) { return o.pt; });
          scelta = conPt.length ? conPt[(i % 2 && conPt[1]) ? 1 : 0].pt : null;
          if (!scelta || Math.random() < .25) {
            var cand = campo.punti.filter(function (p) { return p.tipo !== 'mob' && (st.attaccabile(b.team, p.id) || st.owner[p.id] === b.team); });
            scelta = cand.length ? cand[Math.floor(Math.random() * cand.length)].id : null;
          }
          if (scelta) { var p = punto(campo, scelta); b.meta = { lat: p.lat + (Math.random() - .5) * 2e-4, lon: p.lon + (Math.random() - .5) * 2e-4 }; b.sosta = 120 + Math.random() * 200; }
        }
        if (b.meta) {
          var d = metri(b, b.meta), passo = 1.4 * dt;
          if (d > passo) { b.lat += (b.meta.lat - b.lat) * passo / d; b.lon += (b.meta.lon - b.lon) * passo / d; }
          else { b.lat = b.meta.lat; b.lon = b.meta.lon; b.sosta -= dt; }
        }
        var z = zonaDi(g, campo, b);
        if (z !== b.zona || (z && now - b.ultimo > 45000)) { eventi.push({ tipo: 'zona', uid: b.uid, team: b.team, pt: z, t: now }); b.zona = z; b.ultimo = now; }
      });
      if (io.zona && now - (io.ultimo || 0) > 45000) { eventi.push({ tipo: 'zona', uid: 'io', team: mioLato, pt: io.zona, t: now }); io.ultimo = now; }
      v.aggiorna(eventi);
    }, 250);
    function arrivato(b) { return b.meta && metri(b, b.meta) < 3; }
    return {
      velocita: function (x) { base = ora(); t0 = Date.now(); vel = x; },
      chiudi: function () { clearInterval(sim); v.chiudi(); }
    };
  }

  window.S40F = { postiDifesa: postiDifesa, TEMI: TEMI, applicaTema: applicaTema, stato: stato, ordiniIA: ordiniIA, vista: vista, prova: prova, zonaDi: zonaDi, REGOLE: REGOLE, mmss: mmss, hms: hms };
})();
