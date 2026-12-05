/* monolithOS – Input-Shaper-Formeln wie in Klipper (klippy/extras/shaper_defs.py,
 * shaper_calibrate.py), um die Kurve "mit Shaper" im Diagramm zu zeichnen.
 *
 * Warum selbst rechnen? Klippers CSV enthält zwar Spalten je Shaper, aber deren
 * Werte liegen auf einem anderen Frequenzraster (0,2 Hz ab der ersten Frequenz)
 * als die Spalte "freq" – Zeile i passt also nicht zu freq[i], und oberhalb von
 * etwa der halben Frequenz fehlen sie ganz. Läuft im Browser und unter Node. */
"use strict";

const SHAPER_TEST_DAMPING = [0.075, 0.1, 0.15];
const SHAPER_DEFAULT_DAMPING = 0.1;
const SHAPER_V_TOL = 1 / 20;

function expansionShaper(freq, dr, t, a) {
  const tau = 1 / freq, A = [], T = [];
  const k = a[0].length;
  for (let i = 0; i < a.length; i++) {
    let u = t[i][k - 1], v = a[i][k - 1];
    for (let j = 0; j < k - 1; j++) { u = u * dr + t[i][k - j - 2]; v = v * dr + a[i][k - j - 2]; }
    T.push(u * tau); A.push(v);
  }
  return [A, T];
}

const SHAPERS = {
  zv(f, dr) {
    const df = Math.sqrt(1 - dr * dr), K = Math.exp(-dr * Math.PI / df), td = 1 / (f * df);
    return [[1, K], [0, 0.5 * td]];
  },
  mzv(f, dr) {
    const df = Math.sqrt(1 - dr * dr), K = Math.exp(-0.75 * dr * Math.PI / df), td = 1 / (f * df);
    const a1 = 1 - 1 / Math.SQRT2;
    return [[a1, (Math.SQRT2 - 1) * K, a1 * K * K], [0, 0.375 * td, 0.75 * td]];
  },
  zvd(f, dr) {
    const df = Math.sqrt(1 - dr * dr), K = Math.exp(-dr * Math.PI / df), td = 1 / (f * df);
    return [[1, 2 * K, K * K], [0, 0.5 * td, td]];
  },
  ei(f, dr) {
    const v = SHAPER_V_TOL, df = Math.sqrt(1 - dr * dr), td = 1 / (f * df);
    const a1 = (0.24968 + 0.24961 * v) + ((0.80008 + 1.23328 * v) + (0.49599 + 3.17316 * v) * dr) * dr;
    const a3 = (0.25149 + 0.21474 * v) + ((-0.83249 + 1.41498 * v) + (0.85181 - 4.90094 * v) * dr) * dr;
    const t2 = 0.4999 + (((0.46159 + 8.57843 * v) * v) + (((4.26169 - 108.644 * v) * v) + ((1.75601 + 336.989 * v) * v) * dr) * dr) * dr;
    return [[a1, 1 - a1 - a3, a3], [0, t2 * td, td]];
  },
  "2hump_ei": (f, dr) => expansionShaper(f, dr,
    [[0, 0, 0, 0], [0.49890, 0.16270, -0.54262, 6.16180], [0.99748, 0.18382, -1.58270, 8.17120], [1.49920, -0.09297, -0.28338, 1.85710]],
    [[0.16054, 0.76699, 2.26560, -1.22750], [0.33911, 0.45081, -2.58080, 1.73650], [0.34089, -0.61533, -0.68765, 0.42261], [0.15997, -0.60246, 1.00280, -0.93145]]),
  "3hump_ei": (f, dr) => expansionShaper(f, dr,
    [[0, 0, 0, 0], [0.49974, 0.23834, 0.44559, 12.4720], [0.99849, 0.29808, -2.36460, 23.3990], [1.49870, 0.10306, -2.01390, 17.0320], [1.99960, -0.28231, 0.61536, 5.40450]],
    [[0.11275, 0.76632, 3.29160, -1.44380], [0.23698, 0.61164, -2.57850, 4.85220], [0.30008, -0.19062, -2.14560, 0.13744], [0.23775, -0.73297, 0.46885, -2.08650], [0.11244, -0.45439, 0.96382, -1.46000]]),
};

/** Verbleibender Anteil einer Schwingung der Frequenz f (0…1) – wie _estimate_shaper */
function shaperGain(A, T, f, dr) {
  const omega = 2 * Math.PI * f, damping = dr * omega, wd = omega * Math.sqrt(1 - dr * dr);
  const last = T[T.length - 1];
  let s = 0, c = 0, sum = 0;
  for (let i = 0; i < A.length; i++) {
    const w = A[i] * Math.exp(-damping * (last - T[i]));
    s += w * Math.sin(wd * T[i]); c += w * Math.cos(wd * T[i]); sum += A[i];
  }
  return Math.sqrt(s * s + c * c) / sum;
}

/** Wirkung eines Shapers über die Frequenzen freqs – ungünstigste Dämpfung, wie bei Klippers Bewertung */
function shaperResponse(name, shaperFreq, freqs) {
  const make = SHAPERS[String(name).toLowerCase()];
  if (!make || !(shaperFreq > 0)) return null;
  const [A, T] = make(shaperFreq, SHAPER_DEFAULT_DAMPING);
  return freqs.map((f) => Math.max(...SHAPER_TEST_DAMPING.map((dr) => shaperGain(A, T, f, dr))));
}

if (typeof module !== "undefined" && module.exports) module.exports = { shaperResponse, shaperGain, SHAPERS };
