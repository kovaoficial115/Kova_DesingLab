// Datos del Estudio 3D que viajan dentro del .kova (sección opcional `garment3d`).
// Tipos compartidos entre el formato de archivo, el almacenamiento y el visor 3D.

export const GARMENT3D_SCHEMA = 1;

export const PRINT_ZONES = ['front', 'back', 'sleeveLeft', 'sleeveRight', 'neck'] as const;
export type PrintZoneId = (typeof PRINT_ZONES)[number];

/** Estampado aplicado a una zona: el arte sale de una mesa de trabajo del propio documento. */
export interface ZonePrint {
  artboardId: string | null;
  /** posición del centro dentro de la zona, 0..1 */
  x: number;
  y: number;
  /** 1 = tamaño físico real de la mesa sobre la prenda */
  scale: number;
  /** grados */
  rotation: number;
  /** opcionales (versiones anteriores los ignoran): oculto en el visor y los renders, bloqueado al arrastre, espejo horizontal */
  hidden?: boolean;
  locked?: boolean;
  flipX?: boolean;
}

/**
 * Estampado libre: no depende de ninguna zona. Se ancla a un punto de la superficie de la prenda
 * y se proyecta en la dirección `dir` (la que mira esa superficie), así que puede ir en el pecho,
 * la espalda, las mangas, los hombros o los costados. Coordenadas del visor: metros, con la
 * prenda ya centrada y escalada a su tamaño real (no dependen de la cámara).
 */
export interface FreePrint {
  id: string;
  artboardId: string | null;
  name?: string;
  /** punto de la tela donde va el centro de lo impreso */
  anchor: [number, number, number];
  /** dirección de proyección (unitaria, hacia quien mira la superficie) */
  dir: [number, number, number];
  /** 1 = tamaño físico real de la mesa sobre la prenda */
  scale: number;
  /** grados (positivo = horario, como en el editor 2D) */
  rotation: number;
  hidden?: boolean;
  locked?: boolean;
  flipX?: boolean;
}

export type GarmentModelRef =
  | { source: 'catalog'; id: string; version?: number }    // prenda incluida en la app
  | { source: 'asset'; hash: string; name: string; config?: Record<string, unknown> }; // GLB importado + su garment.json

export interface GarmentMaterial {
  /** tela: cotton | fleece | polyester */
  preset: string;
  roughness: number;
  normalScale: number;
  /** acabado: plain | heather | washed */
  finish?: string;
}
export interface GarmentCamera { position: [number, number, number]; target: [number, number, number]; fov: number }
export interface GarmentLighting { preset: string; background: string | null }

export interface Garment3DData {
  schema: number;
  model: GarmentModelRef;
  color: string;
  material: GarmentMaterial;
  zones: Partial<Record<PrintZoneId, ZonePrint>>;
  /** estampados libres sobre toda la prenda (opcional: versiones anteriores lo ignoran); el orden es el de apilado */
  prints?: FreePrint[];
  camera?: GarmentCamera;
  lighting?: GarmentLighting;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec3 = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(isNum);

/** Valida la sección 3D de un archivo. Devuelve null si no se puede usar (el resto del proyecto se abre igual). */
export function sanitizeGarment3D(raw: unknown): Garment3DData | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, any>;
  const m = r.model;
  let model: GarmentModelRef | null = null;
  if (m?.source === 'catalog' && typeof m.id === 'string') model = { source: 'catalog', id: m.id, ...(isNum(m.version) ? { version: m.version } : {}) };
  else if (m?.source === 'asset' && typeof m.hash === 'string' && /^[0-9a-f]{64}$/.test(m.hash)) model = { source: 'asset', hash: m.hash, name: String(m.name ?? 'Modelo'), ...(m.config && typeof m.config === 'object' && !Array.isArray(m.config) ? { config: m.config } : {}) };
  if (!model) return null;
  const zones: Garment3DData['zones'] = {};
  for (const z of PRINT_ZONES) {
    const p = r.zones?.[z];
    if (!p || typeof p !== 'object') continue;
    zones[z] = {
      artboardId: typeof p.artboardId === 'string' ? p.artboardId : null,
      // fuera de 0..1 = fuera del área de la zona (permitido: el área es una referencia, no un límite)
      x: isNum(p.x) ? Math.min(3, Math.max(-2, p.x)) : 0.5,
      y: isNum(p.y) ? Math.min(3, Math.max(-2, p.y)) : 0.5,
      scale: isNum(p.scale) && p.scale > 0 ? p.scale : 1,
      rotation: isNum(p.rotation) ? p.rotation : 0,
      ...(p.hidden === true ? { hidden: true } : {}),
      ...(p.locked === true ? { locked: true } : {}),
      ...(p.flipX === true ? { flipX: true } : {}),
    };
  }
  const prints = sanitizeFreePrints(r.prints);
  const mat = r.material ?? {};
  return {
    schema: isNum(r.schema) ? r.schema : GARMENT3D_SCHEMA,
    model,
    // #ffffff = el color propio del modelo
    color: typeof r.color === 'string' && /^#[0-9a-f]{6}$/i.test(r.color) ? r.color : '#ffffff',
    material: {
      preset: typeof mat.preset === 'string' ? mat.preset : 'cotton',
      roughness: isNum(mat.roughness) ? Math.min(1, Math.max(0, mat.roughness)) : 0.85,
      normalScale: isNum(mat.normalScale) ? Math.min(3, Math.max(0, mat.normalScale)) : 1,
      ...(typeof mat.finish === 'string' ? { finish: mat.finish } : {}),
    },
    zones,
    ...(prints.length ? { prints } : {}),
    ...(r.camera && isVec3(r.camera.position) && isVec3(r.camera.target) && isNum(r.camera.fov) ? { camera: { position: r.camera.position, target: r.camera.target, fov: r.camera.fov } } : {}),
    ...(r.lighting && typeof r.lighting.preset === 'string' ? { lighting: { preset: r.lighting.preset, background: typeof r.lighting.background === 'string' ? r.lighting.background : null } } : {}),
  };
}

export const MAX_FREE_PRINTS = 64;

/** Estampados libres válidos de un archivo (los dañados se descartan; el resto se abre igual). */
export function sanitizeFreePrints(raw: unknown): FreePrint[] {
  if (!Array.isArray(raw)) return [];
  const out: FreePrint[] = [];
  const ids = new Set<string>();
  for (const p of raw.slice(0, MAX_FREE_PRINTS)) {
    if (!p || typeof p !== 'object') continue;
    const a = p.anchor, d = p.dir;
    if (!isVec3(a) || !isVec3(d) || a.some(v => Math.abs(v) > 50)) continue;
    const len = Math.hypot(d[0], d[1], d[2]);
    if (!(len > 1e-6)) continue;
    let id = typeof p.id === 'string' && p.id && p.id.length < 64 ? p.id : `fp${out.length}`;
    while (ids.has(id)) id += '_';
    ids.add(id);
    out.push({
      id,
      artboardId: typeof p.artboardId === 'string' ? p.artboardId : null,
      ...(typeof p.name === 'string' && p.name.trim() ? { name: p.name.slice(0, 80) } : {}),
      anchor: [a[0], a[1], a[2]],
      dir: [d[0] / len, d[1] / len, d[2] / len],
      scale: isNum(p.scale) && p.scale > 0 ? Math.min(20, p.scale) : 1,
      rotation: isNum(p.rotation) ? p.rotation : 0,
      ...(p.hidden === true ? { hidden: true } : {}),
      ...(p.locked === true ? { locked: true } : {}),
      ...(p.flipX === true ? { flipX: true } : {}),
    });
  }
  return out;
}
