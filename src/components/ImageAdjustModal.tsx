import { PointerEvent, WheelEvent, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Grid3x3, Loader2, Minus, Plus, RotateCcw, RotateCw, X } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { ADJUST_JPEG_QUALITY, ADJUST_MAX_WIDTH, REVIEW_BUCKET } from '../lib/cardImages';

/**
 * Re-encuadre de un aporte pendiente, con las mismas reglas que el
 * ImageCropper de la app: marco 2:3, la imagen siempre cubre el marco
 * (baseScale = max), zoom 1×–5× partiendo en 1.03× y sin poder arrastrarla
 * fuera del marco.
 *
 * Además se puede enderezar: giro fino de ±MAX_TILT° más giros de 90°. Al
 * girar, la escala mínima crece lo justo para que la imagen siga cubriendo
 * todo el marco (sin esquinas vacías).
 */

// Marco 2:3 de hasta 280×420; en pantallas angostas se achica para caber.
// El recorte se calcula en píxeles de la imagen original, así que el tamaño
// del marco no cambia el resultado, solo cómo se ve al editar.
function frameSize() {
  const w = typeof window === 'undefined' ? 280 : Math.round(Math.min(280, Math.max(200, window.innerWidth - 64)));
  return { w, h: Math.round(w * 1.5) };
}
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const START_ZOOM = 1.03;
const MAX_TILT = 20;
const TILT_STEP = 0.2;
/** Holgura para que el redondeo no deje un borde vacío en las esquinas. */
const COVER_SLACK = 1.002;

export type AdjustResult = { blob: Blob; width: number; height: number };

type Props = {
  title: string;
  subtitle?: string;
  storagePath: string;
  currentUrl: string | null;
  currentLabel: string;
  /** Texto del botón que guarda y aprueba. */
  approveLabel?: string;
  /** Formato de salida (por defecto JPEG al 75 %, como la app). */
  outputType?: 'image/jpeg' | 'image/png' | 'image/webp';
  onClose: () => void;
  onSave: (result: AdjustResult, approve: boolean) => Promise<void>;
};

