// «Quitar todas las semitransparencias» de una mesa de trabajo para DTF.
// Se trabaja sobre el compuesto final (lo que se imprime): así da igual de dónde venga la
// semitransparencia (bordes suavizados, sombras, opacidad de capa, efectos, desgaste). El resultado
// es una capa nueva arriba del todo con alfa 0/255; las capas originales de la mesa quedan ocultas,
// intactas, para poder volver a editarlas. Todo en un solo paso de deshacer.

import type { Artboard, DocState, Layer } from './types';
import { isEffectivelyVisible, rasterLayer, descendants } from './doc';
import { layerBounds, rectsIntersect, getImageData, canvasFromImageData, unionRect, type Rect } from './util';
import { renderArtboard } from './render';
import { runOp } from '../engine/workerClient';
import { commit, docState, toast, withBusy } from './store';
import type { SolidAlphaStats } from '../engine/solidAlpha';

export type SolidMode = 'smart' | 'cut';
export const SOLID_LAYER_NAME = 'DTF · sin semitransparencias';

/**
 * Capas que forman el arte visible de la mesa (las que se ocultan al sustituirlas por el resultado).
 * Los grupos no (basta con sus hijas) y las de ajuste tampoco: solo afectan a lo que tienen debajo,
 * y la capa nueva va encima de todo, así no se aplican dos veces.
 */
export function artLayersIn(s: DocState, ab: Artboard): Layer[] {
  const r = { x: ab.x, y: ab.y, w: ab.w, h: ab.h };
  return s.layers.filter(l => l.kind !== 'group' && l.kind !== 'adjust' && isEffectivelyVisible(s.layers, l) && rectsIntersect(layerBounds(l), r));
}

/** De las capas que se ocultan, las que también se ven en otra mesa (para avisar). */
export function sharedWithOtherArtboards(s: DocState, ab: Artboard, layers: Layer[]): Layer[] {
  const others = s.artboards.filter(a => a.id !== ab.id);
  return layers.filter(l => { const b = layerBounds(l); return others.some(o => rectsIntersect(b, { x: o.x, y: o.y, w: o.w, h: o.h })); });
}

export function lpiCell(dpi: number, lpi: number) { return Math.max(2, dpi / Math.max(5, lpi)); }

/** Porcentaje real de píxeles semitransparentes de la mesa, a su resolución de impresión. */
export async function semiStats(ab: Artboard): Promise<{ semi: number; transparent: number; total: number }> {
  const s = docState()!;
  const canvas = await renderArtboard(s, ab, 1, { background: false });
  return (await runOp('stats', getImageData(canvas))).result;
}

/**
 * Sustituye el arte de la mesa por su versión sin semitransparencias. Devuelve las estadísticas
 * (semiAfter siempre 0) o null si no había nada que cambiar.
 */
export async function removeSemiTransparency(abId: string, o: { mode: SolidMode; lpi: number }): Promise<(SolidAlphaStats & { hidden: number; shared: string[] }) | null> {
  const s = docState();
  const ab = s?.artboards.find(a => a.id === abId);
  if (!s || !ab) return null;
  const canvas = await renderArtboard(s, ab, 1, { background: false });
  const r = await runOp('solidAlpha', getImageData(canvas), { mode: o.mode, cellPx: lpiCell(ab.dpi, o.lpi), angle: 22.5 });
  const st = r.result as SolidAlphaStats;
  if (!st.semiBefore || !r.image) return null;
  if (st.semiAfter) throw new Error('No se pudieron quitar todas las semitransparencias.');
  const hide = artLayersIn(s, ab);
  const ids = new Set(hide.map(l => l.id));
  const shared = sharedWithOtherArtboards(s, ab, hide).map(l => l.name);
  const layer: Layer = { ...rasterLayer(canvasFromImageData(r.image), SOLID_LAYER_NAME, ab.x, ab.y) };
  commit('Quitar semitransparencias', st0 => ({
    ...st0,
    layers: [...st0.layers.map(l => (ids.has(l.id) ? { ...l, visible: false } : l)), layer],
    selectedLayerIds: [layer.id],
  }));
  return { ...st, hidden: hide.length, shared };
}

