// Desgaste textil (distressed): quita material del diseño con una máscara de transparencia.
// No pinta nada encima: solo baja el alfa de los píxeles (grietas, raspaduras, perforaciones y
// zonas gastadas quedan vacías de verdad, listas para DTF). El color de lo que queda no cambia.
//
// Todo sale de ruido con semilla evaluado en coordenadas del patrón (giradas y escaladas), con
// tamaños en px: el resultado es el mismo en la vista previa reducida, a resolución completa y en
// cualquier orden de proceso. Cada estilo combina sus propias piezas (red de grietas de Voronoi
// deformada, erosión orgánica con grano, raspaduras orientadas, vetas, punteado, perforaciones y
// bordes mordidos); no es la misma textura con otro nombre.

import type { Px } from './core';
import { hash3, valueNoise, clamp01, smooth, DEG, distanceTransform } from './core';

export type DistressStyle = 'cracked' | 'vintage' | 'heavy' | 'grunge' | 'scratched' | 'crackedInk' | 'faded' | 'worn';

export interface DistressParams {
  /** intensidad general (0..100) */
  amount: number;
  /** tamaño de las grietas / del motivo principal (px) */
  size: number;
  /** grosor de fracturas y raspaduras (px) */
  width: number;
  /** densidad de zonas desgastadas (0..100) */
  density: number;
  /** cantidad de perforaciones pequeñas (0..100) */
  holes: number;
  /** irregularidad de formas y bordes (0..100) */
  irregular: number;
  /** dirección de raspaduras y vetas (grados) */
  angle: number;
  /** contraste entre lo intacto y lo gastado: 100 = bordes duros (0..100) */
  contrast: number;
  /** escala de todo el patrón (%) */
  scale: number;
  /** rotación del patrón (grados) */
  rotation: number;
  /** variación del desgaste de una zona a otra (0..100) */
  variation: number;
  /** distribución: 0 = repartido, 100 = concentrado en manchas (0..100) */
  spread: number;
  /** desgaste de los bordes de la silueta (0..100) */
  edges: number;
  seed: number;
}

// ---------- utilidades ----------
const vn = valueNoise;
function fbm(x: number, y: number, size: number, s: number, oct: number) {
  let v = 0, amp = 0.5, tot = 0, sz = size;
  for (let o = 0; o < oct; o++) { v += vn(x, y, Math.max(0.6, sz), s + o * 131) * amp; tot += amp; amp *= 0.5; sz *= 0.5; }
  return v / tot;
}
/** Campo de baja frecuencia calculado en una rejilla gruesa e interpolado (mucho más barato). */
class Coarse {
  private cw: number; private data: Float32Array;
  constructor(w: number, h: number, private step: number, fn: (x: number, y: number) => number) {
    this.cw = Math.ceil(w / step) + 2;
    const ch = Math.ceil(h / step) + 2;
    this.data = new Float32Array(this.cw * ch);
    for (let j = 0; j < ch; j++) for (let i = 0; i < this.cw; i++) this.data[j * this.cw + i] = fn(i * step, j * step);
  }
  at(x: number, y: number) {
    const fx = x / this.step, fy = y / this.step;
    const i = fx | 0, j = fy | 0, tx = fx - i, ty = fy - j, w = this.cw, d = this.data;
    const k = j * w + i;
    const a = d[k], b = d[k + 1], c = d[k + w], e = d[k + w + 1];
    return a + (b - a) * tx + ((c + (e - c) * tx) - (a + (b - a) * tx)) * ty;
  }
}
const cellId = (i: number, j: number) => (Math.imul(i, 73856093) ^ Math.imul(j, 19349663)) | 0;

