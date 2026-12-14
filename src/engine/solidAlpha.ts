// Quitar todas las semitransparencias para DTF: al terminar, cada píxel tiene alfa 0 o 255.
// Puro (sin DOM), apto para worker. Trabaja en el sitio para no duplicar imágenes grandes.
//
// 'cut':   corte al 50 % (lo de más de la mitad queda sólido, el resto desaparece).
// 'smart': los bordes suavizados (franjas estrechas junto a tinta o vacío) se cortan al 50 %, que
//          conserva la forma exacta; las zonas amplias semitransparentes (sombras, degradados,
//          resplandores, capas con opacidad) se convierten en una trama de puntos sólidos con la
//          misma cobertura media, en lugar de desaparecer o volverse un bloque opaco.

import type { Px } from './pixels';

export interface SolidAlphaParams {
  mode: 'smart' | 'cut';
  /** tamaño de la celda de la trama en px (ppp / LPI) */
  cellPx: number;
  angle?: number;
  /** ancho (px) de la franja junto a tinta sólida o vacío que se trata como borde y se corta */
  edgePx?: number;
  /** alfa a partir del cual se conserva al cortar (0..255) */
  threshold?: number;
  /** cobertura mínima y máxima de la trama: por debajo no hay punto, por encima es sólido */
  minDot?: number;
  maxDot?: number;
}

export interface SolidAlphaStats { total: number; semiBefore: number; cut: number; dotted: number; semiAfter: number }

/** casi vacío o casi opaco: no es una semitransparencia que haya que tramar */
const LOW = 8, HIGH = 247;
const T_RES = 64;
let thresholds: Float32Array | null = null;

/**
 * Matriz de umbrales de una celda con punto euclídeo (redondo que a media cobertura pasa a damero):
 * cada posición guarda la fracción de la celda que se llena antes que ella, así la cobertura de la
 * trama coincide con el alfa original.
 */
function thresholdCell(): Float32Array {
  if (thresholds) return thresholds;
  const n = T_RES * T_RES, spot = new Float32Array(n);
  for (let j = 0; j < T_RES; j++) for (let i = 0; i < T_RES; i++) {
    const x = Math.abs(((i + 0.5) / T_RES) * 2 - 1), y = Math.abs(((j + 0.5) / T_RES) * 2 - 1);
    // función de mancha euclídea de PostScript (mayor = se llena antes)
    spot[j * T_RES + i] = x + y > 1 ? (x - 1) ** 2 + (y - 1) ** 2 - 1 : 1 - (x * x + y * y);
  }
  const order = Array.from({ length: n }, (_, k) => k).sort((a, b) => spot[b] - spot[a] || a - b);
  thresholds = new Float32Array(n);
  order.forEach((k, r) => { thresholds![k] = (r + 0.5) / n; });
  return thresholds;
}

/** 1 donde hay un píxel «decidido» (casi vacío o casi opaco) a `r` px o menos (cuadrado). */
function nearDecided(d: Uint8ClampedArray, w: number, h: number, r: number): Uint8Array {
  const n = w * h, row = new Uint8Array(n), out = new Uint8Array(n);
  const pre = new Int32Array(Math.max(w, h) + 1);
  // horizontal: suma acumulada de la fila
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) { const a = d[(o + x) * 4 + 3]; pre[x + 1] = pre[x] + (a <= LOW || a >= HIGH ? 1 : 0); }
    for (let x = 0; x < w; x++) row[o + x] = pre[Math.min(w, x + r + 1)] - pre[Math.max(0, x - r)] > 0 ? 1 : 0;
  }
  // vertical sobre el resultado anterior
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + row[y * w + x];
    for (let y = 0; y < h; y++) out[y * w + x] = pre[Math.min(h, y + r + 1)] - pre[Math.max(0, y - r)] > 0 ? 1 : 0;
  }
  return out;
}

export function solidifyAlpha(img: Px, p: SolidAlphaParams): SolidAlphaStats {
  const { width: w, height: h, data: d } = img;
  const n = w * h;
  const thr = p.threshold ?? 128;
  const stats: SolidAlphaStats = { total: n, semiBefore: 0, cut: 0, dotted: 0, semiAfter: 0 };
  for (let j = 0; j < n; j++) { const a = d[j * 4 + 3]; if (a > 0 && a < 255) stats.semiBefore++; }
  const smart = p.mode === 'smart';
  const near = smart ? nearDecided(d, w, h, Math.max(0, Math.round(p.edgePx ?? 2))) : null;
  const T = thresholdCell();
  const cell = Math.max(2, p.cellPx);
  const ang = ((p.angle ?? 22.5) * Math.PI) / 180, cos = Math.cos(ang) / cell, sin = Math.sin(ang) / cell;
  const minDot = p.minDot ?? 0.08, maxDot = p.maxDot ?? 0.92;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const j = y * w + x, o = j * 4, a = d[o + 3];
    if (a === 0) { d[o] = d[o + 1] = d[o + 2] = 0; continue; }
    if (a === 255) continue;
    let keep: boolean;
    if (!smart || a <= LOW || a >= HIGH || near![j]) { keep = a >= thr; stats.cut++; }
    else {
      const c = a / 255;
      if (c < minDot) keep = false;
      else if (c > maxDot) keep = true;
      else {
        // posición dentro de la celda girada → umbral de la matriz
        const u = (x + 0.5) * cos + (y + 0.5) * sin, v = -(x + 0.5) * sin + (y + 0.5) * cos;
        const fu = u - Math.floor(u), fv = v - Math.floor(v);
        keep = c > T[Math.min(T_RES - 1, (fv * T_RES) | 0) * T_RES + Math.min(T_RES - 1, (fu * T_RES) | 0)];
      }
      stats.dotted++;
    }
    if (keep) d[o + 3] = 255;
    else { d[o] = d[o + 1] = d[o + 2] = 0; d[o + 3] = 0; }
  }
  for (let j = 0; j < n; j++) { const a = d[j * 4 + 3]; if (a > 0 && a < 255) stats.semiAfter++; }
  return stats;
}
