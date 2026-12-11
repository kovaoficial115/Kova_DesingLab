import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { basisFor, basisForDir } from './zones';
import { freeFrame } from './prints';
import { snapDir } from './viewer';
import type { FreePrint } from '../core/garment3d';

const near = (a: THREE.Vector3, b: THREE.Vector3) => expect(a.distanceTo(b)).toBeLessThan(1e-9);

describe('estampados libres', () => {
  it('basisForDir coincide con las vistas fijas en las direcciones horizontales', () => {
    for (const [v, d] of [['front', [0, 0, 1]], ['back', [0, 0, -1]], ['left', [-1, 0, 0]], ['right', [1, 0, 0]]] as const) {
      const a = basisFor(v), b = basisForDir(new THREE.Vector3(...d));
      near(a.right, b.right); near(a.up, b.up); near(a.toward, b.toward);
    }
  });
  it('basisForDir es ortonormal en cualquier dirección, también mirando desde arriba (hombros)', () => {
    for (const d of [[0, 1, 0], [0, -1, 0], [0.3, 0.7, 0.2], [-1, 0.2, 0.4]]) {
      const b = basisForDir(new THREE.Vector3(...d));
      for (const v of [b.right, b.up, b.toward]) expect(v.length()).toBeCloseTo(1, 9);
      expect(b.right.dot(b.up)).toBeCloseTo(0, 9);
      expect(b.up.dot(b.toward)).toBeCloseTo(0, 9);
      // derecha × arriba apunta hacia el observador: el arte no sale en espejo
      expect(b.right.clone().cross(b.up).dot(b.toward)).toBeCloseTo(1, 9);
    }
  });
  it('freeFrame centra la tinta en el ancla y aplica escala y giro', () => {
    const p: FreePrint = { id: 'a', artboardId: 'ab', anchor: [0.05, 0.2, 0.1], dir: [0, 0, 1], scale: 0.5, rotation: 30 };
    const f = freeFrame(p, [0.28, 0.35], [0.1, 0, 0.6, 0.5], basisFor('front'));
    expect(f.cx).toBeCloseTo(0.05); expect(f.cy).toBeCloseTo(0.2);
    expect(f.w).toBeCloseTo(0.28 * 0.5 * 0.5); expect(f.h).toBeCloseTo(0.35 * 0.5 * 0.5);
    expect(f.angle).toBeCloseTo(-Math.PI / 6);
  });
  it('snapDir redondea la normal para reutilizar proyectores', () => {
    expect(snapDir(new THREE.Vector3(0.02, 0.1, 1).normalize())).toEqual([0, 0, 1]);
    expect(snapDir(new THREE.Vector3(-0.05, 0.98, 0.1).normalize())).toEqual([0, 1, 0]);
    const d = snapDir(new THREE.Vector3(1, 0.05, 0.95).normalize());
    expect(Math.hypot(...d)).toBeCloseTo(1, 5);
    expect(d[1]).toBe(0);
    expect(Math.atan2(d[0], d[2]) * 180 / Math.PI).toBeCloseTo(45, 5);
  });
});

describe('facingOnly', () => {
  it('quita los triángulos que no miran hacia la proyección', async () => {
    const { facingOnly } = await import('./prints');
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(18), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0]), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(12), 2));
    const out = facingOnly(g, new THREE.Vector3(0, 0, 1), 0.2);
    expect(out.attributes.position.count).toBe(3);
    expect(out.attributes.uv.count).toBe(3);
    expect(Array.from(out.attributes.normal.array as Float32Array).every((v, i) => v === [0, 0, 1][i % 3])).toBe(true);
  });
});