/** Red de grietas: Voronoi deformado; cada borde tiene su propio grosor, se adelgaza y se corta. */
function crackNet(u: number, v: number, cell: number, halfW: number, presence: number, irr: number, aa: number, s: number, flake: number) {
  const wu = u + irr * cell * 0.55 * (fbm(u, v, cell * 0.9, s + 11, 2) - 0.5);
  const wv = v + irr * cell * 0.55 * (fbm(u, v, cell * 0.9, s + 12, 2) - 0.5);
  const gi = Math.floor(wu / cell), gj = Math.floor(wv / cell);
  let f1 = 1e9, f2 = 1e9, id1 = 0, id2 = 0;
  for (let j = gj - 1; j <= gj + 1; j++) for (let i = gi - 1; i <= gi + 1; i++) {
    const px = (i + 0.1 + 0.8 * hash3(i, j, s)) * cell, py = (j + 0.1 + 0.8 * hash3(i, j, s + 1)) * cell;
    const d = Math.hypot(wu - px, wv - py);
    const id = cellId(i, j);
    if (d < f1) { f2 = f1; id2 = id1; f1 = d; id1 = id; } else if (d < f2) { f2 = d; id2 = id; }
  }
  const lo = Math.min(id1, id2), hi = Math.max(id1, id2);
  let cov = 0;
  if (hash3(lo, hi, s + 5) < presence) {
    let d = (f2 - f1) * 0.5;
    // borde áspero: la grieta no es una línea limpia
    d += (vn(u, v, Math.max(0.8, halfW * 1.6), s + 14) - 0.5) * halfW * 1.1 * (0.3 + irr);
    const along = vn(u, v, cell * 0.55, s + 13);
    const hw = halfW * (0.4 + 1.2 * hash3(lo, hi, s + 6)) * (0.3 + 0.7 * smooth(0.15, 0.6, along)) * smooth(0.08, 0.25, along);
    if (hw > 0) cov = 1 - smooth(hw - aa, hw + aa, d);
  }
  // escamas: celdas enteras que se han soltado (tinta cuarteada)
  if (flake > 0 && hash3(id1, 0, s + 7) < flake) {
    const d = (f2 - f1) * 0.5 - halfW * 0.6;
    cov = Math.max(cov, smooth(-aa, aa, d + (vn(u, v, Math.max(0.8, cell * 0.08), s + 15) - 0.5) * cell * 0.08 * irr));
  }
  return cov;
}

/** Perforaciones: puntos de radio variado y contorno irregular. */
function pits(u: number, v: number, g: number, prob: number, rMul: number, irr: number, aa: number, s: number) {
  if (prob <= 0) return 0;
  const gi = Math.floor(u / g), gj = Math.floor(v / g);
  let cov = 0;
  for (let j = gj - 1; j <= gj + 1; j++) for (let i = gi - 1; i <= gi + 1; i++) {
    if (hash3(i, j, s + 20) >= prob) continue;
    const cx = (i + hash3(i, j, s + 21)) * g, cy = (j + hash3(i, j, s + 22)) * g;
    const h = hash3(i, j, s + 23);
    const r = g * rMul * (0.18 + 0.82 * h * h);
    let d = Math.hypot(u - cx, v - cy) - r;
    if (d > aa + r) continue;
    d += (vn(u, v, Math.max(0.7, r * 0.7), s + 24) - 0.5) * r * 0.9 * (0.3 + irr);
    cov = Math.max(cov, 1 - smooth(-aa, aa, d));
    if (cov >= 1) break;
  }
  return cov;
}

/** Raspaduras: segmentos largos casi paralelos, afilados en los extremos y con cortes. `dirJit` = 1
 *  da una dirección al azar a cada segmento (cortes de grunge). */
