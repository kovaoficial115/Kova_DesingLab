// Operaciones de documento: capas, selección, transformaciones, mesas de trabajo y
// operaciones de píxeles (vía worker). Todas pasan por el historial.

import type { Adjustment, AdjustmentType, Artboard, Doc, DocState, Layer, Selection } from './types';
import { adjustRuns } from './textruns';
import {
  get, set, commit, silent, activeDoc, docState, activeLayer, selectedLayers, activeArtboard, toast, withBusy, setView, bumpRender,
} from './store';
import {
  uid, createCanvas, ctx2d, cloneCanvas, layerSize, layerMatrix, layerBounds, layerPivot, placeAtPivot, textLayout, unionRect, getImageData, canvasFromImageData,
  resampleCanvas, rectsIntersect, type Rect, pointInLayer, hexToRgb, trimCanvas, fmtUnit,
} from './util';
import { rasterLayer, groupLayer, shapeLayer, newDoc, fitIn, descendants, isEffectivelyLocked, isEffectivelyVisible, childrenOf } from './doc';
import { defaultGradient } from './paint';
import { bakedLayerCanvas, renderArtboard, renderLayerAlone, invalidateLayer, ensureProcessed, processedContent } from './render';
import { runOp } from '../engine/workerClient';
import { magicWand, colorRange } from '../engine/alpha';
import { blurFloat } from '../engine/pixels';
import { alignDeltas, distributeDeltas, hasLayout, contentBox } from '../editorial/layout';
import { collectClip, instantiateClip, type LayerClip } from './clipboard';

// ---------- documentos ----------
export function addDoc(doc: Doc, fit = true) {
  set(s => ({ docs: [...s.docs, doc], activeDocId: doc.id, screen: 'editor' }));
  if (fit) requestAnimationFrame(() => fitToScreen());
}
export function closeDoc(id: string) {
  set(s => {
    const docs = s.docs.filter(d => d.id !== id);
    const activeDocId = s.activeDocId === id ? docs[docs.length - 1]?.id ?? null : s.activeDocId;
    return { docs, activeDocId, screen: docs.length ? s.screen : 'home' };
  });
}
export function duplicateDoc() {
  const d = activeDoc();
  if (!d) return;
  const copy: Doc = { ...d, id: uid('doc'), name: d.name + ' copia', past: [], future: [], fileHandle: undefined, dirty: true, createdAt: Date.now() };
  addDoc(copy);
}
export function renameDoc(name: string) {
  const d = activeDoc();
  if (!d) return;
  set(s => ({ docs: s.docs.map(x => (x.id === d.id ? { ...x, name } : x)) }));
}

export function fitToScreen(target?: Rect) {
  const s = docState();
  const el = document.getElementById('kova-viewport');
  if (!s || !el) return;
  const r = target ?? (activeArtboard() as Rect | null) ?? unionRect(s.artboards);
  if (!r) return;
  const W = el.clientWidth, H = el.clientHeight;
  const zoom = Math.min((W - 80) / r.w, (H - 80) / r.h);
  setView({ zoom, panX: W / 2 - (r.x + r.w / 2) * zoom, panY: H / 2 - (r.y + r.h / 2) * zoom, autoFit: !target });
}
export function zoomTo(zoom: number, cx?: number, cy?: number) {
  const el = document.getElementById('kova-viewport');
  const d = activeDoc();
  if (!el || !d) return;
  const v = get().views[d.id] || { zoom: 1, panX: 0, panY: 0 };
  zoom = Math.min(64, Math.max(0.01, zoom));
  const px = cx ?? el.clientWidth / 2, py = cy ?? el.clientHeight / 2;
  const wx = (px - v.panX) / v.zoom, wy = (py - v.panY) / v.zoom;
  setView({ zoom, panX: px - wx * zoom, panY: py - wy * zoom });
}

// ---------- utilidades de estado ----------
const mapLayers = (s: DocState, fn: (l: Layer) => Layer): DocState => ({ ...s, layers: s.layers.map(fn) });

export function updateLayer(id: string, patch: Partial<Layer> | ((l: Layer) => Partial<Layer>), label = 'Modificar capa') {
  commit(label, s => mapLayers(s, l => (l.id === id ? { ...l, ...(typeof patch === 'function' ? patch(l) : patch) } : l)));
}
export function updateLayers(ids: string[], fn: (l: Layer) => Partial<Layer>, label: string) {
  commit(label, s => mapLayers(s, l => (ids.includes(l.id) ? { ...l, ...fn(l) } : l)));
}
export function selectLayers(ids: string[]) {
  silent(s => ({ ...s, selectedLayerIds: ids }));
}
export function toggleSelectLayer(id: string, additive: boolean, range = false) {
  const s = docState();
  if (!s) return;
  if (range && s.selectedLayerIds.length) {
    const order = s.layers.map(l => l.id);
    const a = order.indexOf(s.selectedLayerIds[s.selectedLayerIds.length - 1]), b = order.indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    selectLayers(order.slice(lo, hi + 1));
    return;
  }
  if (!additive) return selectLayers([id]);
  selectLayers(s.selectedLayerIds.includes(id) ? s.selectedLayerIds.filter(x => x !== id) : [...s.selectedLayerIds, id]);
}

/** Inserta capas encima de la capa activa (o arriba del todo). */
export function insertLayers(newLayers: Layer[], label = 'Nueva capa') {
  commit(label, s => {
    const act = s.layers.find(l => l.id === s.selectedLayerIds[s.selectedLayerIds.length - 1]);
    const layers = [...s.layers];
    let idx = layers.length;
    let parentId: string | null = null;
    if (act) {
      if (act.kind === 'group' && !act.collapsed) { parentId = act.id; idx = layers.length; }
      else { parentId = act.parentId; idx = layers.indexOf(act) + 1; }
    }
    const withParent = newLayers.map(l => ({ ...l, parentId: l.parentId ?? parentId }));
    layers.splice(idx, 0, ...withParent);
    return { ...s, layers, selectedLayerIds: [withParent[withParent.length - 1].id] };
  });
}

export function addImageLayer(canvas: HTMLCanvasElement, name: string, opts: { fit?: boolean; at?: { x: number; y: number } } = {}) {
  const ab = activeArtboard();
  let l = rasterLayer(canvas, name);
  if (opts.at) l = { ...l, x: opts.at.x, y: opts.at.y };
  else if (ab) l = opts.fit === false ? { ...l, x: ab.x + (ab.w - canvas.width) / 2, y: ab.y + (ab.h - canvas.height) / 2 } : fitIn(l, ab);
  insertLayers([l], 'Importar imagen');
  return l;
}

export function newEmptyLayer() {
  const ab = activeArtboard();
  if (!ab) return;
  const l = rasterLayer(createCanvas(ab.w, ab.h), nextName('Capa'), ab.x, ab.y);
  insertLayers([l]);
}
function nextName(base: string) {
  const s = docState();
  const n = (s?.layers.filter(l => l.name.startsWith(base)).length ?? 0) + 1;
  return `${base} ${n}`;
}

export function deleteSelectedLayers(label = 'Eliminar capa') {
  const s = docState();
  if (!s || !s.selectedLayerIds.length) return;
  const kill = new Set<string>();
  for (const id of s.selectedLayerIds) { kill.add(id); descendants(s.layers, id).forEach(d => kill.add(d.id)); }
  commit(label, st => {
    const layers = st.layers.filter(l => !kill.has(l.id));
    return { ...st, layers, selectedLayerIds: layers.length ? [layers[layers.length - 1].id] : [] };
  });
}

