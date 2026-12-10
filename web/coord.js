/* Coordinate per la mappa tattica: lo stesso punto (WGS84) scritto nei formati che usiamo.
   UTM WGS84 (default), MGRS, gradi decimali, gradi-primi-secondi, Gauss-Boaga Roma40 (vecchie carte IGM e regionali).
   Roma40: da WGS84 si passa all'ellissoide internazionale 1924 con i 7 parametri dell'IGM per l'Italia
   (precisione di qualche metro, va bene per leggere una carta), poi Gauss-Boaga fuso Ovest (9°) o Est (15°). */
(function () {
  'use strict';
  var D = Math.PI / 180;
  var FORMATI = [['utm', 'UTM'], ['mgrs', 'MGRS'], ['dd', 'GRADI'], ['dms', 'G°P\'S"'], ['roma40', 'ROMA40']];

  // Trasversa di Mercatore su un ellissoide qualsiasi
  function tm(lat, lon, a, f, lon0, k0, FE, FN) {
    var e2 = f * (2 - f), ep2 = e2 / (1 - e2), phi = lat * D, lam = lon * D, l0 = lon0 * D;
    var N = a / Math.sqrt(1 - e2 * Math.sin(phi) * Math.sin(phi)), T = Math.tan(phi) * Math.tan(phi), C = ep2 * Math.cos(phi) * Math.cos(phi), A = Math.cos(phi) * (lam - l0);
    var M = a * ((1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256) * phi - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 * e2 * e2 / 1024) * Math.sin(2 * phi)
      + (15 * e2 * e2 / 256 + 45 * e2 * e2 * e2 / 1024) * Math.sin(4 * phi) - (35 * e2 * e2 * e2 / 3072) * Math.sin(6 * phi));
    var E = FE + k0 * N * (A + (1 - T + C) * Math.pow(A, 3) / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * Math.pow(A, 5) / 120);
    var Nn = FN + k0 * (M + N * Math.tan(phi) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * Math.pow(A, 6) / 720));
    return { E: E, N: Nn };
  }
  function bandaUtm(lat) { return 'CDEFGHJKLMNPQRSTUVWX'.charAt(Math.max(0, Math.min(19, Math.floor((lat + 80) / 8)))); }
  function utm(lat, lon) {
    var z = Math.floor((lon + 180) / 6) + 1, p = tm(lat, lon, 6378137, 1 / 298.257223563, (z - 1) * 6 - 180 + 3, 0.9996, 500000, lat < 0 ? 10000000 : 0);
    return { zona: z, banda: bandaUtm(lat), E: p.E, N: p.N };
  }
  function pad(v, n) { v = String(v); while (v.length < n) v = '0' + v; return v; }
  function mgrs(lat, lon) {
    var u = utm(lat, lon), set = (u.zona - 1) % 3;
    var col = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'][set].charAt(Math.floor(u.E / 100000) - 1);
    var rig = 'ABCDEFGHJKLMNPQRSTUV'.charAt((Math.floor(u.N / 100000) % 20 + (u.zona % 2 === 0 ? 5 : 0)) % 20);
    return u.zona + u.banda + ' ' + col + rig + ' ' + pad(Math.floor(u.E % 100000), 5) + ' ' + pad(Math.floor(u.N % 100000), 5);
  }
  // WGS84 -> Roma40 (ellissoide internazionale 1924): geocentriche, 7 parametri all'inverso, di nuovo geografiche
  function roma40Geo(lat, lon) {
    var a = 6378137, f = 1 / 298.257223563, e2 = f * (2 - f), phi = lat * D, lam = lon * D;
    var N = a / Math.sqrt(1 - e2 * Math.sin(phi) * Math.sin(phi));
    var X = N * Math.cos(phi) * Math.cos(lam), Y = N * Math.cos(phi) * Math.sin(lam), Z = N * (1 - e2) * Math.sin(phi);
    // parametri Roma40 -> WGS84 (IGM): -104.1, -49.1, -9.9 m; 0.971, -2.917, 0.714 secondi; -11.68 ppm. Qui all'inverso.
    var s = 1 / 3600 * D, rx = -0.971 * s, ry = 2.917 * s, rz = -0.714 * s, k = 1 + 11.68e-6;
    var x = X + 104.1, y = Y + 49.1, z = Z + 9.9;
    var X2 = k * (x - rz * y + ry * z), Y2 = k * (rz * x + y - rx * z), Z2 = k * (-ry * x + rx * y + z);
    var a2 = 6378388, f2 = 1 / 297, e22 = f2 * (2 - f2), p = Math.sqrt(X2 * X2 + Y2 * Y2), ph = Math.atan2(Z2, p * (1 - e22));
    for (var i = 0; i < 6; i++) { var Nn = a2 / Math.sqrt(1 - e22 * Math.sin(ph) * Math.sin(ph)); ph = Math.atan2(Z2 + e22 * Nn * Math.sin(ph), p); }
    return { lat: ph / D, lon: Math.atan2(Y2, X2) / D };
  }
  function roma40(lat, lon) {
    var g = roma40Geo(lat, lon), est = g.lon >= 12;
    var p = tm(g.lat, g.lon, 6378388, 1 / 297, est ? 15 : 9, 0.9996, est ? 2520000 : 1500000, 0);
    return { fuso: est ? 'Est' : 'Ovest', E: p.E, N: p.N };
  }
  function dms(v, pos, neg) {
    var s = v < 0 ? neg : pos; v = Math.abs(v);
    var g = Math.floor(v), m = Math.floor((v - g) * 60), sec = (v - g - m / 60) * 3600;
    if (sec >= 59.95) { sec = 0; m++; } if (m >= 60) { m = 0; g++; }
    return g + '°' + pad(m, 2) + '\'' + (sec < 10 ? '0' : '') + sec.toFixed(1) + '"' + s;
  }
  // il punto nel formato scelto
  function testo(lat, lon, f) {
    if (lat == null || lon == null || isNaN(lat)) return '—';
    if (f === 'mgrs') return mgrs(lat, lon);
    if (f === 'dd') return lat.toFixed(5) + ', ' + lon.toFixed(5);
    if (f === 'dms') return dms(lat, 'N', 'S') + ' ' + dms(lon, 'E', 'O');
    if (f === 'roma40') { var r = roma40(lat, lon); return 'GB ' + r.fuso + ' E ' + Math.round(r.E) + ' N ' + Math.round(r.N); }
    var u = utm(lat, lon); return u.zona + u.banda + ' ' + pad(Math.round(u.E), 6) + ' ' + pad(Math.round(u.N), 7);
  }
  // distanza (m) e direzione (gradi dal nord) da a verso b
  function rotta(a, b) {
    var R = 6371000, p1 = a.lat * D, p2 = b.lat * D, dp = (b.lat - a.lat) * D, dl = (b.lon - a.lon) * D;
    var h = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    var dist = 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    var az = (Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / D + 360) % 360;
    return { dist: dist, az: az, punto: ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(az / 45) % 8] };
  }
  function metri(d) { return d >= 1000 ? (d / 1000).toFixed(d >= 10000 ? 0 : 2).replace('.', ',') + ' km' : Math.round(d) + ' m'; }
  window.AC_COORD = { FORMATI: FORMATI, testo: testo, utm: utm, mgrs: mgrs, roma40: roma40, rotta: rotta, metri: metri };
})();
