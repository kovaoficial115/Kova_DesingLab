import { describe, it, expect } from 'vitest';
import { solidifyAlpha } from './solidAlpha';

const make = (w: number, h: number, f: (x: number, y: number) => [number, number, number, number]) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(f(x, y), (y * w + x) * 4);
  return { data, width: w, height: h };
};
const alphas = (img: { data: Uint8ClampedArray }) => { const s = new Set<number>(); for (let i = 3; i < img.data.length; i += 4) s.add(img.data[i]); return s; };
const opaque = (img: { data: Uint8ClampedArray }, x0 = 0, y0 = 0, x1 = Infinity, y1 = Infinity, w = 0) => {
  let n = 0;
  for (let i = 3; i < img.data.length; i += 4) {
    const j = (i - 3) / 4, x = w ? j % w : 0, y = w ? Math.floor(j / w) : 0;
    if (x >= x0 && x < x1 && y >= y0 && y < y1 && img.data[i] === 255) n++;
  }
  return n;
};

describe('solidifyAlpha', () => {
  it('no deja ni un píxel semitransparente, en los dos modos', () => {
    let s = 1;
    const rnd = () => ((s = (s * 48271) % 2147483647) / 2147483647);
    for (const mode of ['smart', 'cut'] as const) {
      const img = make(120, 90, () => [rnd() * 255, rnd() * 255, rnd() * 255, rnd() * 255]);
      const st = solidifyAlpha(img, { mode, cellPx: 8 });
      expect(st.semiBefore).toBeGreaterThan(10000);
      expect(st.semiAfter).toBe(0);
      expect([...alphas(img)].every(a => a === 0 || a === 255)).toBe(true);
    }
  });

  it('corte: lo que pasa del 50 % queda sólido con su color; el resto, vacío y sin color', () => {
    const img = make(2, 1, x => (x === 0 ? [200, 30, 40, 200] : [10, 220, 90, 100]));
    solidifyAlpha(img, { mode: 'cut', cellPx: 8 });
    expect([...img.data]).toEqual([200, 30, 40, 255, 0, 0, 0, 0]);
  });

  it('automático: una sombra amplia al 40 % se vuelve trama con la misma cobertura (no desaparece)', () => {
    const W = 200, H = 200;
    const img = make(W, H, (x, y) => (x >= 40 && x < 160 && y >= 40 && y < 160 ? [0, 0, 0, 102] : [0, 0, 0, 0]));
    const st = solidifyAlpha(img, { mode: 'smart', cellPx: 8.5 });
    expect(st.dotted).toBeGreaterThan(100 * 100);
    const inner = opaque(img, 45, 45, 155, 155, W) / (110 * 110);
    expect(inner).toBeGreaterThan(0.36);
    expect(inner).toBeLessThan(0.44);
    // puntos agrupados, no ruido: pocas transiciones por fila
    let flips = 0;
    for (let x = 46; x < 154; x++) if (img.data[(100 * W + x) * 4 + 3] !== img.data[(100 * W + x - 1) * 4 + 3]) flips++;
    expect(flips).toBeLessThan(40);
    // con el corte al 50 % la misma sombra desaparecería entera
    const img2 = make(W, H, (x, y) => (x >= 40 && x < 160 && y >= 40 && y < 160 ? [0, 0, 0, 102] : [0, 0, 0, 0]));
    solidifyAlpha(img2, { mode: 'cut', cellPx: 8.5 });
    expect(opaque(img2)).toBe(0);
  });

  it('automático: el borde suavizado de una forma sólida se corta y conserva su área', () => {
    const W = 120, R = 40, c = 60;
    const img = make(W, W, (x, y) => {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c) - R; // borde suavizado de 1 px
      const a = Math.max(0, Math.min(1, 0.5 - d));
      return [230, 20, 60, Math.round(a * 255)];
    });
    const st = solidifyAlpha(img, { mode: 'smart', cellPx: 8 });
    expect(st.dotted).toBe(0);
    expect(Math.abs(opaque(img) - Math.PI * R * R) / (Math.PI * R * R)).toBeLessThan(0.01);
    // el color del borde no se ensucia
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i + 3] === 255) expect([img.data[i], img.data[i + 1], img.data[i + 2]]).toEqual([230, 20, 60]);
  });

  it('el velo casi invisible se elimina y lo casi opaco se completa', () => {
    const img = make(30, 30, x => (x < 15 ? [255, 255, 255, 5] : [12, 12, 12, 250]));
    solidifyAlpha(img, { mode: 'smart', cellPx: 8 });
    expect(opaque(img)).toBe(15 * 30);
  });
});
