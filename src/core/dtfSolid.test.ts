import { describe, it, expect } from 'vitest';
import { gridBox, artboardFor, topSelected, lpiCell } from './dtfSolid';
import type { DocState } from './types';

const ab = (id: string, x: number, y: number, w = 1000, h = 1000) => ({ id, name: id, x, y, w, h, dpi: 300, background: null, margin: 0 });
const ly = (id: string, parentId: string | null = null) => ({ id, parentId, name: id }) as any;

describe('dtfSolid', () => {
  it('la caja queda en la rejilla de píxeles de la mesa y contiene la capa', () => {
    const b = gridBox({ x: 10.3, y: 20.7, w: 100.2, h: 50.1 }, { x: 0.5, y: 0 });
    expect((b.x - 0.5) % 1).toBe(0);
    expect(Number.isInteger(b.y) && Number.isInteger(b.w) && Number.isInteger(b.h)).toBe(true);
    expect(b.x).toBeLessThanOrEqual(10.3); expect(b.x + b.w).toBeGreaterThanOrEqual(110.5);
    expect(b.y).toBeLessThanOrEqual(20.7); expect(b.y + b.h).toBeGreaterThanOrEqual(70.8);
  });
  it('la mesa de una capa es la que contiene su centro', () => {
    const s = { artboards: [ab('a', 0, 0), ab('b', 1200, 0)] } as unknown as DocState;
    expect(artboardFor(s, { x: 1300, y: 10, w: 50, h: 50 })!.id).toBe('b');
    expect(artboardFor(s, { x: 950, y: 10, w: 400, h: 50 })!.id).toBe('b'); // centro en el hueco: la que más se solapa
  });
  it('si se selecciona un grupo y una capa suya, solo se trata el grupo', () => {
    const s = { layers: [ly('g'), ly('a', 'g'), ly('sub', 'g'), ly('b', 'sub'), ly('c')] } as unknown as DocState;
    expect(topSelected(s, ['b', 'g', 'c']).map(l => l.id)).toEqual(['g', 'c']);
    expect(topSelected(s, ['b']).map(l => l.id)).toEqual(['b']);
  });
  it('celda de trama = ppp / LPI', () => {
    expect(lpiCell(300, 30)).toBe(10);
    expect(lpiCell(72, 60)).toBe(2);
  });
});