function scratches(a: number, b: number, len: number, halfW: number, prob: number, jitter: number, aa: number, s: number, dirJit = 0) {
  if (prob <= 0 || halfW <= 0) return 0;
  const H = Math.max(halfW * 7, len * 0.12);
  const gi = Math.floor(a / len), gj = Math.floor(b / H);
  let cov = 0;
  for (let j = gj - 1; j <= gj + 1; j++) for (let i = gi - 2; i <= gi; i++) {
    if (hash3(i, j, s + 30) >= prob) continue;
    const a0 = (i + hash3(i, j, s + 31)) * len, b0 = (j + hash3(i, j, s + 32)) * H;
    const L = len * (0.35 + 1.5 * hash3(i, j, s + 33));
    let ra = a - a0, rb = b - b0;
    if (dirJit > 0) {
      // segmento con su propia dirección alrededor de su punto de inicio
      const th = (hash3(i, j, s + 38) - 0.5) * Math.PI * dirJit;
      const c = Math.cos(th), sn = Math.sin(th);
      const na = ra * c + rb * sn; rb = -ra * sn + rb * c; ra = na;
    }
    const t = ra / L;
    if (t < 0 || t > 1) continue;
    const tilt = (hash3(i, j, s + 34) - 0.5) * jitter * 0.12;
    const bend = (hash3(i, j, s + 35) - 0.5) * jitter * H * 0.5 * Math.sin(t * Math.PI);
    const dist = Math.abs(rb - tilt * ra - bend);
    const taper = Math.sqrt(Math.max(0, 1 - (2 * t - 1) ** 2));
    const brk = smooth(0.18, 0.45, vn(a, b, Math.max(1, L * 0.12), s + 37));
    const hw = halfW * (0.35 + 0.9 * hash3(i, j, s + 36)) * taper * brk;
    if (hw <= 0) continue;
    cov = Math.max(cov, 1 - smooth(hw - aa, hw + aa, dist));
    if (cov >= 1) return 1;
  }
  return cov;
}

// ---------- recetas ----------
interface Recipe {
  /** erosión orgánica: cobertura (0..1 de lo que quita), aspereza del borde, grano del borde, tamaño relativo */
  blotch?: { cov: number; rough: number; grain: number; k: number };
  cracks?: { k: number; w: number; presence: number; flake: number }[];
  pits?: { k: number; prob: number; r: number };
  dust?: number;
  scratch?: { k: number; w: number; prob: number; jit?: number }[];
  streak?: { cov: number; k: number };
  stipple?: { cov: number };
  texture?: { cov: number; k: number };
  edges?: number;
}

function recipe(style: DistressStyle, A: number, D: number, Hl: number): Recipe {
  switch (style) {
    case 'cracked': return {
      cracks: [{ k: 1, w: 1, presence: 0.25 + 0.7 * D, flake: 0.03 * A }, { k: 0.42, w: 0.45, presence: 0.15 + 0.45 * D, flake: 0 }],
      pits: { k: 0.16, prob: 0.25 * Hl, r: 0.35 }, dust: 0.25 * Hl, edges: 0.35,
    };
    case 'crackedInk': return {
      cracks: [{ k: 0.5, w: 0.55, presence: 0.55 + 0.45 * D, flake: (0.04 + 0.22 * D) * A }, { k: 0.22, w: 0.35, presence: 0.25 + 0.5 * D, flake: 0.08 * D * A }],
      pits: { k: 0.08, prob: 0.3 * Hl, r: 0.3 }, dust: 0.35 * Hl, edges: 0.25,
    };
    case 'vintage': return {
      blotch: { cov: 0.2 + 0.45 * D, rough: 0.8, grain: 0.22, k: 1.4 },
      pits: { k: 0.12, prob: 0.4 * Hl, r: 0.32 }, dust: 0.6 * Hl,
      scratch: [{ k: 2.2, w: 0.3, prob: 0.06 + 0.1 * D }], edges: 0.4,
    };
    case 'heavy': return {
      blotch: { cov: 0.16 + 0.32 * D, rough: 1, grain: 0.3, k: 1.8 },
      streak: { cov: 0.15 + 0.3 * D, k: 1 },
      pits: { k: 0.15, prob: 0.55 * Hl, r: 0.45 }, dust: 0.8 * Hl, edges: 0.45,
    };
    case 'grunge': return {
      blotch: { cov: 0.2 + 0.4 * D, rough: 1.4, grain: 0.18, k: 1.1 },
      scratch: [{ k: 0.7, w: 0.6, prob: 0.1 + 0.3 * D, jit: 1 }],
      pits: { k: 0.22, prob: 0.5 * Hl, r: 0.55 }, dust: 0.7 * Hl, edges: 0.5,
    };
    case 'scratched': return {
      scratch: [{ k: 3, w: 1, prob: 0.12 + 0.55 * D }, { k: 1.4, w: 0.3, prob: 0.2 + 0.6 * D }],
      streak: { cov: 0.05 + 0.15 * D, k: 0.6 }, pits: { k: 0.12, prob: 0.15 * Hl, r: 0.3 }, dust: 0.2 * Hl, edges: 0.2,
    };
    case 'faded': return {
      stipple: { cov: 0.2 + 0.7 * D }, pits: { k: 0.1, prob: 0.25 * Hl, r: 0.3 }, dust: 0.5 * Hl, edges: 0.3,
    };
    case 'worn': return {
      texture: { cov: 0.25 + 0.6 * D, k: 0.4 },
      cracks: [{ k: 1.2, w: 0.3, presence: 0.1 + 0.3 * D, flake: 0 }],
      streak: { cov: 0.05 + 0.1 * D, k: 0.5 }, pits: { k: 0.1, prob: 0.35 * Hl, r: 0.3 }, dust: 0.5 * Hl, edges: 0.45,
    };
  }
}

