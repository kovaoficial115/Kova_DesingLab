// «Quitar todas las semitransparencias» de una mesa de trabajo para DTF.
// Se trabaja sobre el compuesto final (lo que se imprime): así da igual de dónde venga la
// semitransparencia (bordes suavizados, sombras, opacidad de capa, efectos, desgaste). El resultado
// es una capa nueva arriba del todo con alfa 0/255; las capas originales de la mesa quedan ocultas,
// intactas, para poder volver a editarlas. Todo en un solo paso de deshacer.

import type { Artboard, DocState, Layer } from './types';
import { isEffectivelyVisible, rasterLayer } from './doc';
import { layerBounds, rectsIntersect, getImageData, canvasFromImageData } from './util';
import { renderArtboard } from './render';
import { runOp } from '../engine/workerClient';
import { commit, docState } from './store';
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
