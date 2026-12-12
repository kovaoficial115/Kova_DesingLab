import { describe, it, expect } from 'vitest';
import { runDistress, distressMask, DISTRESS_STYLES, type DistressParams } from './distress';
import { FX, isDistressFx, scaleParams } from './registry';
import { runStack } from './pipeline';

const W = 160, H = 100;
/** Bloque blanco opaco con un margen transparente (como una letra). */
function block(w = W, h = H, k = 1) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const inside = x >= 10 * k && x < w - 10 * k && y >= 10 * k && y < h - 10 * k;
    d[i] = 200; d[i + 1] = 40; d[i + 2] = 90; d[i + 3] = inside ? 255 : 0;
  }
  return { width: w, height: h, data: d };
}
const defaultsOf = (id: string): DistressParams => ({ ...FX['distress' + id[0].toUpperCase() + id.slice(1)].defaults, size: 40, width: 3 } as DistressParams);
const coverage = (img: { data: Uint8ClampedArray }) => { let s = 0; for (let i = 3; i < img.data.length; i += 4) s += img.data[i]; return s / 255; };

describe('desgaste textil', () => {
  it('registra 8 estilos en la categoría Desgaste', () => {
    expect(DISTRESS_STYLES).toHaveLength(8);
    for (const st of DISTRESS_STYLES) expect(isDistressFx('distress' + st.id[0].toUpperCase() + st.id.slice(1))).toBe(true);
    expect(isDistressFx('grunge')).toBe(false); // la textura grunge de siempre no cambia
  });

  for (const st of DISTRESS_STYLES) {
    it(`${st.id}: solo baja el alfa, no toca el color ni crea píxeles`, () => {
      const src = block(), img = block();
      runDistress(img, defaultsOf(st.id), st.id);
      let removed = 0, full = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        expect(img.data[i]).toBe(src.data[i]);
        expect(img.data[i + 1]).toBe(src.data[i + 1]);
        expect(img.data[i + 2]).toBe(src.data[i + 2]);
        expect(img.data[i + 3]).toBeLessThanOrEqual(src.data[i + 3]);
        if (src.data[i + 3] === 255 && img.data[i + 3] < 255) removed++;
        if (src.data[i + 3] === 255 && img.data[i + 3] === 0) full++;
      }
      expect(removed).toBeGreaterThan(0);
      expect(full).toBeGreaterThan(0); // hay zonas vacías de verdad (alfa 0), no solo semitransparentes
    });
  }

  it('es determinista con la misma semilla y cambia con otra', () => {
    const p = defaultsOf('cracked');
    const a = block(), b = block(), c = block();
    runDistress(a, p, 'cracked'); runDistress(b, p, 'cracked'); runDistress(c, { ...p, seed: 99 }, 'cracked');
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    expect(Array.from(a.data)).not.toEqual(Array.from(c.data));
  });

  it('cada estilo es un patrón distinto', () => {
    const masks = DISTRESS_STYLES.map(st => { const img = block(); return distressMask(W, H, img.data, 4, st.id, { ...defaultsOf(st.id), seed: 1 }); });
    for (let i = 0; i < masks.length; i++) for (let j = i + 1; j < masks.length; j++) {
      let diff = 0;
      for (let k = 0; k < masks[i].length; k++) diff += Math.abs(masks[i][k] - masks[j][k]);
      expect(diff / masks[i].length).toBeGreaterThan(0.01);
    }
  });

  it('intensidad 0 deja el diseño intacto y más intensidad quita más', () => {
    const src = block();
    const z = block(); runDistress(z, { ...defaultsOf('vintage'), amount: 0 }, 'vintage');
    expect(Array.from(z.data)).toEqual(Array.from(src.data));
    const lo = block(), hi = block();
    runDistress(lo, { ...defaultsOf('vintage'), amount: 25 }, 'vintage');
    runDistress(hi, { ...defaultsOf('vintage'), amount: 90 }, 'vintage');
    expect(coverage(hi)).toBeLessThan(coverage(lo));
  });

  it('el patrón no depende de la resolución (px ×2 a doble tamaño ≈ mismo desgaste)', () => {
    const p = defaultsOf('heavy');
    const one = block(W, H, 1); runDistress(one, p, 'heavy');
    const two = block(W * 2, H * 2, 2); runDistress(two, scaleParams('distressHeavy', p, 2) as DistressParams, 'heavy');
    const r1 = coverage(one) / ((W - 20) * (H - 20)), r2 = coverage(two) / ((W * 2 - 40) * (H * 2 - 40));
    expect(Math.abs(r1 - r2)).toBeLessThan(0.06);
  });

  it('funciona dentro de la pila de efectos y la opacidad del efecto lo atenúa', () => {
    const full = block(), half = block();
    runStack(full, [{ type: 'distressGrunge', params: { size: 40, width: 3 } }]);
    runStack(half, [{ type: 'distressGrunge', params: { size: 40, width: 3 }, opacity: 50 }]);
    const base = coverage(block());
    expect(coverage(full)).toBeLessThan(base);
    expect(coverage(half)).toBeGreaterThan(coverage(full));
    expect(coverage(half)).toBeLessThan(base);
  });
});