/** Máscara de lo que se conserva (1 = intacto, 0 = vacío) para una imagen de `w`×`h` con su alfa. */
export function distressMask(w: number, h: number, alpha: Uint8ClampedArray, stride: number, style: DistressStyle, p: DistressParams): Float32Array {
  const keep = new Float32Array(w * h).fill(1);
  const A = clamp01(p.amount / 100);
  if (A <= 0) return keep;
  const S = Math.max(0.05, p.scale / 100);
  const C = Math.max(2, p.size);
  const W = Math.max(0.3, p.width);
  const D = clamp01(p.density / 100), Hl = clamp01(p.holes / 100), irr = clamp01(p.irregular / 100);
  const ctr = clamp01(p.contrast / 100);
  const varA = clamp01(p.variation / 100), spr = clamp01(p.spread / 100);
  const seed = (p.seed | 0) * 7919 + ({ cracked: 1, vintage: 2, heavy: 3, grunge: 4, scratched: 5, crackedInk: 6, faded: 7, worn: 8 }[style] ?? 0) * 104729;
  const R = recipe(style, A, D, Hl);
  const rot = p.rotation * DEG, cr = Math.cos(rot), sr = Math.sin(rot);
  const dir = p.angle * DEG, cd = Math.cos(dir), sd = Math.sin(dir);
  const aa = 0.7 / S; // medio píxel y algo, en unidades del patrón
  const soft = 0.2 * (1 - ctr) + 0.012; // blandura de las transiciones de los campos
  const toU = (x: number, y: number) => (cr * x + sr * y) / S;
  const toV = (x: number, y: number) => (-sr * x + cr * y) / S;

  // campos lentos: variación, agrupación y la forma grande de la erosión
  const step = Math.max(1, Math.min(32, Math.floor(C * S * 0.12)));
  const vary = varA > 0 ? new Coarse(w, h, step, (x, y) => fbm(toU(x, y), toV(x, y), C * 5, seed + 60, 3)) : null;
  const clus = spr > 0 ? new Coarse(w, h, step, (x, y) => fbm(toU(x, y), toV(x, y), C * 3.5, seed + 61, 3)) : null;
  const blotchK = R.blotch ? C * R.blotch.k : 0;
  const big = R.blotch ? new Coarse(w, h, Math.max(1, Math.min(24, Math.floor(blotchK * S * 0.08))), (x, y) => fbm(toU(x, y), toV(x, y), blotchK, seed + 1, 3)) : null;
  const fadeF = R.stipple ? new Coarse(w, h, step, (x, y) => fbm(toU(x, y), toV(x, y), C * 2.2, seed + 40, 3)) : null;

  // distancia al borde de la silueta (px), solo si se gastan los bordes
  const edgeAmt = clamp01(p.edges / 100) * (R.edges ?? 0.3) * 2;
  let dist: Float32Array | null = null;
  const band = edgeAmt * C * S * 0.22;
  if (edgeAmt > 0 && band > 0.5) {
    const outside = new Uint8Array(w * h);
    for (let j = 0; j < w * h; j++) outside[j] = alpha[j * stride + 3] < 128 ? 1 : 0;
    dist = distanceTransform(outside, w, h);
  }

  const gSz = Math.max(0.8 / S, C * 0.035);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const j = y * w + x;
      if (alpha[j * stride + 3] === 0) continue;
      const cx = x + 0.5, cy = y + 0.5;
      const u = toU(cx, cy), v = toV(cx, cy);
      // intensidad local
      let a = A;
      if (vary) a *= 1 + varA * 0.9 * smooth(0.2, 0.8, vary.at(cx, cy)) * 2 - varA * 0.9;
      if (clus) a *= 1 - spr + spr * 2 * smooth(0.32, 0.68, clus.at(cx, cy));
      if (dist) a *= 1 + 0.6 * edgeAmt * (1 - smooth(0, band * 3, dist[j]));
      if (a <= 0.001) continue;
      let wear = 0;

      if (R.blotch && big) {
        const b = R.blotch;
        let f = big.at(cx, cy);
        f += (fbm(u, v, blotchK * 0.12, seed + 2, 2) - 0.5) * 0.28 * b.rough * (0.4 + irr);
        f += (vn(u, v, gSz, seed + 3) - 0.5) * b.grain * 2;
        const t = 0.74 - Math.min(1.2, b.cov * a) * 0.42;
        wear = Math.max(wear, smooth(t - soft, t + soft, f));
      }
      if (R.texture) {
        const tx = R.texture;
        let f = fbm(u, v, C * tx.k, seed + 70, 4);
        f += (vn(u, v, gSz * 0.8, seed + 71) - 0.5) * 0.3;
        const t = 0.8 - Math.min(1.2, tx.cov * a) * 0.32;
        wear = Math.max(wear, smooth(t - soft * 0.6, t + soft * 0.6, f));
      }
      if (R.stipple && fadeF) {
        const fade = smooth(0.1, 0.9, 0.5 + (fadeF.at(cx, cy) - 0.5) * 1.2 + (Math.min(1.3, R.stipple.cov * a) - 0.45) * 1.2);
        // punteado: un píxel se va si el desvanecido supera el grano (dispersión tipo spray)
        const g = 0.55 * vn(u, v, Math.max(0.7 / S, W * 0.5), seed + 41) + 0.45 * hash3(Math.floor(u * S), Math.floor(v * S), seed + 42);
        const e = 0.02 + 0.25 * (1 - ctr);
        wear = Math.max(wear, smooth(g - e, g + e, fade));
        // pérdida irregular de intensidad (solo con contraste bajo: con contraste alto queda binario)
        wear = Math.max(wear, fade * 0.45 * (1 - ctr));
      }
      if (R.cracks) for (const c of R.cracks) {
        const pres = Math.min(1, c.presence * Math.min(1.4, a));
        wear = Math.max(wear, crackNet(u, v, C * c.k, W * 0.5 * c.w * (0.5 + 0.5 * Math.min(1.4, a)), pres, irr, aa, seed + 100 + c.k * 1000 | 0, c.flake));
        if (wear >= 1) break;
      }
      if (wear < 1 && (R.scratch || R.streak)) {
        const sa = cd * u + sd * v, sb = -sd * u + cd * v;
        if (R.scratch) for (const s of R.scratch) {
          wear = Math.max(wear, scratches(sa, sb, C * s.k, W * 0.5 * s.w, Math.min(1, s.prob * Math.min(1.5, a)), irr, aa, seed + 200 + (s.k * 100 | 0), s.jit ?? 0));
          if (wear >= 1) break;
        }
        if (R.streak && wear < 1) {
          // vetas: ruido estirado en la dirección (arrastre, tinta que no cargó)
          const k = C * R.streak.k;
          const f = 0.65 * vn(sa * 0.1, sb, k * 0.16, seed + 80) + 0.35 * vn(sa * 0.2, sb, k * 0.05, seed + 81);
          const t = 0.8 - Math.min(1.2, R.streak.cov * a) * 0.38;
          wear = Math.max(wear, smooth(t - soft, t + soft, f + (vn(u, v, gSz, seed + 82) - 0.5) * 0.18));
        }
      }
      if (wear < 1 && R.pits) wear = Math.max(wear, pits(u, v, Math.max(2.5 / S, C * R.pits.k), Math.min(0.9, R.pits.prob * Math.min(1.5, a)), R.pits.r, irr, aa, seed + 300));
      if (wear < 1 && R.dust && R.dust > 0) {
        // motas finas
        const f = vn(u, v, Math.max(0.6 / S, W * 0.35), seed + 90);
        const t = 1 - R.dust * Math.min(1.5, a) * 0.16;
        wear = Math.max(wear, smooth(t - 0.02, t + 0.02, f));
      }
      if (dist && wear < 1) {
        // bordes mordidos: la tinta se pierde primero por el contorno
        const n = 0.6 * vn(u, v, C * 0.14, seed + 50) + 0.4 * vn(u, v, Math.max(0.8 / S, C * 0.04), seed + 51);
        const reach = band * (n * 1.9 - 0.25) * Math.min(1.3, a + 0.3);
        wear = Math.max(wear, 1 - smooth(reach - 0.7, reach + 0.7, dist[j]));
      }
      keep[j] = 1 - clamp01(wear);
    }
  }
  return keep;
}

