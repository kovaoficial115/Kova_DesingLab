import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { DecalGeometry } from 'three/examples/jsm/geometries/DecalGeometry.js';
import { croppedMesh, decalBounds, raycastMeshes } from './decalcrop';

const sorted = (g: THREE.BufferGeometry) => {
  const p = g.attributes.position.array as ArrayLike<number>, out: string[] = [];
  for (let i = 0; i < p.length; i += 9) out.push(Array.from({ length: 9 }, (_, k) => p[i + k].toFixed(5)).join(','));
  return out.sort();
};

describe('decalcrop', () => {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.3, 96, 64));
  mesh.position.set(0.1, 0.9, -0.05);
  mesh.scale.setScalar(1.4);
  mesh.updateMatrixWorld(true);

  it('la calcomanía sobre la malla recortada es idéntica a la de la malla completa', () => {
    for (const [pos, rot, size] of [
      [new THREE.Vector3(0.1, 0.95, 0.37), new THREE.Euler(0, 0, 0), new THREE.Vector3(0.2, 0.12, 0.1)],
      [new THREE.Vector3(0.45, 1.0, 0.1), new THREE.Euler(0.2, Math.PI / 2.3, 0.7), new THREE.Vector3(0.15, 0.3, 0.2)],
    ] as const) {
      const full = new DecalGeometry(mesh, pos, rot, size);
      const part = croppedMesh(mesh, decalBounds(pos, rot, size))!;
      expect(part.geometry.attributes.position.count / 3).toBeLessThan((mesh.geometry.index!.count / 3) * 0.25);
      const cut = new DecalGeometry(part, pos, rot, size);
      expect(full.attributes.position.count).toBeGreaterThan(0);
      expect(sorted(cut)).toEqual(sorted(full));
    }
  });

  it('fuera de la prenda no devuelve nada', () => {
    expect(croppedMesh(mesh, decalBounds(new THREE.Vector3(3, 3, 3), new THREE.Euler(), new THREE.Vector3(0.1, 0.1, 0.1)))).toBeNull();
  });

  it('recalcula las cajas si la prenda se mueve', () => {
    const b = decalBounds(new THREE.Vector3(0.1, 0.9, 0.38), new THREE.Euler(), new THREE.Vector3(0.1, 0.1, 0.1));
    expect(croppedMesh(mesh, b)).not.toBeNull();
    mesh.position.x += 2; mesh.updateMatrixWorld(true);
    expect(croppedMesh(mesh, b)).toBeNull();
    mesh.position.x -= 2; mesh.updateMatrixWorld(true);
  });

  it('el rayo rápido da el mismo punto y normal que Raycaster', () => {
    const m2 = new THREE.Mesh(new THREE.TorusKnotGeometry(0.2, 0.06, 160, 24), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    m2.position.set(-0.1, 1.1, 0.2); m2.rotation.set(0.3, 0.8, 0.1); m2.updateMatrixWorld(true);
    const single = new THREE.Mesh(mesh.geometry, new THREE.MeshBasicMaterial({ side: THREE.FrontSide }));
    single.position.copy(mesh.position); single.scale.copy(mesh.scale); single.updateMatrixWorld(true);
    const rc = new THREE.Raycaster();
    let rnd = 7; const r = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647) - 0.5;
    let hits = 0;
    for (let i = 0; i < 200; i++) {
      const origin = new THREE.Vector3(r() * 2, 1 + r() * 2, 2 + r());
      const target = new THREE.Vector3(r() * 0.8, 1 + r() * 0.8, r() * 0.4);
      rc.set(origin, target.sub(origin).normalize());
      for (const set of [[m2, single], [single], [m2]]) {
        const ref = rc.intersectObjects(set, false)[0];
        const fast = raycastMeshes(set, rc.ray);
        expect(!!fast).toBe(!!ref);
        if (!ref || !fast) continue;
        hits++;
        expect(fast.object).toBe(ref.object);
        expect(fast.point.distanceTo(ref.point)).toBeLessThan(1e-6);
        const n = ref.face!.normal.clone().transformDirection(ref.object.matrixWorld);
        expect(fast.normal.dot(n)).toBeGreaterThan(0.9999);
      }
    }
    expect(hits).toBeGreaterThan(100);
  });
});