export function cloneLayerDeep(l: Layer, all: Layer[], parentId: string | null): Layer[] {
  const copy: Layer = { ...l, id: uid('ly'), name: l.name + ' copia', parentId };
  const out = [copy];
  if (l.kind === 'group') for (const c of childrenOf(all, l.id)) out.push(...cloneLayerDeep({ ...c, name: c.name.replace(/ copia$/, '') }, all, copy.id));
  return out.map(x => (x === copy ? x : { ...x, name: x.name.replace(/ copia$/, '') }));
}
export function duplicateSelectedLayers() {
  const s = docState();
  if (!s) return;
  const sel = s.layers.filter(l => s.selectedLayerIds.includes(l.id));
  if (!sel.length) return;
  commit('Duplicar capa', st => {
    const layers = [...st.layers];
    const newIds: string[] = [];
    for (const l of sel) {
      const copies = cloneLayerDeep(l, st.layers, l.parentId);
      const idx = layers.indexOf(layers.find(x => x.id === l.id)!) + 1;
      layers.splice(idx, 0, ...copies);
      newIds.push(copies[0].id);
    }
    return { ...st, layers, selectedLayerIds: newIds };
  });
}

/** Fondo degradado: una forma editable del tamaño de la mesa, debajo de todo lo demás. */
export function addGradientBackground(abId: string) {
  const s = docState();
  const ab = s?.artboards.find(a => a.id === abId);
  if (!s || !ab) return;
  const l: Layer = {
    ...shapeLayer({ shape: 'rect', w: ab.w, h: ab.h, fill: get().fg, stroke: null, strokeWidth: 0, radius: 0, fillGradient: { ...defaultGradient(get().fg, get().bg), x1: 0.5, y1: 0, x2: 0.5, y2: 1 } }, ab.x, ab.y),
    name: 'Fondo degradado',
  };
  commit('Fondo degradado', st => ({ ...st, layers: [l, ...st.layers], selectedLayerIds: [l.id] }));
  set({ gradientEdit: { layerId: l.id, target: 'fill' } });
}

// ---------- portapapeles de objetos ----------
/** Selección actual como portapapeles de objetos editables (sin rasterizar). */
export function clipFromSelection(): LayerClip | null {
  const s = docState();
  return s ? collectClip(s.layers, s.selectedLayerIds, c => cloneCanvas(c)) : null;
}
/**
 * Inserta un portapapeles de objetos: encima de la capa seleccionada más alta (en su mismo grupo)
 * o arriba del todo. Si los objetos quedan dentro de la mesa activa se desplazan `offset` px; si
 * vienen de otra mesa u otro documento se centran en la mesa activa. Selecciona lo pegado.
 */
export function pasteClip(clip: LayerClip, offset: number, label = 'Pegar'): string[] {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab || !clip.layers.length) return [];
  const b = unionRect(clip.layers.filter(l => l.kind !== 'group').map(layerBounds));
  let dx = offset, dy = offset;
  if (b) {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const inside = cx >= ab.x && cx <= ab.x + ab.w && cy >= ab.y && cy <= ab.y + ab.h;
    if (!inside) { dx = Math.round(ab.x + ab.w / 2 - cx); dy = Math.round(ab.y + ab.h / 2 - cy); }
  }
  let roots: string[] = [];
  commit(label, st => {
    const selIdx = st.layers.map((l, i) => (st.selectedLayerIds.includes(l.id) ? i : -1)).filter(i => i >= 0);
    const top = selIdx.length ? st.layers[Math.max(...selIdx)] : null;
    const parentId = top ? top.parentId : null;
    const at = top ? st.layers.indexOf(top) + 1 : st.layers.length;
    const made = instantiateClip(clip, { dx, dy, parentId, newId: () => uid('ly'), existingIds: new Set(st.layers.map(l => l.id)), cloneCanvas: c => cloneCanvas(c) });
    roots = made.roots;
    const layers = [...st.layers];
    layers.splice(at, 0, ...made.layers);
    return { ...st, layers, selectedLayerIds: made.roots };
  });
  return roots;
}
/** Duplica la selección (capas, grupos, máscaras y efectos) desplazada ligeramente. */
export function duplicateWithOffset(offset: number) {
  const clip = clipFromSelection();
  if (!clip) return;
  pasteClip(clip, offset, clip.roots.length > 1 ? `Duplicar ${clip.roots.length} objetos` : 'Duplicar');
}

export function groupSelected() {
  const s = docState();
  if (!s || !s.selectedLayerIds.length) return;
  const sel = s.layers.filter(l => s.selectedLayerIds.includes(l.id));
  const top = sel[sel.length - 1];
  const g = { ...groupLayer(nextName('Grupo')), parentId: top.parentId };
  commit('Agrupar capas', st => {
    const layers = st.layers.map(l => (s.selectedLayerIds.includes(l.id) ? { ...l, parentId: g.id } : l));
    const idx = layers.findIndex(l => l.id === top.id) + 1;
    layers.splice(idx, 0, g);
    return { ...st, layers, selectedLayerIds: [g.id] };
  });
}
export function ungroupSelected() {
  const l = activeLayer();
  if (!l || l.kind !== 'group') return;
  commit('Desagrupar', st => ({
    ...st,
    layers: st.layers.filter(x => x.id !== l.id).map(x => (x.parentId === l.id ? { ...x, parentId: l.parentId } : x)),
    selectedLayerIds: st.layers.filter(x => x.parentId === l.id).map(x => x.id),
  }));
}

/** Mueve una capa respecto a otra en el árbol. */
export function moveLayer(id: string, targetId: string, pos: 'above' | 'below' | 'inside') {
  if (id === targetId) return;
  const s = docState();
  if (!s) return;
  if (descendants(s.layers, id).some(d => d.id === targetId)) return;
  commit('Reordenar capas', st => {
    const layers = [...st.layers];
    const from = layers.findIndex(l => l.id === id);
    const [l] = layers.splice(from, 1);
    const target = layers.find(x => x.id === targetId)!;
    const ti = layers.indexOf(target);
    if (pos === 'inside') layers.push({ ...l, parentId: target.id, clip: false });
    else layers.splice(pos === 'above' ? ti + 1 : ti, 0, { ...l, parentId: target.parentId });
    return { ...st, layers };
  });
}
/** Sube/baja la capa activa dentro de sus hermanas. */
export function nudgeLayerOrder(dir: 1 | -1 | 'top' | 'bottom') {
  const l = activeLayer();
  const s = docState();
  if (!l || !s) return;
  const sibs = childrenOf(s.layers, l.parentId);
  const i = sibs.findIndex(x => x.id === l.id);
  let t: Layer | undefined;
  if (dir === 'top') t = sibs[sibs.length - 1];
  else if (dir === 'bottom') t = sibs[0];
  else t = sibs[i + dir];
  if (!t || t.id === l.id) return;
  moveLayer(l.id, t.id, dir === 1 || dir === 'top' ? 'above' : 'below');
}

export function toggleClip() {
  const ls = selectedLayers();
  if (!ls.length) return;
  updateLayers(ls.map(l => l.id), l => ({ clip: !l.clip }), 'Máscara de recorte');
}

// ---------- rasterizar / combinar ----------
/** Convierte la capa en raster con ajustes y máscara horneados, a la escala actual. */
export async function rasterizeLayer(id: string, opts: { bakeScale?: boolean } = {}) {
  const s = docState();
  const l = s?.layers.find(x => x.id === id);
  if (!s || !l || l.kind === 'group') return null;
  if (l.kind === 'adjust') { toast('Una capa de ajuste no tiene píxeles: combínala hacia abajo para aplicarla', 'warn'); return null; }
  const baked = await bakedLayerCanvas(l);
  if (!baked) return null;
  const { w, h } = layerSize(l);
  let canvas = cloneCanvas(baked, w, h);
  let patch: Partial<Layer> = {};
  if (opts.bakeScale || l.kind === 'vector') {
    const nw = Math.max(1, Math.round(w * Math.abs(l.scaleX))), nh = Math.max(1, Math.round(h * Math.abs(l.scaleY)));
    // vector o contenido ya procesado a más resolución (desgaste en texto ampliado): se reduce desde ahí
    canvas = l.kind === 'vector' || baked.width > w * 1.01 ? cloneCanvas(baked, nw, nh) : resampleCanvas(canvas, nw, nh);
    patch = { scaleX: Math.sign(l.scaleX), scaleY: Math.sign(l.scaleY) };
  }
  const next: Partial<Layer> = {
    ...patch, kind: 'raster', canvas, origin: canvas, adjustments: [], mask: null, text: undefined, shape: undefined, vector: undefined,
  };
  invalidateLayer(id);
  updateLayer(id, next, 'Rasterizar capa');
  return canvas;
}

