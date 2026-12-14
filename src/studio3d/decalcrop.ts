// Recorte de la malla para las calcomanías: DecalGeometry recorre todos los triángulos de la prenda
// (40.000+) en cada fotograma del arrastre. Aquí se guardan una vez las cajas de cada triángulo en
// coordenadas de mundo y se le pasa solo lo que cae dentro de la caja de la calcomanía: el
// resultado es idéntico (lo de fuera se recortaba entero) y diez o veinte veces más rápido.

import * as THREE from 'three';

interface TriBoxes {
  /** por triángulo: minX minY minZ maxX maxY maxZ (mundo) */
  box: Float32Array;
  count: number;
  /** matriz de mundo con la que se calcularon (si cambia, se recalculan) */
  matrix: number[];
}

const cache = new WeakMap<THREE.BufferGeometry, TriBoxes>();

function triBoxes(mesh: THREE.Mesh): TriBoxes {
  mesh.updateWorldMatrix(true, false);
  const g = mesh.geometry, m = mesh.matrixWorld.elements;
  const hit = cache.get(g);
  if (hit && hit.matrix.every((v, i) => v === m[i])) return hit;
  const pos = g.attributes.position, idx = g.index;
  const count = Math.floor((idx?.count ?? pos.count) / 3);
  const box = new Float32Array(count * 6);
  const v = new THREE.Vector3();
  for (let t = 0; t < count; t++) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let k = 0; k < 3; k++) {
      v.fromBufferAttribute(pos, idx ? idx.getX(t * 3 + k) : t * 3 + k).applyMatrix4(mesh.matrixWorld);
      if (v.x < x0) x0 = v.x; if (v.x > x1) x1 = v.x;
      if (v.y < y0) y0 = v.y; if (v.y > y1) y1 = v.y;
      if (v.z < z0) z0 = v.z; if (v.z > z1) z1 = v.z;
    }
    box.set([x0, y0, z0, x1, y1, z1], t * 6);
  }
  const out = { box, count, matrix: [...m] };
  cache.set(g, out);
  return out;
}

/** Caja de mundo que contiene la caja orientada de una calcomanía (centro, giro y tamaño como DecalGeometry). */
export function decalBounds(position: THREE.Vector3, orientation: THREE.Euler, size: THREE.Vector3): THREE.Box3 {
  const m = new THREE.Matrix4().makeRotationFromEuler(orientation);
  const e = m.elements, hx = size.x / 2, hy = size.y / 2, hz = size.z / 2;
  // semiextensión de una caja girada: suma de |columnas| por la semiextensión de cada eje
  const ex = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
  const ey = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
  const ez = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;
  return new THREE.Box3(new THREE.Vector3(position.x - ex, position.y - ey, position.z - ez), new THREE.Vector3(position.x + ex, position.y + ey, position.z + ez));
}

/**
 * Malla temporal (misma matriz de mundo) con solo los triángulos cuya caja toca `bounds`, o null si
 * ninguno. Lleva posición y normal, lo único que usa DecalGeometry.
 */
export function croppedMesh(mesh: THREE.Mesh, bounds: THREE.Box3): THREE.Mesh | null {
  const tb = triBoxes(mesh), b = tb.box;
  const { min, max } = bounds;
  const pick: number[] = [];
  for (let t = 0; t < tb.count; t++) {
    const o = t * 6;
    if (b[o + 3] < min.x || b[o] > max.x || b[o + 4] < min.y || b[o + 1] > max.y || b[o + 5] < min.z || b[o + 2] > max.z) continue;
    pick.push(t);
  }
  if (!pick.length) return null;
  const g = mesh.geometry, pos = g.attributes.position, nor = g.attributes.normal, idx = g.index;
  const P = new Float32Array(pick.length * 9), N = nor ? new Float32Array(pick.length * 9) : null;
  let w = 0;
  for (const t of pick) for (let k = 0; k < 3; k++, w += 3) {
    const i = idx ? idx.getX(t * 3 + k) : t * 3 + k;
    P[w] = pos.getX(i); P[w + 1] = pos.getY(i); P[w + 2] = pos.getZ(i);
    if (N) { N[w] = nor!.getX(i); N[w + 1] = nor!.getY(i); N[w + 2] = nor!.getZ(i); }
  }
  const sub = new THREE.BufferGeometry();
  sub.setAttribute('position', new THREE.BufferAttribute(P, 3));
  if (N) sub.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  const out = new THREE.Mesh(sub);
  out.matrixWorld.copy(mesh.matrixWorld);
  out.matrixAutoUpdate = false;
  return out;
}