export function ImageAdjustModal({
  title, subtitle, storagePath, currentUrl, currentLabel, approveLabel = 'Guardar y aprobar', outputType = 'image/jpeg', onClose, onSave,
}: Props) {
  const [{ w: FRAME_W, h: FRAME_H }] = useState(frameSize);
  const [src, setSrc] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(START_ZOOM);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  /** Giros de 90° (0–3) y giro fino en grados. */
  const [quarter, setQuarter] = useState(0);
  const [tilt, setTilt] = useState(0);
  const [grid, setGrid] = useState(true);
  const [busy, setBusy] = useState<'save' | 'approve' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; ox: number; oy: number } | null>(null);

  // Se descarga el blob (y no la URL firmada) para que el canvas no quede "tainted".
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    (async () => {
      const { data, error: dlError } = await supabase.storage.from(REVIEW_BUCKET).download(storagePath);
      if (cancelled) return;
      if (dlError || !data) {
        setError(`No pude descargar la imagen: ${dlError?.message ?? 'vacía'}`);
        return;
      }
      url = URL.createObjectURL(data);
      setSrc(url);
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [storagePath]);

  const angleOf = (q: number, t: number) => ((q * 90 + t) * Math.PI) / 180;
  const angle = angleOf(quarter, tilt);

  /** Lo que ocupa el marco medido en los ejes de la imagen girada. */
  function frameExtent(a: number) {
    const c = Math.abs(Math.cos(a));
    const s = Math.abs(Math.sin(a));
    return { w: FRAME_W * c + FRAME_H * s, h: FRAME_W * s + FRAME_H * c };
  }
  function baseScaleFor(a: number) {
    if (!natural) return 1;
    const ext = frameExtent(a);
    return Math.max(ext.w / natural.w, ext.h / natural.h) * COVER_SLACK;
  }

  const scale = baseScaleFor(angle) * zoom;
  const dw = natural ? natural.w * scale : 0;
  const dh = natural ? natural.h * scale : 0;

  /**
   * Limita el desplazamiento para que el marco quede siempre dentro de la
   * imagen: se mide en los ejes de la imagen girada, donde es un rectángulo.
   */
  function clamp(o: { x: number; y: number }, z = zoom, a = angle) {
    if (!natural) return o;
    const s = baseScaleFor(a) * z;
    const ext = frameExtent(a);
    const maxU = Math.max(0, (natural.w * s - ext.w) / 2);
    const maxV = Math.max(0, (natural.h * s - ext.h) / 2);
    const c = Math.cos(a);
    const sn = Math.sin(a);
    const u = Math.min(maxU, Math.max(-maxU, o.x * c + o.y * sn));
    const v = Math.min(maxV, Math.max(-maxV, -o.x * sn + o.y * c));
    return { x: u * c - v * sn, y: u * sn + v * c };
  }

  function applyZoom(next: number) {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    setZoom(z);
    setOffset((o) => clamp(o, z));
  }

  function applyTilt(next: number) {
    const t = Math.round(Math.min(MAX_TILT, Math.max(-MAX_TILT, next)) * 10) / 10;
    setTilt(t);
    setOffset((o) => clamp(o, zoom, angleOf(quarter, t)));
  }

  function rotate90() {
    const q = (quarter + 1) % 4;
    setQuarter(q);
    setOffset((o) => clamp(o, zoom, angleOf(q, tilt)));
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
  }
  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    setOffset(clamp({ x: d.ox + e.clientX - d.x, y: d.oy + e.clientY - d.y }));
  }
  function onPointerUp() {
    drag.current = null;
  }
  function onWheel(e: WheelEvent<HTMLDivElement>) {
    applyZoom(zoom * (e.deltaY < 0 ? 1.06 : 1 / 1.06));
  }

  function reset() {
    setZoom(START_ZOOM);
    setOffset({ x: 0, y: 0 });
    setQuarter(0);
    setTilt(0);
  }

  /** Igual que confirm() + normalizeToPhotocard() de la app. */
  async function render(): Promise<AdjustResult> {
    const img = imgRef.current;
    if (!img || !natural) throw new Error('La imagen aún no carga.');
    // Ancho del marco en píxeles de la original: hasta ahí se puede guardar sin inventar detalle.
    const width = Math.max(1, Math.round(Math.min(ADJUST_MAX_WIDTH, FRAME_W / scale)));
    const height = Math.max(1, Math.round(width * (FRAME_H / FRAME_W)));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('El navegador no permite generar la imagen.');
    ctx.imageSmoothingQuality = 'high';
    // Lo mismo que se ve en el marco: centro + desplazamiento, giro y escala.
    const k = width / FRAME_W;
    ctx.translate(width / 2, height / 2);
    ctx.scale(k, (height / FRAME_H));
    ctx.translate(offset.x, offset.y);
    ctx.rotate(angle);
    ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, outputType, ADJUST_JPEG_QUALITY));
    if (!blob) throw new Error('No se pudo generar la imagen.');
    return { blob, width, height };
  }

  async function save(approve: boolean) {
    setBusy(approve ? 'approve' : 'save');
    setError(null);
    try {
      await onSave(await render(), approve);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error guardando el ajuste');
    } finally {
      setBusy(null);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 bg-black/70 flex items-start sm:items-center justify-center p-2 sm:p-4 overflow-y-auto" onClick={() => !busy && onClose()}>
      <div className="admin-card p-4 sm:p-6 w-full max-w-3xl space-y-4 !rounded-3xl sm:!rounded-[2rem]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-bold text-white">Ajustar encuadre · {title}</h3>
            {subtitle && <p className="text-xs text-violet-100/70 mt-0.5">{subtitle}</p>}
          </div>
          <button onClick={onClose} disabled={Boolean(busy)} className="text-violet-100/70 hover:text-white"><X size={18} /></button>
        </div>

        <div className="flex flex-wrap justify-center gap-4 sm:gap-6">
          <div className="space-y-1.5 order-2 sm:order-none">
            <div className="text-xs font-bold text-violet-100/80">{currentLabel}</div>
            <div className="rounded-xl bg-black/25 flex items-center justify-center overflow-hidden" style={{ width: FRAME_W, height: FRAME_H }}>
              {currentUrl ? (
                <img src={currentUrl} alt="Actual" className="w-full h-full object-contain" />
              ) : (
                <span className="text-xs text-violet-100/40">Sin imagen</span>
              )}
            </div>
          </div>

          <div className="space-y-1.5 order-1 sm:order-none">
            <div className="text-xs font-bold text-violet-100/80" style={{ maxWidth: FRAME_W }}>Nueva (arrastra para mover; zoom con la rueda; endereza con el giro)</div>
            <div
              className="relative rounded-xl bg-black/40 overflow-hidden cursor-grab active:cursor-grabbing touch-none select-none ring-2 ring-fuchsia-400/70"
              style={{ width: FRAME_W, height: FRAME_H }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onWheel={onWheel}
            >
              {src ? (
                <img
                  ref={imgRef}
                  src={src}
                  alt="Aporte"
                  draggable={false}
                  onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
                  className="absolute max-w-none pointer-events-none"
                  style={natural ? {
                    width: dw, height: dh, left: FRAME_W / 2 - dw / 2 + offset.x, top: FRAME_H / 2 - dh / 2 + offset.y,
                    transform: angle ? `rotate(${angle}rad)` : undefined,
                  } : { opacity: 0 }}
                />
              ) : (
                !error && <div className="absolute inset-0 flex items-center justify-center"><Loader2 className="animate-spin text-violet-100/60" /></div>
              )}
              {grid && natural && (
                // Cuadrícula para comparar los bordes de la photocard con líneas rectas.
                <div
                  className="absolute inset-0 pointer-events-none"
                  style={{
                    backgroundImage: 'linear-gradient(to right, rgba(255,255,255,.35) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,.35) 1px, transparent 1px)',
                    backgroundSize: `${FRAME_W / 6}px ${FRAME_H / 9}px`,
                    backgroundPosition: '-0.5px -0.5px',
                  }}
                />
              )}
            </div>
            <div className="flex items-center gap-2" style={{ width: FRAME_W }}>
              <button type="button" className="icon-btn !p-1.5" onClick={() => applyZoom(zoom - 0.1)} disabled={!natural}><Minus size={14} /></button>
              <input
                type="range"
                min={MIN_ZOOM}
                max={MAX_ZOOM}
                step={0.01}
                value={zoom}
                onChange={(e) => applyZoom(Number(e.target.value))}
                className="flex-1 accent-fuchsia-500"
                disabled={!natural}
              />
              <button type="button" className="icon-btn !p-1.5" onClick={() => applyZoom(zoom + 0.1)} disabled={!natural}><Plus size={14} /></button>
              <button type="button" className="icon-btn !p-1.5" onClick={reset} disabled={!natural} title="Restablecer zoom, posición y giro"><RotateCcw size={14} /></button>
            </div>
            <div className="flex items-center gap-2" style={{ width: FRAME_W }}>
              <button type="button" className="icon-btn !p-1.5" onClick={() => applyTilt(tilt - TILT_STEP)} disabled={!natural} title={`Girar ${TILT_STEP}° a la izquierda`}><Minus size={14} /></button>
              <input
                type="range"
                min={-MAX_TILT}
                max={MAX_TILT}
                step={0.1}
                value={tilt}
                onChange={(e) => applyTilt(Number(e.target.value))}
                onDoubleClick={() => applyTilt(0)}
                className="flex-1 accent-fuchsia-500"
                disabled={!natural}
                title="Enderezar (doble clic: 0°)"
              />
              <button type="button" className="icon-btn !p-1.5" onClick={() => applyTilt(tilt + TILT_STEP)} disabled={!natural} title={`Girar ${TILT_STEP}° a la derecha`}><Plus size={14} /></button>
              <button type="button" className="icon-btn !p-1.5" onClick={rotate90} disabled={!natural} title="Girar 90°"><RotateCw size={14} /></button>
              <button type="button" className={`icon-btn !p-1.5 ${grid ? '!bg-fuchsia-500/40 text-white' : ''}`} onClick={() => setGrid((g) => !g)} title="Cuadrícula"><Grid3x3 size={14} /></button>
            </div>
            <div className="text-[11px] text-violet-100/60">
              {zoom.toFixed(2)}× · giro {(quarter * 90 + tilt).toLocaleString('es-CL', { maximumFractionDigits: 1 })}° · se guarda en {outputType === 'image/jpeg' ? 'JPEG' : outputType === 'image/png' ? 'PNG' : 'WebP'} de máx. {ADJUST_MAX_WIDTH}×{ADJUST_MAX_WIDTH * 1.5}
            </div>
          </div>
        </div>

        {error && <p className="text-sm text-red-300">{error}</p>}

        <div className="flex flex-wrap gap-2 sm:gap-3 [&>button]:min-w-[140px]">
          <button type="button" className="flex-1 btn-secondary" onClick={onClose} disabled={Boolean(busy)}>Cancelar</button>
          <button type="button" className="flex-1 btn-secondary disabled:opacity-60" onClick={() => save(false)} disabled={Boolean(busy) || !natural}>
            {busy === 'save' ? <Loader2 size={15} className="animate-spin" /> : null} Guardar ajuste
          </button>
          <button type="button" className="flex-1 btn-primary disabled:opacity-60" onClick={() => save(true)} disabled={Boolean(busy) || !natural}>
            {busy === 'approve' ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} {approveLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