async function flattenToLayer(state: DocState, ids: Set<string>, name: string): Promise<Layer | null> {
  const ls = state.layers.filter(l => ids.has(l.id) && l.kind !== 'group' && isEffectivelyVisible(state.layers, l));
  // las capas de ajuste ocupan toda su mesa: la caja de la capa combinada sale de las demás
  const b = unionRect(ls.filter(l => l.kind !== 'adjust').map(layerBounds)) ?? unionRect(ls.map(layerBounds));
  if (!b) return null;
  const x = Math.floor(b.x), y = Math.floor(b.y);
  const ab: Artboard = { id: 'tmp', name: '', x, y, w: Math.ceil(b.x + b.w) - x, h: Math.ceil(b.y + b.h) - y, dpi: 300, background: null, margin: 0 };
  const canvas = await renderArtboard(state, ab, 1, { only: ids });
  return rasterLayer(canvas, name, x, y);
}

export async function mergeDown() {
  const s = docState();
  const l = activeLayer();
  if (!s || !l) return;
  const sibs = childrenOf(s.layers, l.parentId);
  const below = sibs[sibs.findIndex(x => x.id === l.id) - 1];
  if (!below) return toast('No hay capa inferior para combinar', 'warn');
  const ids = new Set([l.id, below.id, ...descendants(s.layers, l.id).map(x => x.id), ...descendants(s.layers, below.id).map(x => x.id)]);
  const merged = await flattenToLayer(s, ids, below.name);
  if (!merged) return;
  commit('Combinar hacia abajo', st => {
    const layers = st.layers.filter(x => !ids.has(x.id) || x.id === below.id).map(x => (x.id === below.id ? { ...merged, id: below.id, parentId: below.parentId } : x));
    return { ...st, layers, selectedLayerIds: [below.id] };
  });
}
export async function mergeSelected() {
  const s = docState();
  if (!s || s.selectedLayerIds.length < 2) return mergeDown();
  const ids = new Set<string>();
  s.selectedLayerIds.forEach(id => { ids.add(id); descendants(s.layers, id).forEach(d => ids.add(d.id)); });
  const merged = await flattenToLayer(s, ids, 'Combinada');
  if (!merged) return;
  const topId = s.layers.filter(l => ids.has(l.id)).pop()!.id;
  commit('Combinar capas', st => {
    const layers: Layer[] = [];
    for (const x of st.layers) {
      if (x.id === topId) layers.push({ ...merged, parentId: x.parentId });
      else if (!ids.has(x.id)) layers.push(x);
    }
    return { ...st, layers, selectedLayerIds: [merged.id] };
  });
}
export async function flattenImage() {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  if (s.artboards.length <= 1) {
    const canvas = await renderArtboard(s, ab, 1, { background: false });
    const l = rasterLayer(canvas, 'Fondo', ab.x, ab.y);
    commit('Acoplar imagen', st => ({ ...st, layers: [l], selectedLayerIds: [l.id] }));
    return;
  }
  // con varias mesas solo se acopla lo que está sobre la activa: el resto de mesas no se toca
  const hit = (l: Layer) => { const b = layerBounds(l); return b.x < ab.x + ab.w && b.x + b.w > ab.x && b.y < ab.y + ab.h && b.y + b.h > ab.y; };
  const ids = new Set<string>();
  for (const l of s.layers.filter(x => !x.parentId && hit(x))) { ids.add(l.id); descendants(s.layers, l.id).forEach(d => ids.add(d.id)); }
  if (!ids.size) return toast('No hay capas en esta mesa', 'warn');
  const canvas = await renderArtboard(s, ab, 1, { background: false, only: ids });
  const l = rasterLayer(canvas, 'Fondo', ab.x, ab.y);
  commit('Acoplar imagen', st => {
    const first = st.layers.findIndex(x => ids.has(x.id));
    const rest = st.layers.filter(x => !ids.has(x.id));
    const at = st.layers.slice(0, first).filter(x => !ids.has(x.id)).length;
    return { ...st, layers: [...rest.slice(0, at), l, ...rest.slice(at)], selectedLayerIds: [l.id] };
  });
}

// ---------- ajustes no destructivos ----------
export const adjustmentDefaults: Record<AdjustmentType, { label: string; params: any }> = {
  brightnessContrast: { label: 'Brillo/Contraste', params: { brightness: 0, contrast: 0 } },
  hueSaturation: { label: 'Tono/Saturación', params: { hue: 0, saturation: 0, lightness: 0, colorize: false } },
  colorize: { label: 'Colorear', params: { color: '#d21625', mode: 'tint', amount: 100 } },
  gradientMap: { label: 'Mapa de degradado', params: { dark: '#1b1464', light: '#ffd23f', amount: 100 } },
  exposure: { label: 'Exposición', params: { exposure: 0, offset: 0, gamma: 1 } },
  levels: { label: 'Niveles', params: { inBlack: 0, inWhite: 255, gamma: 1, outBlack: 0, outWhite: 255, channel: 'rgb' } },
  curves: { label: 'Curvas', params: { rgb: [[0, 0], [64, 64], [192, 192], [255, 255]] } },
  vibrance: { label: 'Intensidad', params: { vibrance: 0, saturation: 0 } },
  blackWhite: { label: 'Blanco y negro', params: { r: 0.299, g: 0.587, b: 0.114 } },
  invert: { label: 'Invertir', params: {} },
  threshold: { label: 'Umbral', params: { level: 128 } },
  posterize: { label: 'Posterizar', params: { levels: 4 } },
  blur: { label: 'Desenfoque gaussiano', params: { radius: 4 } },
  sharpen: { label: 'Enfocar (máscara de enfoque)', params: { amount: 80, radius: 2, threshold: 2 } },
  denoise: { label: 'Reducir ruido', params: { radius: 1, strength: 100 } },
};

async function ensureEditableForAdjust(l: Layer): Promise<Layer | null> {
  if (l.kind === 'group') { toast('Selecciona una capa (no un grupo) para aplicar ajustes', 'warn'); return null; }
  return l;
}
export async function addAdjustment(type: AdjustmentType) {
  const l = activeLayer();
  if (!l) return toast('Selecciona una capa', 'warn');
  if (!(await ensureEditableForAdjust(l))) return;
  const adj: Adjustment = { id: uid('adj'), type, enabled: true, params: structuredClone(adjustmentDefaults[type].params) };
  updateLayer(l.id, x => ({ adjustments: [...x.adjustments, adj] }), adjustmentDefaults[type].label);
  set(s => ({ panels: s.panels.map(p => (p.id === 'adjustments' ? { ...p, visible: true, collapsed: false } : p)) }));
  return adj;
}
export function updateAdjustment(layerId: string, adjId: string, params: any, isLive = false) {
  const fn = (s: DocState) => mapLayers(s, l => (l.id === layerId ? { ...l, adjustments: l.adjustments.map(a => (a.id === adjId ? { ...a, params: { ...a.params, ...params } } : a)) } : l));
  if (isLive) import('./store').then(m => m.live(fn));
  else commit('Editar ajuste', fn);
}
export function toggleAdjustment(layerId: string, adjId: string) {
  updateLayer(layerId, l => ({ adjustments: l.adjustments.map(a => (a.id === adjId ? { ...a, enabled: !a.enabled } : a)) }), 'Activar/desactivar ajuste');
}
export function removeAdjustment(layerId: string, adjId: string) {
  updateLayer(layerId, l => ({ adjustments: l.adjustments.filter(a => a.id !== adjId) }), 'Eliminar ajuste');
}
export async function applyAdjustments() {
  const l = activeLayer();
  if (!l) return;
  await withBusy('Aplicando ajustes…', async () => { await rasterizeLayer(l.id); });
}