// ---------- una capa (o varias, o un grupo) ----------

const PREF_KEY = 'kova.dtfSolid';
/** Modo y trama elegidos la última vez (los comparten el preflight, el panel y el menú). */
export function solidPrefs(): { mode: SolidMode; lpi: number } {
  try {
    const v = JSON.parse(localStorage.getItem(PREF_KEY) || 'null');
    if (v && (v.mode === 'smart' || v.mode === 'cut') && typeof v.lpi === 'number') return { mode: v.mode, lpi: Math.min(60, Math.max(20, v.lpi)) };
  } catch { /* sin preferencias guardadas */ }
  return { mode: 'smart', lpi: 35 };
}
export function setSolidPrefs(p: { mode: SolidMode; lpi: number }) {
  try { localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch { /* almacenamiento no disponible */ }
}

/** Mesa a la que pertenece una caja: la que contiene su centro, la que más se solapa o la primera. */
export function artboardFor(s: DocState, b: Rect): Artboard | undefined {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
  const inside = s.artboards.find(a => cx >= a.x && cx < a.x + a.w && cy >= a.y && cy < a.y + a.h);
  if (inside) return inside;
  const overlap = (a: Artboard) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return [...s.artboards].sort((p, q) => overlap(q) - overlap(p))[0];
}

/**
 * Caja de la capa ajustada a la rejilla de píxeles de su mesa (con 1 px de margen): el resultado se
 * coloca 1:1 y al exportar no se vuelve a interpolar (que crearía bordes semitransparentes nuevos).
 */
export function gridBox(b: Rect, ab: Pick<Artboard, 'x' | 'y'>): Rect {
  const x0 = ab.x + Math.floor(b.x - ab.x) - 1, y0 = ab.y + Math.floor(b.y - ab.y) - 1;
  const x1 = ab.x + Math.ceil(b.x + b.w - ab.x) + 1, y1 = ab.y + Math.ceil(b.y + b.h - ab.y) + 1;
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** De una selección, las capas a tratar: sin las que ya van dentro de un grupo seleccionado. */
export function topSelected(s: DocState, ids: string[]): Layer[] {
  const set = new Set(ids);
  const insideSelected = (l: Layer) => { let p = l.parentId; while (p) { if (set.has(p)) return true; p = s.layers.find(x => x.id === p)?.parentId ?? null; } return false; };
  return s.layers.filter(l => set.has(l.id) && !insideSelected(l));
}

export interface LayerSolidReport { done: { name: string; semi: number; dotted: number; total: number }[]; clean: string[]; skipped: string[]; groupOpacity: string[] }

/**
 * Quita las semitransparencias solo de estas capas: cada una se dibuja tal como se ve (efectos,
 * desgaste, opacidad propia, máscara) en la rejilla de su mesa, se deja con alfa 0/255 y pasa a una
 * capa nueva justo encima; la original queda oculta. Un solo paso de deshacer.
 */
export async function removeSemiTransparencyFromLayers(ids: string[], o: { mode: SolidMode; lpi: number }): Promise<LayerSolidReport> {
  const s = docState();
  const rep: LayerSolidReport = { done: [], clean: [], skipped: [], groupOpacity: [] };
  if (!s) return rep;
  const made = new Map<string, Layer>();
  for (const l of topSelected(s, ids)) {
    if (l.kind === 'adjust') { rep.skipped.push(`«${l.name}» (capa de ajuste)`); continue; }
    if (!isEffectivelyVisible(s.layers, l)) { rep.skipped.push(`«${l.name}» (oculta)`); continue; }
    const kids = l.kind === 'group' ? descendants(s.layers, l.id) : [];
    const leaves = l.kind === 'group' ? kids.filter(k => k.kind !== 'group' && k.kind !== 'adjust') : [l];
    const b = unionRect(leaves.map(layerBounds));
    const ab = b && artboardFor(s, b);
    if (!b || !ab || !leaves.length) { rep.skipped.push(`«${l.name}» (vacía)`); continue; }
    const box = gridBox(b, ab);
    if (box.w * box.h > 60e6) { rep.skipped.push(`«${l.name}» (demasiado grande)`); continue; }
    // los grupos que la contienen se dibujan sin su opacidad: solo cuenta la de la propia capa
    const anc = new Set<string>();
    for (let p = l.parentId; p; p = s.layers.find(x => x.id === p)?.parentId ?? null) anc.add(p);
    if (s.layers.some(x => anc.has(x.id) && x.opacity < 1)) rep.groupOpacity.push(l.name);
    const state: DocState = anc.size ? { ...s, layers: s.layers.map(x => (anc.has(x.id) ? { ...x, opacity: 1, blend: 'source-over' } : x)) } : s;
    const tmp: Artboard = { id: 'tmp', name: '', x: box.x, y: box.y, w: box.w, h: box.h, dpi: ab.dpi, background: null, margin: 0 };
    const canvas = await renderArtboard(state, tmp, 1, { background: false, only: new Set([l.id, ...kids.map(k => k.id)]) });
    const r = await runOp('solidAlpha', getImageData(canvas), { mode: o.mode, cellPx: lpiCell(ab.dpi, o.lpi), angle: 22.5 });
    const st = r.result as SolidAlphaStats;
    if (!r.image || st.semiAfter) { rep.skipped.push(`«${l.name}»`); continue; }
    if (!st.semiBefore) { rep.clean.push(l.name); continue; }
    made.set(l.id, { ...rasterLayer(canvasFromImageData(r.image), `${l.name} · sin semitransparencias`, box.x, box.y), parentId: l.parentId, blend: l.blend, clip: l.clip });
    rep.done.push({ name: l.name, semi: st.semiBefore, dotted: st.dotted, total: st.total });
  }
  if (made.size) commit(made.size > 1 ? 'Quitar semitransparencias de las capas' : 'Quitar semitransparencias de la capa', st0 => {
    const layers: Layer[] = [];
    for (const x of st0.layers) {
      const n = made.get(x.id);
      layers.push(n ? { ...x, visible: false } : x);
      if (n) layers.push(n);
    }
    return { ...st0, layers, selectedLayerIds: [...made.values()].map(n => n.id) };
  });
  return rep;
}

/** Acción de la interfaz: capas seleccionadas, con el modo guardado; avisa del resultado. */
export function solidifySelectedLayers(o: { mode: SolidMode; lpi: number } = solidPrefs()) {
  const s = docState();
  if (!s?.selectedLayerIds.length) { toast('Selecciona la capa a la que quieras quitar las semitransparencias.', 'warn'); return Promise.resolve(undefined); }
  return withBusy('Quitando semitransparencias…', async () => {
    try {
      const r = await removeSemiTransparencyFromLayers(s.selectedLayerIds, o);
      if (r.done.length) {
        const one = r.done.length === 1 ? r.done[0] : null;
        toast(one
          ? `«${one.name}»: semitransparencias quitadas${one.dotted ? ' (sombras y degradados en trama)' : ''}. Nueva capa encima; la original queda oculta.`
          : `${r.done.length} capas sin semitransparencias. Las originales quedan ocultas.`, 'ok', 5000);
      } else if (r.clean.length && !r.skipped.length) toast(r.clean.length === 1 ? `«${r.clean[0]}» ya no tiene semitransparencias.` : 'Esas capas ya no tienen semitransparencias.', 'ok');
      if (r.skipped.length) toast(`Sin cambios: ${r.skipped.slice(0, 3).join(', ')}${r.skipped.length > 3 ? '…' : ''}.`, 'warn');
      if (r.groupOpacity.length) toast(`El grupo de «${r.groupOpacity[0]}» tiene opacidad: súbela al 100 % para que no vuelva a quedar semitransparente.`, 'warn', 6000);
      return r;
    } catch (e: any) { toast(e?.message || String(e), 'error'); }
  });
}
