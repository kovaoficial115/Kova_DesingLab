// Desgaste textil en Propiedades de la capa: añadir un estilo con un clic y ajustar sus desgastes
// sin ir a la pila completa. Son efectos normales de la pila (no destructivos): se ocultan,
// reordenan, combinan y guardan en preajustes como cualquier otro, y viajan dentro del .kova.

import React, { useState } from 'react';
import { Eye, EyeOff, Trash2, Copy, Dice5, RotateCcw, ChevronDown, ChevronRight, Layers2 } from 'lucide-react';
import type { Layer } from '../../core/types';
import { Select } from '../../ui/components/controls';
import { FX, FX_LIST, isDistressFx } from '../../engine/fx/registry';
import * as A from '../../core/actions';
import { addEffect, duplicateAdj, resetAdj, reseedDistress, setDistressStyle, duplicateDistressVariant } from '../lib';
import { FxParams, MixControls } from './FxEditor';

const STYLES = FX_LIST.filter(d => d.cat === 'distress');

export function DistressSection({ l }: { l: Layer }) {
  const list = l.adjustments.filter(a => isDistressFx(a.type));
  const [open, setOpen] = useState<string | null>(null);
  const shown = open && list.some(a => a.id === open) ? open : list[list.length - 1]?.id ?? null;
  return (
    <>
      <div className="section-title">Desgaste</div>
      <div className="fx-chips distress-styles">
        {STYLES.map(d => (
          <button key={d.id} className="chip" title={`${d.desc}\nSe añade como un desgaste más (se combinan entre sí).`} disabled={l.locked}
            onClick={() => { addEffect({ type: d.id, label: d.label }); setOpen(null); }}>{d.label}</button>
        ))}
      </div>
      {!list.length && <div className="tiny muted">Quita tinta de verdad: grietas, raspaduras y zonas gastadas quedan transparentes y dejan ver la prenda. Es editable y reversible.</div>}
      {list.map(a => {
        const def = FX[a.type]!;
        const isOpen = shown === a.id;
        return (
          <div key={a.id} className={'distress-card' + (a.enabled ? '' : ' off')}>
            <div className="row" style={{ gap: 4 }}>
              <button className="icon-btn sm" title={isOpen ? 'Plegar' : 'Ajustar'} onClick={() => setOpen(isOpen ? '' : a.id)}>{isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</button>
              <button className="icon-btn sm" title={a.enabled ? 'Desactivar (el diseño vuelve a verse entero)' : 'Activar'} onClick={() => A.toggleAdjustment(l.id, a.id)}>{a.enabled ? <Eye size={12} /> : <EyeOff size={12} />}</button>
              <Select value={a.type} onChange={v => setDistressStyle(l.id, a.id, v)} options={STYLES.map(d => ({ value: d.id, label: d.label }))} width={128} title="Estilo (conserva los valores)" />
              <span className="grow" />
              <button className="icon-btn sm" title="Nuevo patrón al azar (Semilla)" onClick={() => reseedDistress(l.id, a.id)}><Dice5 size={12} /></button>
              <button className="icon-btn sm" title="Duplicar este desgaste (para combinarlo)" onClick={() => duplicateAdj(l.id, a.id)}><Copy size={12} /></button>
              <button className="icon-btn sm" title="Restablecer valores" onClick={() => resetAdj(l, a.id)}><RotateCcw size={12} /></button>
              <button className="icon-btn sm" title="Quitar el desgaste (el diseño original no se ha tocado)" onClick={() => A.removeAdjustment(l.id, a.id)}><Trash2 size={12} /></button>
            </div>
            {isOpen && (
              <div className="col" style={{ gap: 4, paddingTop: 4 }}>
                <span className="tiny muted">{def.desc}</span>
                <FxParams key={a.id} l={l} a={a} def={def} />
                <MixControls l={l} a={a} />
              </div>
            )}
          </div>
        );
      })}
      {list.length > 0 && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className="btn sm" onClick={() => reseedDistress(l.id)} title="Otro reparto al azar de todos los desgastes de la capa, sin tocar el diseño"><Dice5 size={12} />Regenerar</button>
          <button className="btn sm" onClick={duplicateDistressVariant} title="Duplica la capa con otro patrón de desgaste"><Layers2 size={12} />Variante</button>
        </div>
      )}
    </>
  );
}
