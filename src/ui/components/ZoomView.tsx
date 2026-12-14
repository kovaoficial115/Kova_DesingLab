// Vista previa con zoom y desplazamiento libres (como el lienzo del editor): arrastrar mueve,
// pellizcar / Ctrl o ⌘ + rueda acerca alrededor del puntero, la rueda sola desplaza y el doble clic
// alterna entre 100 % y ajustar. Quien la usa solo calcula la parte visible (`onNeed`) a la escala
// pedida; mientras llega, se sigue mostrando lo último calculado, recolocado al instante.

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Minus, Plus, Maximize2 } from 'lucide-react';

export interface ZoomRegion { x: number; y: number; w: number; h: number }
/** imagen calculada y la región de la imagen original (px) que cubre */
export interface ZoomRender extends ZoomRegion { canvas: HTMLCanvasElement }
interface View { zoom: number; cx: number; cy: number }

export const ZOOM_MIN = 0.02, ZOOM_MAX = 32;
const STEPS = [0.05, 0.1, 0.125, 0.25, 0.333, 0.5, 0.667, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32];

/** Región visible (con margen para poder desplazar sin huecos) recortada a la imagen. */
export function visibleRegion(v: View, vw: number, vh: number, iw: number, ih: number, margin = 0.25): ZoomRegion {
  const hw = vw / v.zoom / 2, hh = vh / v.zoom / 2;
  const mx = hw * 2 * margin, my = hh * 2 * margin;
  const x0 = Math.max(0, Math.floor(v.cx - hw - mx)), y0 = Math.max(0, Math.floor(v.cy - hh - my));
  const x1 = Math.min(iw, Math.ceil(v.cx + hw + mx)), y1 = Math.min(ih, Math.ceil(v.cy + hh + my));
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

/** Zoom que encaja la imagen en la vista. */
export const fitZoom = (vw: number, vh: number, iw: number, ih: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.min((vw - 16) / iw, (vh - 16) / ih)));

/** Nuevo centro al cambiar de zoom manteniendo fijo el punto de la imagen bajo (px, py) de la vista. */
export function zoomAt(v: View, zoom: number, px: number, py: number, vw: number, vh: number): View {
  const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
  const ix = v.cx + (px - vw / 2) / v.zoom, iy = v.cy + (py - vh / 2) / v.zoom;
  return { zoom: z, cx: ix - (px - vw / 2) / z, cy: iy - (py - vh / 2) / z };
}