export interface FastHit { point: THREE.Vector3; normal: THREE.Vector3; object: THREE.Mesh; distance: number }

const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), P = new THREE.Vector3();
/**
 * Primer cruce de un rayo (mundo) con las mallas, por las dos caras. Mismo resultado que
 * Raycaster.intersectObjects, pero descarta con las cajas de los triángulos antes de calcular nada:
 * se usa en cada movimiento del ratón al arrastrar un estampado.
 */
export function raycastMeshes(meshes: THREE.Mesh[], ray: THREE.Ray): FastHit | null {
  const o = ray.origin, d = ray.direction;
  const ix = 1 / d.x, iy = 1 / d.y, iz = 1 / d.z;
  let best: FastHit | null = null;
  for (const mesh of meshes) {
    const tb = triBoxes(mesh), b = tb.box;
    const g = mesh.geometry, pos = g.attributes.position, idx = g.index, mw = mesh.matrixWorld;
    const mats = mesh.material, multi = Array.isArray(mats);
    for (let t = 0; t < tb.count; t++) {
      const k = t * 6;
      // rayo contra la caja (método de las franjas)
      let t0 = (b[k] - o.x) * ix, t1 = (b[k + 3] - o.x) * ix;
      let lo = Math.min(t0, t1), hi = Math.max(t0, t1);
      t0 = (b[k + 1] - o.y) * iy; t1 = (b[k + 4] - o.y) * iy;
      lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      t0 = (b[k + 2] - o.z) * iz; t1 = (b[k + 5] - o.z) * iz;
      lo = Math.max(lo, Math.min(t0, t1)); hi = Math.min(hi, Math.max(t0, t1));
      // NaN (rayo paralelo justo en el borde) cuenta como posible cruce
      if (hi < Math.max(0, lo) || (best && lo > best.distance)) continue;
      const i0 = idx ? idx.getX(t * 3) : t * 3, i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1, i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      A.fromBufferAttribute(pos, i0).applyMatrix4(mw); B.fromBufferAttribute(pos, i1).applyMatrix4(mw); C.fromBufferAttribute(pos, i2).applyMatrix4(mw);
      // como Raycaster: las caras traseras de un material de una sola cara no cuentan
      const side = multi ? sideAt(g, mats as THREE.Material[], t) : (mats as THREE.Material).side;
      if (side === THREE.BackSide ? !ray.intersectTriangle(C, B, A, true, P) : !ray.intersectTriangle(A, B, C, side === THREE.FrontSide, P)) continue;
      const dist = P.distanceTo(o);
      if (best && dist >= best.distance) continue;
      const n = new THREE.Vector3().subVectors(C, B).cross(new THREE.Vector3().subVectors(A, B)).normalize();
      best = { point: P.clone(), normal: n, object: mesh, distance: dist };
    }
  }
  return best;
}

function sideAt(g: THREE.BufferGeometry, mats: THREE.Material[], t: number): THREE.Side {
  const i = t * 3;
  for (const gr of g.groups) if (i >= gr.start && i < gr.start + gr.count) return mats[gr.materialIndex ?? 0]?.side ?? THREE.FrontSide;
  return THREE.DoubleSide;
}