// ---------- operaciones de píxeles con selección ----------
/** Selección proyectada al espacio local de una capa (alpha = seleccionado). */
export function selectionInLayer(sel: Selection, l: Layer): HTMLCanvasElement {
  const { w, h } = layerSize(l);
  const c = createCanvas(w, h);
  const g = ctx2d(c);
  const inv = layerMatrix(l).inverse();
  g.setTransform(inv.a, inv.b, inv.c, inv.d, inv.e, inv.f);
  g.drawImage(sel.canvas, sel.x, sel.y);
  return c;
}

/** Asegura que la capa sea raster editable (rasteriza texto/forma/vector). */
export async function ensureRaster(l: Layer): Promise<Layer | null> {
  if (isEffectivelyLocked(docState()!.layers, l)) { toast('La capa está bloqueada', 'warn'); return null; }
  if (l.kind === 'group') { toast('Selecciona una capa de píxeles', 'warn'); return null; }
  if (l.kind === 'adjust') { toast('Las capas de ajuste no tienen píxeles: pinta en su máscara', 'warn'); return null; }
  if (l.kind !== 'raster') {
    toast('Capa rasterizada para editar sus píxeles', 'info');
    await rasterizeLayer(l.id);
    return docState()!.layers.find(x => x.id === l.id) ?? null;
  }
  return l;
}

export function blendBySelection(orig: ImageData, result: ImageData, selMask: HTMLCanvasElement) {
  const sm = getImageData(selMask).data;
  const o = orig.data, r = result.data;
  for (let i = 0; i < o.length; i += 4) {
    const t = sm[i + 3] / 255;
    if (t >= 1) continue;
    for (let c = 0; c < 4; c++) r[i + c] = o[i + c] + (r[i + c] - o[i + c]) * t;
  }
  return result;
}

/** Ejecuta una operación del worker sobre la capa activa (respetando la selección). */
export async function applyPixelOp(op: string, params: any, label: string, layerId?: string) {
  const s = docState();
  let l = layerId ? s?.layers.find(x => x.id === layerId) ?? null : activeLayer();
  if (!s || !l) { toast('Selecciona una capa', 'warn'); return; }
  l = await ensureRaster(l);
  if (!l) return;
  await withBusy(label + '…', async () => {
    const img = getImageData(l!.canvas!);
    const { image } = await runOp(op, img, params);
    if (!image) return;
    const sel = docState()!.selection;
    const out = sel ? blendBySelection(img, image, selectionInLayer(sel, l!)) : image;
    const canvas = canvasFromImageData(out);
    updateLayer(l!.id, { canvas }, label);
  });
}

/** Reemplaza el canvas de una capa raster con historial. */
export function setLayerCanvas(id: string, canvas: HTMLCanvasElement, label: string, extra: Partial<Layer> = {}) {
  updateLayer(id, { canvas, ...extra }, label);
}

// ---------- selección ----------
export function selectionBoundsRect(): Rect | null {
  const sel = docState()?.selection;
  return sel ? { x: sel.x, y: sel.y, w: sel.canvas.width, h: sel.canvas.height } : null;
}

export function combineSelection(a: Selection | null, b: Selection, mode: 'new' | 'add' | 'subtract' | 'intersect'): Selection | null {
  if (mode === 'new' || !a) return mode === 'subtract' ? a : b;
  const r = mode === 'intersect'
    ? { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), w: 0, h: 0 }
    : unionRect([{ x: a.x, y: a.y, w: a.canvas.width, h: a.canvas.height }, { x: b.x, y: b.y, w: b.canvas.width, h: b.canvas.height }])!;
  if (mode === 'intersect') {
    r.w = Math.min(a.x + a.canvas.width, b.x + b.canvas.width) - r.x;
    r.h = Math.min(a.y + a.canvas.height, b.y + b.canvas.height) - r.y;
    if (r.w <= 0 || r.h <= 0) return null;
  }
  const c = createCanvas(r.w, r.h);
  const g = ctx2d(c);
  g.drawImage(a.canvas, a.x - r.x, a.y - r.y);
  g.globalCompositeOperation = mode === 'add' ? 'source-over' : mode === 'subtract' ? 'destination-out' : 'destination-in';
  g.drawImage(b.canvas, b.x - r.x, b.y - r.y);
  return { x: r.x, y: r.y, canvas: c, shape: null };
}

export function featherCanvas(c: HTMLCanvasElement, radius: number) {
  if (radius <= 0) return c;
  const pad = Math.ceil(radius * 2);
  const out = createCanvas(c.width + pad * 2, c.height + pad * 2);
  ctx2d(out).drawImage(c, pad, pad);
  const img = getImageData(out);
  const a = new Float32Array(out.width * out.height);
  for (let j = 0; j < a.length; j++) a[j] = img.data[j * 4 + 3];
  blurFloat(a, out.width, out.height, radius);
  for (let j = 0; j < a.length; j++) { img.data[j * 4] = img.data[j * 4 + 1] = img.data[j * 4 + 2] = 255; img.data[j * 4 + 3] = a[j]; }
  ctx2d(out).putImageData(img, 0, 0);
  return { canvas: out, pad };
}

export function setSelection(sel: Selection | null, label = 'Selección', mode = get().opts.selMode) {
  let next = sel;
  const feather = get().opts.feather;
  if (sel && feather > 0) {
    const f = featherCanvas(sel.canvas, feather) as { canvas: HTMLCanvasElement; pad: number };
    next = { x: sel.x - f.pad, y: sel.y - f.pad, canvas: f.canvas, shape: null };
  }
  commit(label, s => ({ ...s, selection: next ? combineSelection(s.selection, next, mode) : null }));
}

export function shapeSelection(type: 'rect' | 'ellipse', r: Rect): Selection {
  const x = Math.round(r.x), y = Math.round(r.y), w = Math.max(1, Math.round(r.w)), h = Math.max(1, Math.round(r.h));
  const c = createCanvas(w, h);
  const g = ctx2d(c);
  g.fillStyle = '#fff';
  if (type === 'rect') g.fillRect(0, 0, w, h);
  else { g.beginPath(); g.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); g.fill(); }
  return { x, y, canvas: c, shape: { type, x, y, w, h } };
}
export function polygonSelection(pts: { x: number; y: number }[]): Selection | null {
  if (pts.length < 3) return null;
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const x = Math.floor(Math.min(...xs)), y = Math.floor(Math.min(...ys));
  const w = Math.ceil(Math.max(...xs)) - x, h = Math.ceil(Math.max(...ys)) - y;
  if (w < 1 || h < 1) return null;
  const c = createCanvas(w, h);
  const g = ctx2d(c);
  g.fillStyle = '#fff';
  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(p.x - x, p.y - y) : g.moveTo(p.x - x, p.y - y)));
  g.closePath();
  g.fill();
  return { x, y, canvas: c, shape: null };
}

export function selectAll() {
  const ab = activeArtboard();
  if (ab) setSelection(shapeSelection('rect', ab), 'Seleccionar todo', 'new');
}
export function deselect() {
  if (docState()?.selection) commit('Deseleccionar', s => ({ ...s, selection: null }));
}
export function invertSelection() {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  const full = shapeSelection('rect', unionRect([ab, ...(s.selection ? [selectionBoundsRect()!] : [])])!);
  if (!s.selection) return setSelection(full, 'Invertir selección', 'new');
  const g = ctx2d(full.canvas);
  g.globalCompositeOperation = 'destination-out';
  g.drawImage(s.selection.canvas, s.selection.x - full.x, s.selection.y - full.y);
  commit('Invertir selección', st => ({ ...st, selection: { ...full, shape: null } }));
}
export function modifySelection(kind: 'feather' | 'expand' | 'contract' | 'smooth', amount: number) {
  const s = docState();
  if (!s?.selection) return toast('No hay selección activa', 'warn');
  const sel = s.selection;
  const pad = Math.ceil(amount * 2) + 2;
  const c = createCanvas(sel.canvas.width + pad * 2, sel.canvas.height + pad * 2);
  ctx2d(c).drawImage(sel.canvas, pad, pad);
  const img = getImageData(c);
  const op = kind === 'feather' ? 'feather' : kind === 'smooth' ? 'refine' : 'morph';
  const params = kind === 'feather' ? { r: amount } : kind === 'smooth'
    ? { smooth: amount, contract: 0, feather: 0, cleanLow: 0, cleanHigh: 255, decontaminate: false, matte: [0, 0, 0] }
    : { r: kind === 'expand' ? amount : -amount };
  return withBusy('Modificando selección…', async () => {
    const { image } = await runOp(op, img, params);
    const out = canvasFromImageData(image!);
    commit('Modificar selección', st => ({ ...st, selection: { x: sel.x - pad, y: sel.y - pad, canvas: out, shape: null } }));
  });
}