/** Aplica el desgaste a la imagen en el sitio: solo baja el alfa. */
export function runDistress(img: Px, p: DistressParams, style: DistressStyle) {
  const { width: w, height: h, data: d } = img;
  const keep = distressMask(w, h, d, 4, style, p);
  for (let j = 0, i = 3; j < keep.length; j++, i += 4) {
    const k = keep[j];
    if (k < 1) d[i] = Math.round(d[i] * k);
  }
}

export const DISTRESS_STYLES: { id: DistressStyle; label: string; desc: string }[] = [
  { id: 'cracked', label: 'Agrietado', desc: 'Grietas irregulares y fracturas que atraviesan las letras, con ramificaciones.' },
  { id: 'vintage', label: 'Vintage', desc: 'Desgaste orgánico de impresión antigua: manchas comidas, grano y poros.' },
  { id: 'heavy', label: 'Desgaste fuerte', desc: 'Grandes zonas sin tinta, vetas de arrastre y bordes mordidos.' },
  { id: 'grunge', label: 'Grunge', desc: 'Erosión irregular, cortes cortos, manchas y salpicaduras vacías.' },
  { id: 'scratched', label: 'Rayado', desc: 'Raspaduras largas en una dirección y marcas de fricción.' },
  { id: 'crackedInk', label: 'Tinta cuarteada', desc: 'Red fina de grietas ramificadas y escamas de tinta sueltas.' },
  { id: 'faded', label: 'Impresión gastada', desc: 'La tinta se dispersa en punteado tipo spray; sin bordes nítidos.' },
  { id: 'worn', label: 'Textura gastada', desc: 'Poros y desgaste superficial repartido, como estampado lavado.' },
];
