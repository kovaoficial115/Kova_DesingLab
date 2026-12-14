import { describe, it, expect } from 'vitest';
import { visibleRegion, fitZoom, zoomAt, ZOOM_MAX } from './ZoomView';

describe('ZoomView (geometría)', () => {
  it('al acercar, el punto bajo el puntero no se mueve', () => {
    const v = { zoom: 0.5, cx: 400, cy: 300 }, vw = 600, vh = 400, px = 120, py = 330;
    const before = { x: v.cx + (px - vw / 2) / v.zoom, y: v.cy + (py - vh / 2) / v.zoom };
    const n = zoomAt(v, 3, px, py, vw, vh);
    expect(n.zoom).toBe(3);
    expect(n.cx + (px - vw / 2) / n.zoom).toBeCloseTo(before.x, 9);
    expect(n.cy + (py - vh / 2) / n.zoom).toBeCloseTo(before.y, 9);
    expect(zoomAt(v, 999, px, py, vw, vh).zoom).toBe(ZOOM_MAX);
  });
  it('ajustar encaja la imagen entera', () => {
    const z = fitZoom(600, 400, 3000, 1000);
    expect(3000 * z).toBeLessThanOrEqual(600);
    expect(1000 * z).toBeLessThanOrEqual(400);
  });
  it('la región pedida cubre lo visible con margen y no sale de la imagen', () => {
    const r = visibleRegion({ zoom: 4, cx: 500, cy: 500 }, 400, 300, 2000, 1500);
    expect(r.x).toBeLessThanOrEqual(500 - 50);
    expect(r.x + r.w).toBeGreaterThanOrEqual(500 + 50);
    expect(r.w).toBeLessThan(200); // solo lo visible (+ margen), no la imagen entera
    const edge = visibleRegion({ zoom: 1, cx: 0, cy: 0 }, 400, 300, 2000, 1500);
    expect(edge.x).toBe(0); expect(edge.y).toBe(0);
  });
});