/** Varita mágica: devuelve la máscara en coordenadas de mundo. */
/** Refinar borde (cabello): ajusta el borde de la selección a los bordes de la imagen con un
 *  filtro guiado por lo que se ve (todas las capas visibles). */
export async function refineSelectionEdges(radius: number, contrast: number) {
  const s = docState();
  const ab = activeArtboard();
  const sel = s?.selection;
  if (!s || !ab || !sel) return toast('No hay selección', 'warn');
  await withBusy('Refinando el borde…', async () => {
    const x0 = sel.x, y0 = sel.y, w = sel.canvas.width, h = sel.canvas.height;
    const guide = await renderArtboard(s, { ...ab, x: x0, y: y0, w, h }, 1, { background: true });
    const img = getImageData(guide);
    const sd = getImageData(sel.canvas).data;
    for (let i = 3; i < sd.length; i += 4) img.data[i] = sd[i];
    const r = await runOp('guided', img, { r: radius, eps: 0.0005, contrast });
    const out = r.image!;
    for (let i = 0; i < out.data.length; i += 4) out.data[i] = out.data[i + 1] = out.data[i + 2] = 255;
    setSelection({ x: x0, y: y0, canvas: canvasFromImageData(out), shape: null }, 'Refinar borde', 'new');
  });
}