export function ZoomView({ width, height, render, onNeed, busy, className, style }: {
  width: number; height: number; render: ZoomRender | null;
  /** región que hay que calcular y su escala en px de pantalla físicos por px de imagen */
  onNeed: (region: ZoomRegion, devicePxPerImagePx: number) => void;
  busy?: boolean; className?: string; style?: React.CSSProperties;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<View | null>(null);
  const fitted = useRef(true);
  const drag = useRef<{ x: number; y: number; v: View; id: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dpr = window.devicePixelRatio || 1;

  useLayoutEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(() => {
    if (!size.w || !size.h || !width || !height) return;
    fitted.current = true;
    setView({ zoom: fitZoom(size.w, size.h, width, height), cx: width / 2, cy: height / 2 });
  }, [size.w, size.h, width, height]);
  // primera vez, y al cambiar de tamaño mientras se esté en «ajustar»
  useEffect(() => { if (!view || fitted.current) fit(); }, [fit]);

  // mantener el centro dentro de la imagen
  const clamp = (v: View): View => ({ zoom: v.zoom, cx: Math.min(width, Math.max(0, v.cx)), cy: Math.min(height, Math.max(0, v.cy)) });
  const change = (v: View) => { fitted.current = false; setView(clamp(v)); };

  // pedir la región visible (quien la calcula ya espera un poco antes de hacerlo)
  useEffect(() => {
    if (!view || !size.w) return;
    onNeed(visibleRegion(view, size.w, size.h, width, height), view.zoom * dpr);
  }, [view, size.w, size.h, width, height]);

  // dibujar lo calculado en su sitio
  useEffect(() => {
    const c = cv.current;
    if (!c || !size.w) return;
    c.width = Math.round(size.w * dpr); c.height = Math.round(size.h * dpr);
    c.style.width = size.w + 'px'; c.style.height = size.h + 'px';
    const g = c.getContext('2d')!;
    g.clearRect(0, 0, c.width, c.height);
    if (!view || !render) return;
    const k = view.zoom * dpr;
    const dx = (render.x - view.cx) * k + c.width / 2, dy = (render.y - view.cy) * k + c.height / 2;
    const dw = render.w * k, dh = render.h * k;
    // ampliado: píxeles nítidos para ver cada punto de la trama; reducido: suavizado
    g.imageSmoothingEnabled = dw < render.canvas.width * 0.98;
    g.imageSmoothingQuality = 'high';
    g.drawImage(render.canvas, dx, dy, dw, dh);
  }, [view, render, size.w, size.h]);

  // rueda: Ctrl/⌘/Alt (o pellizco del trackpad) = zoom; sola = desplazar
  useEffect(() => {
    const el = wrap.current!;
    const onWheel = (e: WheelEvent) => {
      if (!view) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey || e.altKey) {
        const f = Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 50 ? 0.02 : 0.0025));
        change(zoomAt(view, view.zoom * f, e.clientX - r.left, e.clientY - r.top, size.w, size.h));
      } else change({ ...view, cx: view.cx + e.deltaX / view.zoom, cy: view.cy + e.deltaY / view.zoom });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [view, size.w, size.h]);

  const step = (dir: 1 | -1, px = size.w / 2, py = size.h / 2) => {
    if (!view) return;
    const z = dir > 0 ? STEPS.find(s => s > view.zoom * 1.01) ?? ZOOM_MAX : [...STEPS].reverse().find(s => s < view.zoom / 1.01) ?? ZOOM_MIN;
    change(zoomAt(view, z, px, py, size.w, size.h));
  };
  const actual = (px = size.w / 2, py = size.h / 2) => view && change(zoomAt(view, 1, px, py, size.w, size.h));

  return (
    <div className={'zoom-view ' + (className ?? '')} style={style}>
      <div ref={wrap} className="zoom-view-stage checker" tabIndex={0} aria-label="Vista previa: arrastra para moverte, Ctrl o ⌘ + rueda para acercar"
        style={{ cursor: dragging ? 'grabbing' : 'grab' }}
        onPointerDown={e => {
          if (!view || e.button !== 0) return;
          try { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); } catch { /* puntero ya liberado */ }
          drag.current = { x: e.clientX, y: e.clientY, v: view, id: e.pointerId };
          setDragging(true);
        }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId) return;
          change({ ...d.v, cx: d.v.cx - (e.clientX - d.x) / d.v.zoom, cy: d.v.cy - (e.clientY - d.y) / d.v.zoom });
        }}
        onPointerUp={e => { if (drag.current?.id === e.pointerId) { drag.current = null; setDragging(false); } }}
        onPointerCancel={() => { drag.current = null; setDragging(false); }}
        onDoubleClick={e => {
          const r = e.currentTarget.getBoundingClientRect();
          if (view && Math.abs(view.zoom - 1) < 0.01) fit(); else actual(e.clientX - r.left, e.clientY - r.top);
        }}
        onKeyDown={e => {
          if (e.key === '+' || e.key === '=') { e.preventDefault(); step(1); }
          else if (e.key === '-') { e.preventDefault(); step(-1); }
          else if (e.key === '0') { e.preventDefault(); fit(); }
          else if (e.key === '1') { e.preventDefault(); actual(); }
          else return;
          e.stopPropagation();
        }}>
        <canvas ref={cv} style={{ display: 'block', pointerEvents: 'none' }} />
      </div>
      <div className="zoom-view-bar" role="toolbar" aria-label="Zoom de la vista previa">
        <button className="icon-btn sm" title="Alejar (−)" aria-label="Alejar" onClick={() => step(-1)}><Minus size={13} /></button>
        <span className="tiny zoom-view-pct" aria-live="polite">{view ? `${Math.round(view.zoom * 100)} %` : ''}</span>
        <button className="icon-btn sm" title="Acercar (+)" aria-label="Acercar" onClick={() => step(1)}><Plus size={13} /></button>
        <button className="btn sm" title="Ver la imagen entera (0)" onClick={fit}><Maximize2 size={12} />Ajustar</button>
        <button className="btn sm" title="Un píxel de la imagen por píxel de pantalla (1)" onClick={() => actual()}>100 %</button>
        {busy && <><div className="spinner" /><span className="tiny muted">Calculando…</span></>}
        <span className="tiny muted zoom-view-hint">Arrastra para moverte · pellizca o Ctrl/⌘ + rueda para acercar · doble clic: 100 % / ajustar</span>
      </div>
    </div>
  );
}