/** Sujeto rápido sin IA: segmentación aproximada (el fondo es lo que toca los bordes). */
export async function quickSubjectSelection() {
  const l = activeLayer();
  if (!l || l.kind === 'group' || l.kind === 'adjust') return toast('Selecciona la capa de la foto', 'warn');
  await withBusy('Buscando el sujeto…', async () => {
    const baked = await bakedLayerCanvas(l);
    if (!baked) return;
    const { w, h } = layerSize(l);
    const k = Math.min(1, 420 / Math.max(w, h));
    const small = cloneCanvas(baked, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
    const r = await runOp('quickSubject', getImageData(small), {});
    if (!r.result) { toast('No se distingue un sujeto del fondo: prueba Seleccionar sujeto (IA) o selecciona a mano', 'warn', 6000); return; }
    const m = r.image!;
    for (let i = 0; i < m.data.length; i += 4) m.data[i] = m.data[i + 1] = m.data[i + 2] = 255;
    const local = cloneCanvas(canvasFromImageData(m), Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
    setSelection(localMaskToWorld(local, l), 'Sujeto rápido', 'new');
    toast('Selección aproximada (sin IA): revísala con la Máscara rápida (Q) o Refinar borde', 'info', 7000);
  });
}

export async function wandSelect(wx: number, wy: number) {
  const s = docState();
  const ab = activeArtboard();
  const { wandTolerance, wandContiguous, wandSampleAll } = get().opts;
  if (!s || !ab) return;
  const l = activeLayer();
  if (wandSampleAll || !l || l.kind === 'group') {
    const comp = await renderArtboard(s, ab, 1, { background: false });
    const mask = magicWand(getImageData(comp), wx - ab.x, wy - ab.y, { tolerance: wandTolerance, contiguous: wandContiguous, useAlpha: true });
    setSelection({ x: ab.x, y: ab.y, canvas: maskCanvas(mask, ab.w, ab.h), shape: null }, 'Varita mágica');
    return;
  }
  const src = processedContent(l);
  if (!src) return;
  const p = layerMatrix(l).inverse().transformPoint(new DOMPoint(wx, wy));
  const local = maskCanvas(magicWand(getImageData(src), p.x, p.y, { tolerance: wandTolerance, contiguous: wandContiguous, useAlpha: true }), src.width, src.height);
  setSelection(localMaskToWorld(local, l), 'Varita mágica');
}
export function selectColorRange(color: string, fuzz: number) {
  const s = docState();
  const l = activeLayer();
  if (!s || !l) return;
  const src = processedContent(l);
  if (!src) return;
  const mask = colorRange(getImageData(src), hexToRgb(color), fuzz);
  setSelection(localMaskToWorld(maskCanvas(mask, src.width, src.height), l), 'Gama de colores', 'new');
}
/** Selecciona el contenido opaco de una capa (Ctrl+clic en la miniatura). */
export function selectLayerAlpha(id: string) {
  const l = docState()?.layers.find(x => x.id === id);
  if (!l) return;
  const src = processedContent(l);
  if (!src) return;
  setSelection(localMaskToWorld(src, l), 'Cargar selección', 'new');
}
export function maskCanvas(mask: Uint8ClampedArray, w: number, h: number) {
  const img = new ImageData(w, h);
  for (let j = 0; j < mask.length; j++) { img.data[j * 4] = img.data[j * 4 + 1] = img.data[j * 4 + 2] = 255; img.data[j * 4 + 3] = mask[j]; }
  return canvasFromImageData(img);
}
export function localMaskToWorld(local: HTMLCanvasElement, l: Layer): Selection {
  const b = layerBounds(l);
  const x = Math.floor(b.x), y = Math.floor(b.y);
  const c = createCanvas(Math.ceil(b.x + b.w) - x, Math.ceil(b.y + b.h) - y);
  const g = ctx2d(c);
  const m = new DOMMatrix().translateSelf(-x, -y).multiply(layerMatrix(l));
  g.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
  const { w, h } = layerSize(l);
  g.drawImage(local, 0, 0, w, h);
  return { x, y, canvas: c, shape: null };
}

export async function deleteSelectionPixels() {
  const s = docState();
  const l = activeLayer();
  if (!s?.selection) return deleteSelectedLayers();
  if (!l) return;
  const r = await ensureRaster(l);
  if (!r) return;
  const c = cloneCanvas(r.canvas!);
  const g = ctx2d(c);
  g.globalCompositeOperation = 'destination-out';
  g.drawImage(selectionInLayer(docState()!.selection!, r), 0, 0);
  setLayerCanvas(r.id, c, 'Borrar selección');
}
export async function fillSelection(color: string) {
  const s = docState();
  const l = activeLayer();
  if (!s || !l) return;
  const r = await ensureRaster(l);
  if (!r) return;
  const c = cloneCanvas(r.canvas!);
  const g = ctx2d(c);
  if (s.selection) {
    const m = selectionInLayer(s.selection, r);
    const tmp = createCanvas(c.width, c.height);
    const tg = ctx2d(tmp);
    tg.fillStyle = color; tg.fillRect(0, 0, c.width, c.height);
    tg.globalCompositeOperation = 'destination-in';
    tg.drawImage(m, 0, 0);
    g.drawImage(tmp, 0, 0);
  } else { g.fillStyle = color; g.fillRect(0, 0, c.width, c.height); }
  setLayerCanvas(r.id, c, 'Rellenar');
}

/** Copia los píxeles seleccionados (o la capa) como canvas en coordenadas de mundo. */
export async function copySelection(merged = false): Promise<{ canvas: HTMLCanvasElement; x: number; y: number } | null> {
  const s = docState();
  if (!s) return null;
  const l = activeLayer();
  const sel = s.selection;
  if (merged || !l) {
    const ab = activeArtboard()!;
    const r = sel ? selectionBoundsRect()! : ab;
    const tmp: Artboard = { ...ab, x: Math.floor(r.x), y: Math.floor(r.y), w: Math.ceil(r.w), h: Math.ceil(r.h), background: null };
    const c = await renderArtboard(s, tmp, 1, { background: false });
    if (sel) { const g = ctx2d(c); g.globalCompositeOperation = 'destination-in'; g.drawImage(sel.canvas, sel.x - tmp.x, sel.y - tmp.y); }
    return { canvas: c, x: tmp.x, y: tmp.y };
  }
  const { canvas, bounds } = await renderLayerAlone(s, l, 1);
  if (sel) {
    const g = ctx2d(canvas);
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(sel.canvas, sel.x - bounds.x, sel.y - bounds.y);
    // recortar al área seleccionada
    const ix = Math.max(sel.x, bounds.x), iy = Math.max(sel.y, bounds.y);
    const iw = Math.min(sel.x + sel.canvas.width, bounds.x + bounds.w) - ix, ih = Math.min(sel.y + sel.canvas.height, bounds.y + bounds.h) - iy;
    if (iw < 1 || ih < 1) return null;
    const out = createCanvas(iw, ih);
    ctx2d(out).drawImage(canvas, bounds.x - ix, bounds.y - iy);
    return { canvas: out, x: ix, y: iy };
  }
  return { canvas, x: bounds.x, y: bounds.y };
}

export async function layerViaCopy(cut = false) {
  const s = docState();
  const l = activeLayer();
  if (!s || !l) return;
  const data = await copySelection();
  if (!data) return;
  if (cut && s.selection) await deleteSelectionPixels();
  insertLayers([rasterLayer(data.canvas, l.name + (cut ? ' cortada' : ' copia'), data.x, data.y)], cut ? 'Capa vía cortar' : 'Capa vía copiar');
}

/** Máscara (en el espacio de la capa) a partir de una selección: blanco = visible. */
export function maskFromSelection(l: Layer, sel: Selection | null, hideSelected = false) {
  const { w, h } = layerSize(l);
  const mask = createCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
  const g = ctx2d(mask);
  if (sel) {
    const m = selectionInLayer(sel, l);
    g.fillStyle = hideSelected ? '#fff' : '#000';
    g.fillRect(0, 0, mask.width, mask.height);
    const tint = createCanvas(mask.width, mask.height);
    const tg = ctx2d(tint);
    tg.fillStyle = hideSelected ? '#000' : '#fff';
    tg.fillRect(0, 0, mask.width, mask.height);
    tg.globalCompositeOperation = 'destination-in';
    tg.drawImage(m, 0, 0);
    g.drawImage(tint, 0, 0);
  } else { g.fillStyle = '#fff'; g.fillRect(0, 0, mask.width, mask.height); }
  return mask;
}
export async function selectionToMask(hideSelected = false) {
  const s = docState();
  const l = activeLayer();
  if (!s || !l || l.kind === 'group') return toast('Selecciona una capa', 'warn');
  const mask = maskFromSelection(l, s.selection, hideSelected);
  commit('Añadir máscara de capa', st => ({ ...mapLayers(st, x => (x.id === l.id ? { ...x, mask, maskEnabled: true } : x)), selection: null }));
}
export async function applyMask() {
  const l = activeLayer();
  if (!l?.mask) return;
  await rasterizeLayer(l.id);
}

// ---------- transformaciones ----------
export function flipLayers(axis: 'h' | 'v') {
  const ls = selectedLayers().filter(l => !l.locked && l.kind !== 'group');
  updateLayers(ls.map(l => l.id), l => (axis === 'h' ? { scaleX: -l.scaleX } : { scaleY: -l.scaleY }), axis === 'h' ? 'Voltear horizontal' : 'Voltear vertical');
}
export function rotateLayers(deg: number) {
  const ls = selectedLayers().filter(l => !l.locked && l.kind !== 'group');
  updateLayers(ls.map(l => l.id), l => ({ rotation: ((l.rotation + deg) % 360 + 540) % 360 - 180 }), 'Rotar');
}
export function nudge(dx: number, dy: number) {
  const s = docState();
  if (!s) return;
  const ids = new Set<string>();
  for (const id of s.selectedLayerIds) { ids.add(id); descendants(s.layers, id).forEach(d => ids.add(d.id)); }
  const ls = s.layers.filter(l => ids.has(l.id) && !l.locked);
  updateLayers(ls.map(l => l.id), l => ({ x: l.x + dx, y: l.y + dy }), 'Mover');
}

export type AlignKind = 'left' | 'hcenter' | 'right' | 'top' | 'vcenter' | 'bottom';
export type AlignTarget = 'selection' | 'artboard' | 'margins' | 'key';

/**
 * Unidades que se alinean o distribuyen: cada capa seleccionada, y cada grupo seleccionado como un
 * bloque (con sus capas dentro). Lo que ya está dentro de un grupo seleccionado no cuenta aparte.
 */
function arrangeUnits(s: DocState) {
  const sel = new Set(s.selectedLayerIds);
  const byId = new Map(s.layers.map(l => [l.id, l]));
  const insideSelected = (l: Layer) => { for (let p = l.parentId ? byId.get(l.parentId) : undefined; p; p = p.parentId ? byId.get(p.parentId) : undefined) if (sel.has(p.id)) return true; return false; };
  const out: { id: string; members: Layer[]; box: Rect }[] = [];
  for (const id of s.selectedLayerIds) {
    const l = byId.get(id);
    if (!l || l.locked || insideSelected(l)) continue;
    const members = (l.kind === 'group' ? descendants(s.layers, l.id) : [l]).filter(x => x.kind !== 'group' && !x.locked);
    const box = unionRect(members.map(layerBounds).filter(b => b.w > 0 || b.h > 0));
    if (members.length && box) out.push({ id, members, box });
  }
  return out;
}
function moveUnits(units: { members: Layer[] }[], deltas: { dx: number; dy: number }[], label: string) {
  const mv = new Map<string, { dx: number; dy: number }>();
  units.forEach((u, i) => { if (deltas[i].dx || deltas[i].dy) for (const m of u.members) mv.set(m.id, deltas[i]); });
  if (!mv.size) return;
  updateLayers([...mv.keys()], l => ({ x: l.x + mv.get(l.id)!.dx, y: l.y + mv.get(l.id)!.dy }), label);
}

/** Alinea la selección: entre sí, a la mesa, a sus márgenes (retícula) o a la primera seleccionada.
 *  Con `block`, la selección entera se mueve como un bloque. */
export function alignLayers(kind: AlignKind, to: AlignTarget, block = false) {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  const units = arrangeUnits(s);
  if (!units.length) return;
  let ref: Rect;
  if (to === 'margins') ref = hasLayout(ab.layout) ? contentBox(ab, ab.layout) : { x: ab.x + ab.margin, y: ab.y + ab.margin, w: ab.w - ab.margin * 2, h: ab.h - ab.margin * 2 };
  else if (to === 'key' && units.length > 1) ref = units[0].box;
  else if (to === 'artboard' || units.length === 1) ref = ab;
  else ref = unionRect(units.map(u => u.box))!;
  // en bloque: toda la selección se mueve junta (conserva su disposición)
  const deltas = block ? units.map(() => alignDeltas([unionRect(units.map(u => u.box))!], kind, ref)[0]) : alignDeltas(units.map(u => u.box), kind, ref);
  if (to === 'key' && units.length > 1) deltas[0] = { dx: 0, dy: 0 };
  moveUnits(units, deltas, 'Alinear');
}

/**
 * Distribuye la selección. 'gap': mismo hueco entre los extremos; 'fixed': hueco de `gap` px desde
 * la primera; 'centers': centros a la misma distancia.
 */
export function distributeLayers(axis: 'h' | 'v', mode: 'gap' | 'fixed' | 'centers' = 'gap', gap = 0) {
  const s = docState();
  if (!s) return;
  const units = arrangeUnits(s);
  const min = mode === 'fixed' ? 2 : 3;
  if (units.length < min) return toast(`Selecciona al menos ${min} capas o grupos para distribuir`, 'warn');
  const d = distributeDeltas(units.map(u => u.box), axis, mode, gap);
  moveUnits(units, d.map(v => (axis === 'h' ? { dx: v, dy: 0 } : { dx: 0, dy: v })), 'Distribuir');
}

// ---------- cuadros de texto ----------
/** Texto de punto → cuadro de texto. Si una línea es más ancha que la mesa, el cuadro se limita al
 *  80 % de su ancho para que un texto largo pegado se reparta en varias líneas. */
export function textToBox(id: string) {
  updateLayer(id, l => {
    if (l.kind !== 'text' || !l.text || l.text.box) return {};
    const t = l.text, { bw } = textLayout(t);
    const ab = activeArtboard();
    const limit = ab ? Math.max(t.fontSize * 2, (ab.w * 0.8) / Math.abs(l.scaleX || 1)) : bw;
    return { text: { ...t, box: { w: Math.round(Math.min(bw, limit)), h: 0 } } };
  }, 'Convertir en cuadro de texto');
}
/** Cuadro de texto → texto de punto: cada línea del cuadro pasa a ser un renglón (como Photoshop). */
export function textToPoint(id: string) {
  updateLayer(id, l => {
    if (l.kind !== 'text' || !l.text || !l.text.box) return {};
    const t = l.text;
    const { lines, shown } = textLayout(t);
    const align = t.align === 'justify' || t.align === 'justify-left' ? 'left' : t.align === 'justify-center' ? 'center' : t.align === 'justify-right' ? 'right' : t.align;
    const text = originalLines(t.text, shown, lines.map(x => x.text)).join('\n');
    // los cortes cambian espacios por saltos (misma longitud): los fragmentos con estilo siguen valiendo
    const runs = text.length === t.text.length ? t.runs : adjustRuns(t.runs, t.text, text);
    return { text: { ...t, box: null, align, text, runs } };
  }, 'Convertir en texto de punto');
}

/** Los cortes se calculan sobre el texto tal como se ve (en mayúsculas si `caps`); esto recupera
 *  los mismos tramos del texto original para no perder las minúsculas al convertir. */
export function originalLines(orig: string, shown: string, lines: string[]): string[] {
  if (orig.length !== shown.length) return lines;
  let i = 0;
  return lines.map(ln => {
    while (i < shown.length && (shown[i] === ' ' || shown[i] === '\n')) i++;
    const start = i;
    for (const ch of ln) {
      if (ch === ' ') while (shown[i] === ' ') i++;
      else i += ch.length;
    }
    return orig.slice(start, i).replace(/ +/g, ' ');
  });
}

/** Cambia el tamaño físico de la capa (no destructivo, por escala). */
export function setLayerDisplaySize(id: string, w: number | null, h: number | null, keepRatio: boolean) {
  updateLayer(id, l => {
    const sz = layerSize(l);
    let sx = Math.abs(l.scaleX), sy = Math.abs(l.scaleY);
    if (w != null) { const nsx = w / sz.w; if (keepRatio) sy *= nsx / sx; sx = nsx; }
    if (h != null && w == null) { const nsy = h / sz.h; if (keepRatio) sx *= nsy / sy; sy = nsy; }
    const c = layerPivot(l);
    return { scaleX: sx * Math.sign(l.scaleX || 1), scaleY: sy * Math.sign(l.scaleY || 1), ...placeAtPivot(l, c.x, c.y, sx, sy) };
  }, 'Cambiar tamaño de capa');
}

// ---------- mesas de trabajo ----------
export function addArtboard(ab?: Partial<Artboard>) {
  const s = docState();
  const cur = activeArtboard();
  if (!s || !cur) return;
  const all = unionRect(s.artboards)!;
  const nab: Artboard = {
    ...cur, id: uid('ab'), name: `Mesa ${s.artboards.length + 1}`, x: all.x + all.w + 200, y: cur.y, ...ab,
  };
  commit('Nueva mesa de trabajo', st => ({ ...st, artboards: [...st.artboards, nab], activeArtboardId: nab.id }));
  return nab;
}
export function updateArtboard(id: string, patch: Partial<Artboard>, label = 'Modificar mesa', moveContent = false) {
  commit(label, st => {
    const ab = st.artboards.find(a => a.id === id)!;
    const next = { ...ab, ...patch };
    let layers = st.layers;
    if (moveContent && (patch.x !== undefined || patch.y !== undefined)) {
      const dx = next.x - ab.x, dy = next.y - ab.y;
      layers = layers.map(l => {
        if (l.kind === 'group') return l;
        const b = layerBounds(l);
        const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
        return cx >= ab.x && cx <= ab.x + ab.w && cy >= ab.y && cy <= ab.y + ab.h ? { ...l, x: l.x + dx, y: l.y + dy } : l;
      });
    }
    return { ...st, layers, artboards: st.artboards.map(a => (a.id === id ? next : a)) };
  });
}
export function deleteArtboard(id: string) {
  const s = docState();
  if (!s || s.artboards.length < 2) return toast('El documento necesita al menos una mesa de trabajo', 'warn');
  commit('Eliminar mesa', st => {
    const artboards = st.artboards.filter(a => a.id !== id);
    return { ...st, artboards, activeArtboardId: artboards[0].id };
  });
}
/** Caja de los píxeles visibles de las capas (sin márgenes transparentes); si no hay píxeles, su caja. */
async function visibleBounds(st: DocState, list: Layer[]): Promise<Rect | null> {
  const rects: Rect[] = [];
  for (const l of list) {
    const { canvas, bounds } = await renderLayerAlone(st, l, 1);
    const t = trimCanvas(canvas);
    if (t) rects.push({ x: bounds.x + t.x, y: bounds.y + t.y, w: t.canvas.width, h: t.canvas.height });
    else if (bounds.w > 0 && bounds.h > 0) rects.push(bounds);
  }
  const u = unionRect(rects);
  // alinear a píxeles enteros para que la mesa no corte medio píxel
  if (!u) return null;
  const x = Math.floor(u.x), y = Math.floor(u.y);
  return { x, y, w: Math.ceil(u.x + u.w) - x, h: Math.ceil(u.y + u.h) - y };
}

/**
 * Crea una mesa de trabajo del tamaño exacto de las capas seleccionadas, a la derecha de las
 * demás, y mueve (o copia) ahí esas capas. Conserva los ppp de la mesa donde estaban.
 */
export async function artboardFromSelection(mode: 'move' | 'copy') {
  const s = docState();
  if (!s) return;
  const selIds = new Set(s.selectedLayerIds);
  // capas de nivel superior de la selección (si un grupo está seleccionado, sus hijos van con él)
  const top = s.layers.filter(l => selIds.has(l.id) && !ancestorIds(s.layers, l).some(a => selIds.has(a)));
  if (!top.length) return toast('Selecciona una o más capas', 'warn');
  if (mode === 'move' && top.some(l => isEffectivelyLocked(s.layers, l))) return toast('Hay capas bloqueadas en la selección', 'warn');
  const b = await visibleBounds(s, top);
  if (!b) return toast('La selección está vacía', 'warn');
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const src = s.artboards.find(a => cx >= a.x && cx <= a.x + a.w && cy >= a.y && cy <= a.y + a.h) ?? activeArtboard() ?? s.artboards[0];
  const all = unionRect(s.artboards)!;
  const name = top.length === 1 ? top[0].name : `Selección (${top.length} capas)`;
  const nab: Artboard = { id: uid('ab'), name, x: Math.round(all.x + all.w + Math.max(200, src.dpi * 0.5)), y: Math.round(all.y), w: b.w, h: b.h, dpi: src.dpi, background: null, margin: 0 };
  const dx = nab.x - b.x, dy = nab.y - b.y;
  const shift = (l: Layer): Layer => (l.kind === 'group' ? l : { ...l, x: l.x + dx, y: l.y + dy });
  commit(mode === 'move' ? 'Mesa desde selección' : 'Copiar a mesa nueva', st => {
    let layers: Layer[];
    let selected: string[];
    if (mode === 'move') {
      const moving = new Set(top.flatMap(l => [l.id, ...descendants(st.layers, l.id).map(d => d.id)]));
      layers = st.layers.map(l => (moving.has(l.id) ? shift(l) : l));
      selected = top.map(l => l.id);
    } else {
      layers = [...st.layers];
      selected = [];
      for (const l of top) {
        const copies = cloneLayerDeep(l, st.layers, l.parentId).map(shift);
        layers.splice(layers.findIndex(x => x.id === l.id) + 1, 0, ...copies);
        selected.push(copies[0].id);
      }
    }
    return { ...st, layers, artboards: [...st.artboards, nab], activeArtboardId: nab.id, selectedLayerIds: selected };
  });
  requestAnimationFrame(() => fitToScreen(nab));
  toast(`Mesa «${name}» creada: ${fmtUnit(nab.w, 'cm', nab.dpi)} × ${fmtUnit(nab.h, 'cm', nab.dpi)} a ${nab.dpi} ppp`, 'ok', 4500);
  return nab;
}
function ancestorIds(layers: Layer[], l: Layer): string[] {
  const out: string[] = [];
  for (let p = l.parentId; p; p = layers.find(x => x.id === p)?.parentId ?? null) out.push(p);
  return out;
}
/**
 * Duplica una mesa de trabajo con su arte: las capas de primer nivel cuyo centro cae dentro de la
 * mesa se copian (con sus hijas) y se desplazan a la mesa nueva, a la derecha de todas.
 */
export function duplicateArtboardWithContent(id: string) {
  const s = docState();
  const ab = s?.artboards.find(a => a.id === id);
  if (!s || !ab) return;
  const all = unionRect(s.artboards)!;
  const nab: Artboard = { ...ab, id: uid('ab'), name: `${ab.name} copia`, x: Math.round(all.x + all.w + Math.max(200, ab.dpi * 0.5)), y: ab.y };
  const dx = nab.x - ab.x, dy = nab.y - ab.y;
  const inside = (l: Layer) => {
    if (l.kind === 'group') {
      const kids = descendants(s.layers, l.id).filter(k => k.kind !== 'group');
      return kids.length > 0 && kids.every(inside);
    }
    const b = layerBounds(l), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    return cx >= ab.x && cx <= ab.x + ab.w && cy >= ab.y && cy <= ab.y + ab.h;
  };
  const top = s.layers.filter(l => !l.parentId && inside(l));
  const shift = (l: Layer): Layer => (l.kind === 'group' ? l : { ...l, x: l.x + dx, y: l.y + dy });
  commit('Duplicar mesa con su arte', st => {
    const layers = [...st.layers];
    for (const l of top) layers.push(...cloneLayerDeep(l, st.layers, null).map(shift));
    return { ...st, layers, artboards: [...st.artboards, nab], activeArtboardId: nab.id };
  });
  return nab;
}
export function setActiveArtboard(id: string) { silent(s => ({ ...s, activeArtboardId: id })); }

/** Tamaño de imagen: cambia resolución y/o remuestrea la mesa activa y su contenido. */
export function imageSize(newW: number, newH: number, dpi: number, resample: boolean) {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  if (!resample) { updateArtboard(ab.id, { dpi, margin: Math.round(ab.margin * (dpi / ab.dpi)) }, 'Resolución de impresión'); return; }
  const fx = newW / ab.w, fy = newH / ab.h;
  commit('Tamaño de imagen', st => {
    const layers = st.layers.map(l => {
      if (l.kind === 'group') return l;
      const b = layerBounds(l);
      if (!rectsIntersect(b, ab)) return l;
      const c = layerPivot(l);
      const ncx = ab.x + (c.x - ab.x) * fx, ncy = ab.y + (c.y - ab.y) * fy;
      const sx = l.scaleX * fx, sy = l.scaleY * fy;
      return { ...l, scaleX: sx, scaleY: sy, ...placeAtPivot(l, ncx, ncy, sx, sy) };
    });
    return { ...st, layers, artboards: st.artboards.map(a => (a.id === ab.id ? { ...a, w: Math.round(newW), h: Math.round(newH), dpi, margin: Math.round(a.margin * fx) } : a)) };
  });
}
/** Tamaño de lienzo con ancla (0..1 en cada eje). */
export function canvasSize(newW: number, newH: number, ax: number, ay: number) {
  const ab = activeArtboard();
  if (!ab) return;
  updateArtboard(ab.id, { w: Math.round(newW), h: Math.round(newH), x: Math.round(ab.x - (newW - ab.w) * ax), y: Math.round(ab.y - (newH - ab.h) * ay) }, 'Tamaño de lienzo');
}
export function cropArtboard(r: Rect) {
  const ab = activeArtboard();
  if (!ab) return;
  updateArtboard(ab.id, { x: Math.round(r.x), y: Math.round(r.y), w: Math.max(1, Math.round(r.w)), h: Math.max(1, Math.round(r.h)) }, 'Recortar');
}
export function trimArtboardToContent() {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  const vis = s.layers.filter(l => l.kind !== 'group' && l.kind !== 'adjust' && isEffectivelyVisible(s.layers, l));
  const b = unionRect(vis.map(layerBounds));
  if (b) cropArtboard(b);
}
export function rotateArtboard(deg: 90 | -90 | 180) {
  const s = docState();
  const ab = activeArtboard();
  if (!s || !ab) return;
  const cx = ab.x + ab.w / 2, cy = ab.y + ab.h / 2;
  const rad = (deg * Math.PI) / 180;
  commit('Rotar mesa', st => {
    const layers = st.layers.map(l => {
      if (l.kind === 'group') return l;
      const b = layerBounds(l);
      if (!rectsIntersect(b, ab)) return l;
      const p = layerPivot(l);
      const dx = p.x - cx, dy = p.y - cy;
      const ncx = cx + dx * Math.cos(rad) - dy * Math.sin(rad), ncy = cy + dx * Math.sin(rad) + dy * Math.cos(rad);
      return { ...l, rotation: l.rotation + deg, ...placeAtPivot(l, ncx, ncy) };
    });
    const nw = deg === 180 ? ab.w : ab.h, nh = deg === 180 ? ab.h : ab.w;
    return { ...st, layers, artboards: st.artboards.map(a => (a.id === ab.id ? { ...a, w: nw, h: nh, x: Math.round(cx - nw / 2), y: Math.round(cy - nh / 2) } : a)) };
  });
}

// ---------- guías ----------
export function addGuide(axis: 'x' | 'y', pos: number) {
  commit('Nueva guía', s => ({ ...s, guides: [...s.guides, { id: uid('g'), axis, pos }] }));
}
export function clearGuides() { commit('Borrar guías', s => ({ ...s, guides: [] })); }

// ---------- capas desde píxeles de otro proceso ----------
export async function newDocFromCanvas(canvas: HTMLCanvasElement, name: string, dpi = 300) {
  const d = newDoc(name, canvas.width, canvas.height, dpi);
  const l = rasterLayer(canvas, name, 0, 0);
  d.state = { ...d.state, layers: [l], selectedLayerIds: [l.id] };
  addDoc(d);
}

export function hitTestLayers(x: number, y: number): Layer | null {
  const s = docState();
  if (!s) return null;
  for (let i = s.layers.length - 1; i >= 0; i--) {
    const l = s.layers[i];
    if (l.kind === 'group' || !isEffectivelyVisible(s.layers, l) || l.locked) continue;
    if (!pointInLayer(l, x, y)) continue;
    const src = processedContent(l);
    if (!src) continue;
    const p = layerMatrix(l).inverse().transformPoint(new DOMPoint(x, y));
    const { w, h } = layerSize(l);
    const px = Math.floor((p.x / w) * src.width), py = Math.floor((p.y / h) * src.height);
    try {
      const a = ctx2d(src).getImageData(px, py, 1, 1).data[3];
      if (a > 10) return topLevelOf(s.layers, l);
    } catch { return l; }
  }
  return null;
}
function topLevelOf(layers: Layer[], l: Layer) {
  // si la capa está en un grupo cerrado, se selecciona el grupo
  let cur = l;
  while (cur.parentId) {
    const p = layers.find(x => x.id === cur.parentId);
    if (!p || !p.collapsed) break;
    cur = p;
  }
  return cur;
}

export { ensureProcessed, bumpRender };
