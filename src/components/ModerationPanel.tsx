import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Ban, Check, Crop, Filter, Flag, ImageUp, Inbox, Loader2, RefreshCw, Replace, ShieldCheck, X } from 'lucide-react';
import { supabase } from '../lib/supabase';
import {
  ADJUST_MAX_WIDTH, CARD_IMAGE_COLUMNS, REVIEW_BUCKET, adjustPendingImage, imageUrlFor, outputTypeForPath, overwriteReviewImage,
  shrinkApprovedImage, shrinkReviewImage, COMMUNITY_BUCKET, moderateCardImage, moderateCardSubmission, signedReviewUrls,
  previousRestorable, restoreCardImage, type ApproveMode,
} from '../lib/cardImages';
import type {
  Album, AlbumVersion, Card, CardCategory, CardImage, CardSet, CardSubmission, CollectionType, ImageReport, ReportStatus,
} from '../types';
import { BTS_MEMBERS } from '../data/members';
import { ImageAdjustModal, type AdjustResult } from './ImageAdjustModal';

type Props = {
  albums: Album[];
  versions: AlbumVersion[];
  categories: CardCategory[];
  cardSets: CardSet[];
  cards: Card[];
  cardImages: CardImage[];
  collectionTypes: CollectionType[];
  onChanged: () => Promise<void>;
};

type Section = 'images' | 'reports' | 'submissions';

const PAGE = 24;

/** Máximo de elementos por grupo al aprobar o rechazar en grupo: grupos chicos a propósito. */
const BULK_MAX = 20;

type BulkProgress = { label: string; done: number; total: number };

const REJECT_PRESETS = [
  'No corresponde a esta card',
  'Imagen de baja calidad o borrosa',
  'No mejora la imagen actual',
  'Imagen duplicada',
  'No muestra la photocard completa',
  'Reflejos o sombras que dificultan verla',
  'Mal orientada o mal recortada',
  'Tiene marca de agua o texto encima',
  'Contenido inapropiado',
];

const REPLACE_PRESETS = ['Más nítida', 'Mejor resolución', 'Sin reflejos', 'Mejor recorte', 'Colores más fieles'];

const SUBMISSION_REJECT_PRESETS = [
  'La card ya existe en el catálogo',
  'No es una photocard oficial',
  'Imagen de baja calidad',
  'Faltan datos para identificarla',
];

const REPORT_REASON_LABEL: Record<string, string> = {
  wrong_card: 'Card incorrecta',
  duplicate: 'Duplicada',
  copyright: 'Copyright',
  inappropriate: 'Inapropiada',
  low_quality: 'Baja calidad',
  other: 'Otro',
};

const REPORT_STATUS_LABEL: Record<ReportStatus, string> = {
  open: 'Abierto',
  resolved_kept: 'Resuelto: se mantuvo',
  resolved_removed: 'Resuelto: se retiró',
  dismissed: 'Descartado',
};

function fmtDate(iso: string | null | undefined) {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' });
}

// ---------------------------------------------------------------------------
// Filtros por card (tipo, álbum, versión, categoría, miembro, lado)
// ---------------------------------------------------------------------------

type Filters = {
  typeId: string;
  albumId: string;
  versionId: string;
  categoryId: string;
  member: string;
  side: '' | 'front' | 'back';
  /** Fecha de envío (YYYY-MM-DD, hora local), ambos extremos incluidos. */
  dateFrom: string;
  dateTo: string;
};

type AdjustMeta = { width: number; height: number; byte_size: number };

const EMPTY_FILTERS: Filters = { typeId: '', albumId: '', versionId: '', categoryId: '', member: '', side: '', dateFrom: '', dateTo: '' };

/** YYYY-MM-DD de hoy (o hace `daysAgo` días) en hora local. */
function localDay(daysAgo = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Inicio del día local en ISO; con `nextDay`, el inicio del día siguiente (para un "hasta" inclusivo). */
function dayStartIso(day: string, nextDay = false) {
  const d = new Date(`${day}T00:00:00`);
  if (nextDay) d.setDate(d.getDate() + 1);
  return d.toISOString();
}

const MEMBER_ORDER = [...BTS_MEMBERS.map((m) => m.member as string), 'Group'];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = any;

/**
 * Aplica los filtros de card a una consulta. `cardPrefix` es la ruta al embed
 * de cards ('cards.' para card_images, 'card_images.cards.' para reportes, ''
 * para card_submissions, que tiene las columnas propias). `sidePrefix` igual
 * para la columna side; null si la tabla no tiene lado.
 */
function applyFilters(q: AnyQuery, f: Filters, typeAlbumIds: number[] | null, cardPrefix: string, sidePrefix: string | null): AnyQuery {
  if (f.albumId) q = q.eq(`${cardPrefix}album_id`, Number(f.albumId));
  // Las propuestas tienen su propio collection_type_id (y pueden no tener álbum si es no listado).
  else if (f.typeId && cardPrefix === '') q = q.eq('collection_type_id', Number(f.typeId));
  else if (typeAlbumIds) q = q.in(`${cardPrefix}album_id`, typeAlbumIds.length ? typeAlbumIds : [-1]);
  if (f.versionId) q = q.eq(`${cardPrefix}version_id`, Number(f.versionId));
  if (f.categoryId) q = q.eq(`${cardPrefix}category_id`, Number(f.categoryId));
  if (f.member) q = q.eq(`${cardPrefix}member`, f.member);
  if (f.side && sidePrefix !== null) q = q.eq(`${sidePrefix}side`, f.side);
  // Fecha de envío: created_at de la tabla principal (aporte, reporte o propuesta).
  if (f.dateFrom) q = q.gte('created_at', dayStartIso(f.dateFrom));
  if (f.dateTo) q = q.lt('created_at', dayStartIso(f.dateTo, true));
  return q;
}

function activeFilterCount(f: Filters) {
  const { dateFrom, dateTo, ...rest } = f;
  return Object.values(rest).filter(Boolean).length + (dateFrom || dateTo ? 1 : 0);
}

/** Pide un motivo (obligatorio) antes de una acción destructiva. */
type ReasonPrompt = {
  title: string;
  description: string;
  confirmLabel: string;
  presets?: string[];
  danger?: boolean;
  optional?: boolean;
  run: (reason: string) => Promise<void>;
};

export function ModerationPanel({ albums, versions, categories, cardSets, cards, cardImages, collectionTypes, onChanged }: Props) {
  const [section, setSection] = useState<Section>('images');
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [counts, setCounts] = useState({ images: 0, reports: 0, submissions: 0 });
  const [prompt, setPrompt] = useState<ReasonPrompt | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const cardsById = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const albumsById = useMemo(() => new Map(albums.map((a) => [a.id, a])), [albums]);
  const versionsById = useMemo(() => new Map(versions.map((v) => [v.id, v])), [versions]);
  const categoriesById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const setsById = useMemo(() => new Map(cardSets.map((s) => [s.id, s])), [cardSets]);

  /** Álbumes del tipo elegido (solo se usa si no hay un álbum puntual). */
  const typeAlbumIds = useMemo(
    () => (filters.typeId ? albums.filter((a) => String(a.collection_type_id) === filters.typeId).map((a) => a.id) : null),
    [albums, filters.typeId],
  );

  /** Imagen publicada hoy por card y lado, para comparar con el aporte. */
  const currentByCardSide = useMemo(() => {
    const order: Record<string, number> = { community: 0, admin: 1, legacy: 2 };
    const m = new Map<string, CardImage>();
    for (const img of cardImages) {
      if (img.status !== 'approved' || !img.is_primary) continue;
      const key = `${img.card_id}:${img.side}`;
      const prev = m.get(key);
      if (!prev || order[img.source_type] < order[prev.source_type]) m.set(key, img);
    }
    return m;
  }, [cardImages]);

  const refreshCounts = useCallback(async () => {
    const [img, rep, sub] = await Promise.all([
      applyFilters(
        supabase.from('card_images').select('id, cards!inner(id)', { count: 'exact', head: true }).eq('status', 'pending'),
        filters, typeAlbumIds, 'cards.', '',
      ),
      applyFilters(
        supabase.from('image_reports').select('id, card_images!inner(id, cards!inner(id))', { count: 'exact', head: true }).eq('status', 'open'),
        filters, typeAlbumIds, 'card_images.cards.', 'card_images.',
      ),
      applyFilters(
        supabase.from('card_submissions').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
        filters, typeAlbumIds, '', null,
      ),
    ]);
    setCounts({ images: img.count ?? 0, reports: rep.count ?? 0, submissions: sub.count ?? 0 });
  }, [filters, typeAlbumIds]);

  useEffect(() => { void refreshCounts(); }, [refreshCounts]);

  function cardLabel(cardId: number) {
    const c = cardsById.get(cardId);
    if (!c) return `Card #${cardId}`;
    const album = albumsById.get(c.album_id);
    return `${c.card_name} · ${album?.short_name || album?.name || ''}`;
  }

  async function afterAction(text: string) {
    setNotice({ kind: 'ok', text });
    await Promise.all([refreshCounts(), onChanged()]);
  }

  const shared = { cardsById, albumsById, versionsById, categoriesById, setsById, currentByCardSide, cardLabel, setPrompt, setNotice, afterAction, filters, typeAlbumIds };

  return (
    <div className="admin-card p-3 sm:p-6 min-w-0 space-y-4 !rounded-3xl sm:!rounded-[2rem]">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-black text-white flex items-center gap-2"><ShieldCheck size={20} /> Moderación</h2>
        <div className="grid grid-cols-3 gap-1.5 w-full sm:flex sm:w-auto sm:flex-wrap">
          <SectionButton active={section === 'images'} onClick={() => setSection('images')} icon={<ImageUp size={14} />} label="Imágenes" count={counts.images} />
          <SectionButton active={section === 'reports'} onClick={() => setSection('reports')} icon={<Flag size={14} />} label="Reportes" count={counts.reports} />
          <SectionButton active={section === 'submissions'} onClick={() => setSection('submissions')} icon={<Inbox size={14} />} label="Propuestas" count={counts.submissions} />
        </div>
      </div>

      <FilterBar
        filters={filters}
        setFilters={setFilters}
        albums={albums}
        versions={versions}
        categories={categories}
        cards={cards}
        collectionTypes={collectionTypes}
        showSide={section !== 'submissions'}
        total={counts[section]}
        totalLabel={section === 'images' ? 'aportes pendientes' : section === 'reports' ? 'reportes abiertos' : 'propuestas pendientes'}
      />

      {notice && (
        <div className={`rounded-2xl px-4 py-3 text-sm flex items-start justify-between gap-3 ${notice.kind === 'ok' ? 'bg-emerald-500/15 text-emerald-100' : 'bg-red-500/15 text-red-100'}`}>
          <span className="whitespace-pre-line">{notice.text}</span>
          <button onClick={() => setNotice(null)}><X size={14} /></button>
        </div>
      )}

      {section === 'images' && <PendingImages {...shared} />}
      {section === 'reports' && <Reports {...shared} />}
      {section === 'submissions' && <Submissions {...shared} />}

      {prompt && <ReasonModal prompt={prompt} onClose={() => setPrompt(null)} />}
    </div>
  );
}

type Shared = {
  cardsById: Map<number, Card>;
  albumsById: Map<number, Album>;
  versionsById: Map<number, AlbumVersion>;
  categoriesById: Map<number, CardCategory>;
  setsById: Map<number, CardSet>;
  currentByCardSide: Map<string, CardImage>;
  cardLabel: (cardId: number) => string;
  setPrompt: (p: ReasonPrompt | null) => void;
  setNotice: (n: { kind: 'ok' | 'error'; text: string } | null) => void;
  afterAction: (text: string) => Promise<void>;
  filters: Filters;
  typeAlbumIds: number[] | null;
};

// ---------------------------------------------------------------------------
// Imágenes pendientes (aportes de la comunidad)
// ---------------------------------------------------------------------------

function PendingImages({ cardsById, currentByCardSide, cardLabel, setPrompt, setNotice, afterAction, filters, typeAlbumIds }: Shared) {
  const [rows, setRows] = useState<CardImage[]>([]);
  const [urls, setUrls] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [handleFilter, setHandleFilter] = useState('');
  const [adjusting, setAdjusting] = useState<CardImage | null>(null);
  const [bulk, setBulk] = useState<BulkProgress | null>(null);
  const sel = useSelection(useMemo(() => rows.map((r) => r.id), [rows]));

  const load = useCallback(async (offset = 0) => {
    setLoading(true);
    try {
      let q = supabase
        .from('card_images')
        .select(`${CARD_IMAGE_COLUMNS}, cards!inner(id)`)
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .range(offset, offset + PAGE - 1);
      if (handleFilter.trim()) q = q.ilike('contributor_handle', `%${handleFilter.trim()}%`);
      q = applyFilters(q, filters, typeAlbumIds, 'cards.', '');
      const { data, error } = await q;
      if (error) throw error;
      const page = (data || []) as unknown as CardImage[];
      const signed = await signedReviewUrls(page.map((r) => r.storage_path));
      setUrls((prev) => (offset === 0 ? signed : new Map([...prev, ...signed])));
      setRows((prev) => (offset === 0 ? page : [...prev, ...page]));
      setHasMore(page.length === PAGE);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Error cargando imágenes' });
    } finally {
      setLoading(false);
    }
  }, [handleFilter, setNotice, filters, typeAlbumIds]);

  useEffect(() => { void load(0); }, [load]);

  /** La imagen community vigente de ese lado: es la que tiene los 0,5 puntos. */
  function communityCurrent(img: CardImage) {
    const cur = currentByCardSide.get(`${img.card_id}:${img.side}`);
    return cur && cur.source_type === 'community' ? cur : null;
  }

  /** Reduce a máx. 400 px si hace falta, aprueba y la saca de la lista. Lanza si falla. */
  async function approveOne(img: CardImage, mode: ApproveMode, note?: string) {
    // Se publica en máx. 400 px: si el aporte es más grande se reduce antes.
    if (!img.width || img.width > ADJUST_MAX_WIDTH) {
      const small = await shrinkReviewImage(img.storage_path);
      if (small) img = { ...img, ...(await adjustPendingImage(img, small.blob, small.width, small.height)) };
    }
    await moderateCardImage({ action: 'approve', cardImageId: img.id, mode, note });
    setRows((r) => r.filter((x) => x.id !== img.id));
  }

  function sideLabel(img: CardImage) {
    return `${cardLabel(img.card_id)} (${img.side === 'back' ? 'reverso' : 'frente'})`;
  }

  /**
   * Aprueba el grupo: los nuevos aportes tal cual y, si hay reemplazos por
   * calidad, primero pide una nota que se usa igual para todos ellos.
   */
  function bulkApprove() {
    const list = rows.filter((r) => sel.selected.has(r.id));
    const replaces = list.filter((r) => communityCurrent(r)).length;
    if (!replaces) { void runBulkApprove(list); return; }
    const news = list.length - replaces;
    setPrompt({
      title: `Aprobar ${list.length}: ${replaces} reemplazo${replaces === 1 ? '' : 's'} por calidad${news ? ` y ${news} nuevo${news === 1 ? '' : 's'}` : ''}`,
      description:
        `La nota se usa igual para los ${replaces} reemplazo${replaces === 1 ? '' : 's'}. En cada uno la nueva pasa a ser la vigente y los 0,5 puntos de ese lado ` +
        'pasan a quien subió la nueva (si es la misma persona, conserva los suyos). Úsalo solo si todas son claramente mejores.',
      confirmLabel: `Aprobar ${list.length}`,
      presets: REPLACE_PRESETS,
      // Cierra el modal enseguida para que se vea el avance en la barra.
      run: async (note) => { void runBulkApprove(list, note); },
    });
  }

  async function runBulkApprove(list: CardImage[], replaceNote?: string) {
    const skipped: CardImage[] = [];
    const failed: { img: CardImage; msg: string }[] = [];
    const approvedSides = new Set<string>();
    let okNew = 0;
    let okReplace = 0;
    setBulk({ label: 'Aprobando', done: 0, total: list.length });
    for (const [i, img] of list.entries()) {
      const key = `${img.card_id}:${img.side}`;
      // Dos del mismo lado en un grupo: no sé cuál es mejor, así que la segunda se salta.
      if (approvedSides.has(key)) {
        skipped.push(img);
      } else {
        const isReplace = Boolean(communityCurrent(img));
        try {
          await approveOne(img, isReplace ? 'replace' : 'new', isReplace ? replaceNote : undefined);
          approvedSides.add(key);
          if (isReplace) okReplace++;
          else okNew++;
        } catch (err) {
          failed.push({ img, msg: err instanceof Error ? err.message : 'error' });
        }
      }
      setBulk({ label: 'Aprobando', done: i + 1, total: list.length });
    }
    setBulk(null);
    sel.setSelected(new Set([...skipped, ...failed.map((f) => f.img)].map((x) => x.id)));
    const parts = [`Grupo aprobado: ${okNew} nuevo${okNew === 1 ? '' : 's'} aporte${okNew === 1 ? '' : 's'}`];
    if (okReplace) parts.push(` y ${okReplace} reemplazo${okReplace === 1 ? '' : 's'} por calidad («${replaceNote}»)`);
    const text = bulkSummary(
      `${parts.join('')}.`,
      skipped.map(sideLabel), 'otra del mismo lado ya se aprobó en este grupo',
      failed.map((f) => `${sideLabel(f.img)}: ${f.msg}`),
    );
    await afterAction(text);
    if (failed.length) setNotice({ kind: 'error', text });
  }

  function bulkReject() {
    const list = rows.filter((r) => sel.selected.has(r.id));
    setPrompt({
      title: `Rechazar ${list.length} aporte${list.length === 1 ? '' : 's'}`,
      description: 'Se usa el mismo motivo para todas. Lo ve cada persona que subió una.',
      confirmLabel: `Rechazar ${list.length}`,
      presets: REJECT_PRESETS,
      danger: true,
      // Cierra el modal enseguida para que se vea el avance en la barra.
      run: async (reason) => { void runBulkReject(list, reason); },
    });
  }

  async function runBulkReject(list: CardImage[], reason: string) {
    const failed: { img: CardImage; msg: string }[] = [];
    setBulk({ label: 'Rechazando', done: 0, total: list.length });
    for (const [i, img] of list.entries()) {
      try {
        await moderateCardImage({ action: 'reject', cardImageId: img.id, reason });
        setRows((r) => r.filter((x) => x.id !== img.id));
      } catch (err) {
        failed.push({ img, msg: err instanceof Error ? err.message : 'error' });
      }
      setBulk({ label: 'Rechazando', done: i + 1, total: list.length });
    }
    setBulk(null);
    sel.setSelected(new Set(failed.map((f) => f.img.id)));
    const ok = list.length - failed.length;
    const text = bulkSummary(`Grupo rechazado: ${ok} aporte${ok === 1 ? '' : 's'} («${reason}»).`, [], '', failed.map((f) => `${sideLabel(f.img)}: ${f.msg}`));
    await afterAction(text);
    if (failed.length) setNotice({ kind: 'error', text });
  }

  async function approve(img: CardImage, mode: ApproveMode, note?: string) {
    if (busyId != null || bulk) return; // un clic a la vez: el doble clic dejó la card 2186 sin reverso
    setBusyId(img.id);
    try {
      await approveOne(img, mode, note);
      const side = img.side === 'back' ? 'reverso' : 'frente';
      await afterAction(mode === 'replace'
        ? `Reemplazo por calidad aprobado: ${cardLabel(img.card_id)} (${side}). Los 0,5 puntos pasan a @${img.contributor_handle || 'sin usuario'}.`
        : `Aprobado como nuevo aporte: ${cardLabel(img.card_id)} (${side}).`);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'No se pudo aprobar' });
    } finally {
      setBusyId(null);
    }
  }

  function approveReplace(img: CardImage) {
    const cur = communityCurrent(img);
    const own = cur && cur.contributed_by === img.contributed_by;
    setPrompt({
      title: 'Aprobar reemplazo por calidad',
      description: own
        ? `@${img.contributor_handle || 'sin usuario'} mejora su propia imagen: conserva sus 0,5 puntos, no suma más.`
        : `La nueva pasa a ser la imagen vigente y los 0,5 puntos de este lado pasan de @${cur?.contributor_handle || 'sin usuario'} a @${img.contributor_handle || 'sin usuario'}. ` +
          'Úsalo solo si es claramente mejor; si es equivalente, rechaza con "No mejora la imagen actual".',
      confirmLabel: 'Aprobar reemplazo',
      presets: REPLACE_PRESETS,
      run: async (note) => {
        await approve(img, 'replace', note);
      },
    });
  }

  /** Guarda el re-encuadre (y opcionalmente aprueba). Lanza para que el modal muestre el error. */
  async function saveAdjust(img: CardImage, result: AdjustResult, andApprove: boolean) {
    const patch = await adjustPendingImage(img, result.blob, result.width, result.height);
    const updated = { ...img, ...patch };
    setUrls((prev) => new Map(prev).set(patch.storage_path, URL.createObjectURL(result.blob)));
    setRows((r) => r.map((x) => (x.id === img.id ? updated : x)));
    if (andApprove) {
      if (communityCurrent(img)) approveReplace(updated);
      else await approve(updated, 'new');
    } else {
      setNotice({ kind: 'ok', text: `Encuadre ajustado: ${cardLabel(img.card_id)} (${result.width}×${result.height}).` });
    }
  }

  function reject(img: CardImage) {
    setPrompt({
      title: 'Rechazar aporte',
      description: `${cardLabel(img.card_id)} · @${img.contributor_handle || 'sin usuario'}. El motivo lo ve quien la subió.`,
      confirmLabel: 'Rechazar',
      presets: REJECT_PRESETS,
      danger: true,
      run: async (reason) => {
        await moderateCardImage({ action: 'reject', cardImageId: img.id, reason });
        setRows((r) => r.filter((x) => x.id !== img.id));
        await afterAction(`Rechazada: ${cardLabel(img.card_id)}.`);
      },
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3 items-center">
        <input className="input sm:max-w-xs !mt-0 !py-2.5" placeholder="Filtrar por @usuario" value={handleFilter} onChange={(e) => setHandleFilter(e.target.value)} />
        <button className="btn-secondary" onClick={() => load(0)} disabled={loading || bulk != null}><RefreshCw size={14} /> Recargar</button>
        {rows.length > 0 && (
          <button className="btn-secondary" onClick={sel.selectVisible} disabled={bulk != null || sel.selected.size >= Math.min(BULK_MAX, rows.length)}>
            <Check size={14} /> Seleccionar visibles (máx. {BULK_MAX})
          </button>
        )}
        <p className="text-xs text-violet-100/60">
          Se muestran las más antiguas primero. Aprobar reduce la imagen a máx. 400×600 (JPEG 85 %) y la publica como imagen vigente.
          Si el lado ya tiene imagen de la comunidad, solo se aprueba como <b>reemplazo por calidad</b> (los 0,5 puntos cambian de dueña); si no es claramente mejor, se rechaza.
          No apruebes imágenes de baja calidad solo porque el lado está vacío.
        </p>
      </div>

      <ShrinkApproved setNotice={setNotice} />

      {rows.length === 0 && !loading && <p className="text-violet-100/70">No hay aportes pendientes. 🎉</p>}

      <div className="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {rows.map((img) => {
          const card = cardsById.get(img.card_id);
          const current = currentByCardSide.get(`${img.card_id}:${img.side}`);
          const currentUrl = current ? imageUrlFor(current) : null;
          const pendingUrl = urls.get(img.storage_path) ?? null;
          const isReplace = current?.source_type === 'community';
          const busy = busyId != null || bulk != null;
          const checked = sel.selected.has(img.id);
          return (
            <div key={img.id} className={`rounded-3xl border p-3 sm:p-4 space-y-3 min-w-0 ${checked ? 'border-fuchsia-400/70 bg-fuchsia-500/10' : 'border-violet-200/15 bg-white/5'}`}>
              <div className="flex items-start gap-3">
                <SelectBox checked={checked} disabled={busy || (!checked && sel.selected.size >= BULK_MAX)} onChange={() => sel.toggle(img.id)} />
                <div className="min-w-0">
                  <div className="font-bold text-white">{cardLabel(img.card_id)}</div>
                  <div className="text-xs text-violet-100/60 font-mono">{card?.code}</div>
                  <div className="text-xs text-violet-100/70 mt-1">
                    {img.side === 'back' ? 'Reverso' : 'Frente'} · @{img.contributor_handle || 'sin usuario'} · {fmtDate(img.created_at)}
                    {img.width && img.height ? ` · ${img.width}×${img.height}` : ''}
                  </div>
                </div>
              </div>
              <div className={`rounded-lg px-2 py-1 text-[11px] font-bold ${isReplace ? 'bg-amber-500/20 text-amber-100' : 'bg-emerald-500/15 text-emerald-100'}`}>
                {isReplace
                  ? `Posible reemplazo: el lado ya tiene imagen de @${current?.contributor_handle || 'sin usuario'}${current?.contributed_by === img.contributed_by ? ' (la misma persona)' : ''}`
                  : 'Nuevo aporte: completa un lado sin imagen de la comunidad'}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Thumb
                  label={current ? `Vigente (${current.source_type}${current.width ? ` · ${current.width}×${current.height}` : ''}${current.byte_size ? ` · ${Math.round(current.byte_size / 1024)} kB` : ''})` : 'Vigente: sin imagen'}
                  url={currentUrl}
                />
                <Thumb
                  label={`Nueva${img.width ? ` · ${img.width}×${img.height}` : ''}${img.byte_size ? ` · ${Math.round(img.byte_size / 1024)} kB` : ''}`}
                  url={pendingUrl}
                />
              </div>
              <div className="flex gap-2 flex-wrap">
                <button className="flex-1 sm:flex-none btn-secondary !py-2" disabled={busy} onClick={() => setAdjusting(img)} title="Ajustar encuadre">
                  <Crop size={15} /> Ajustar
                </button>
                {isReplace ? (
                  <button className="order-first sm:order-none basis-full sm:basis-auto flex-1 btn-primary !py-2.5 sm:!py-2 disabled:opacity-60" disabled={busy} onClick={() => approveReplace(img)} title="Solo si es claramente mejor que la vigente">
                    {busyId === img.id ? <Loader2 size={15} className="animate-spin" /> : <Replace size={15} />} Reemplazo por calidad
                  </button>
                ) : (
                  <button className="order-first sm:order-none basis-full sm:basis-auto flex-1 btn-primary !py-2.5 sm:!py-2 disabled:opacity-60" disabled={busy} onClick={() => approve(img, 'new')}>
                    {busyId === img.id ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} Aprobar nuevo aporte
                  </button>
                )}
                <button className="flex-1 btn-secondary text-red-200" disabled={busy} onClick={() => reject(img)}>
                  <X size={15} /> Rechazar
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {loading && <p className="text-violet-100/60 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Cargando…</p>}
      {hasMore && !loading && <button className="btn-secondary" onClick={() => load(rows.length)}>Cargar más</button>}

      {(() => {
        const picked = rows.filter((r) => sel.selected.has(r.id));
        const replaces = picked.filter((r) => communityCurrent(r)).length;
        return (
          <BulkBar
            count={picked.length}
            selectable={rows.length}
            progress={bulk}
            approveCount={picked.length}
            approveLabel={`Aprobar ${picked.length}`}
            hint={replaces ? `${replaces} de ${picked.length} ${replaces === 1 ? 'es reemplazo' : 'son reemplazos'} por calidad: al aprobar te pido una nota, la misma para todos.` : undefined}
            onSelectVisible={sel.selectVisible}
            onClear={sel.clear}
            onApprove={bulkApprove}
            onReject={bulkReject}
          />
        );
      })()}

      {adjusting && (() => {
        const current = currentByCardSide.get(`${adjusting.card_id}:${adjusting.side}`);
        return (
          <ImageAdjustModal
            title={cardLabel(adjusting.card_id)}
            subtitle={`${adjusting.side === 'back' ? 'Reverso' : 'Frente'} · @${adjusting.contributor_handle || 'sin usuario'}`}
            storagePath={adjusting.storage_path}
            currentUrl={current ? imageUrlFor(current) : null}
            currentLabel={current ? `Vigente (${current.source_type})` : 'Vigente: sin imagen'}
            approveLabel={current?.source_type === 'community' ? 'Guardar y reemplazar…' : 'Guardar y aprobar nuevo'}
            onClose={() => setAdjusting(null)}
            onSave={(result, andApprove) => saveAdjust(adjusting, result, andApprove)}
          />
        );
      })()}
    </div>
  );
}

/**
 * Herramienta de mantenimiento: reduce a 400 px las imágenes de la comunidad
 * que se aprobaron antes de que existiera ese límite. Solo aparece si quedan.
 */
function ShrinkApproved({ setNotice }: { setNotice: Shared['setNotice'] }) {
  const [rows, setRows] = useState<CardImage[] | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('card_images')
      .select(CARD_IMAGE_COLUMNS)
      .eq('source_type', 'community')
      .eq('status', 'approved')
      .eq('bucket_id', COMMUNITY_BUCKET)
      .or(`width.gt.${ADJUST_MAX_WIDTH},width.is.null`)
      .order('id');
    if (error) { setNotice({ kind: 'error', text: `No pude revisar las aprobadas: ${error.message}` }); return; }
    setRows((data || []) as unknown as CardImage[]);
  }, [setNotice]);

  useEffect(() => { void load(); }, [load]);

  async function run() {
    if (!rows?.length) return;
    const { data: auth } = await supabase.auth.getUser();
    const adminId = auth.user?.id;
    if (!adminId) { setNotice({ kind: 'error', text: 'Sesión expirada, vuelve a entrar.' }); return; }

    const errs: string[] = [];
    let before = 0;
    let after = 0;
    let changed = 0;
    setErrors([]);
    setProgress({ done: 0, total: rows.length });
    for (let i = 0; i < rows.length; i++) {
      const img = rows[i];
      try {
        const res = await shrinkApprovedImage(img, adminId);
        if (res) { changed++; before += res.before; after += res.byte_size; }
      } catch (err) {
        errs.push(`#${img.id} (card ${img.card_id}): ${err instanceof Error ? err.message : 'error'}`);
      }
      setProgress({ done: i + 1, total: rows.length });
    }
    setErrors(errs);
    setProgress(null);
    const kb = (n: number) => `${Math.round(n / 1024)} kB`;
    setNotice({
      kind: errs.length ? 'error' : 'ok',
      text: `Reducidas ${changed} de ${rows.length} a máx. ${ADJUST_MAX_WIDTH}×${ADJUST_MAX_WIDTH * 1.5}` +
        (changed ? ` (${kb(before)} → ${kb(after)})` : '') +
        (errs.length ? `. ${errs.length} con error, ver detalle abajo.` : '.'),
    });
    await load();
  }

  if (!rows || (rows.length === 0 && !errors.length)) return null;

  return (
    <div className="rounded-2xl border border-amber-300/30 bg-amber-500/10 p-3 space-y-2 text-sm text-amber-50">
      <div className="flex flex-wrap items-center gap-3">
        <span>
          Hay <b>{rows.length}</b> imagen{rows.length === 1 ? '' : 'es'} ya aprobada{rows.length === 1 ? '' : 's'} de más de {ADJUST_MAX_WIDTH} px.
          Se reemplazan en el mismo lugar por una versión de {ADJUST_MAX_WIDTH}×{ADJUST_MAX_WIDTH * 1.5} (JPEG 85 %) y el original
          se respalda en el bucket privado.
        </span>
        <button className="btn-primary !py-1.5 disabled:opacity-60 ml-auto" onClick={run} disabled={Boolean(progress) || rows.length === 0}>
          {progress ? <><Loader2 size={14} className="animate-spin" /> {progress.done}/{progress.total}</> : 'Reducir ahora'}
        </button>
      </div>
      {errors.length > 0 && (
        <ul className="text-xs text-red-200 list-disc pl-5">
          {errors.map((e) => <li key={e}>{e}</li>)}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Reportes de imágenes
// ---------------------------------------------------------------------------

function Reports({ cardsById, cardLabel, setPrompt, setNotice, afterAction, filters, typeAlbumIds }: Shared) {
  const [status, setStatus] = useState<ReportStatus | ''>('open');
  const [rows, setRows] = useState<ImageReport[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let q = supabase
        .from('image_reports')
        .select(`*, card_images!inner(${CARD_IMAGE_COLUMNS}, cards!inner(id))`)
        .order('created_at', { ascending: status === 'open' })
        .limit(200);
      if (status) q = q.eq('status', status);
      q = applyFilters(q, filters, typeAlbumIds, 'card_images.cards.', 'card_images.');
      const { data, error } = await q;
      if (error) throw error;
      setRows((data || []) as unknown as ImageReport[]);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Error cargando reportes' });
    } finally {
      setLoading(false);
    }
  }, [status, setNotice, filters, typeAlbumIds]);

  useEffect(() => { void load(); }, [load]);

  async function closeReport(report: ImageReport, next: 'resolved_kept' | 'dismissed', note: string) {
    const { data: auth } = await supabase.auth.getUser();
    const { error } = await supabase
      .from('image_reports')
      .update({
        status: next,
        resolved_by: auth.user?.id,
        resolved_at: new Date().toISOString(),
        resolution_note: note || null,
      })
      .eq('id', report.id)
      .eq('status', 'open');
    if (error) throw error;
  }

  function keep(report: ImageReport) {
    setPrompt({
      title: 'Mantener la imagen',
      description: 'El reporte se cierra y la imagen sigue publicada.',
      confirmLabel: 'Mantener',
      optional: true,
      run: async (note) => {
        await closeReport(report, 'resolved_kept', note);
        await load();
        await afterAction('Reporte cerrado: la imagen se mantiene.');
      },
    });
  }

  function dismiss(report: ImageReport) {
    setPrompt({
      title: 'Descartar reporte',
      description: 'Para reportes sin fundamento o spam. La imagen no cambia.',
      confirmLabel: 'Descartar',
      optional: true,
      run: async (note) => {
        await closeReport(report, 'dismissed', note);
        await load();
        await afterAction('Reporte descartado.');
      },
    });
  }

  function offerRestore(prev: CardImage) {
    setPrompt({
      title: 'Recuperar la imagen anterior',
      description:
        `Hay una imagen anterior válida de @${prev.contributor_handle || 'sin usuario'} para este lado (${fmtDate(prev.created_at)}). ` +
        'Si la recuperas vuelve a ser la vigente y, si es elegible para el concurso, recupera sus 0,5 puntos. Puedes cancelar y dejar el lado vacío.',
      confirmLabel: 'Recuperar',
      presets: ['La imagen retirada no era válida'],
      run: async (reason) => {
        await restoreCardImage(prev.id, reason);
        await afterAction(`Imagen anterior recuperada: ${cardLabel(prev.card_id)}.`);
      },
    });
  }

  function takedown(report: ImageReport) {
    const img = report.card_images;
    if (!img) return;
    setPrompt({
      title: 'Retirar la imagen',
      description:
        'Se borra el archivo, la card queda con "Imagen retirada" y el reporte se cierra como resuelto.' +
        (img.source_type === 'legacy' ? ' Al ser legacy, también se vacía cards.image_path (deja de verse en la Android 1.0.4).' : ''),
      confirmLabel: 'Retirar',
      presets: ['Reclamo de copyright', 'No corresponde a esta card', 'Contenido inapropiado'],
      danger: true,
      run: async (reason) => {
        await moderateCardImage({ action: 'takedown', cardImageId: img.id, reason, reportId: report.id });
        await load();
        await afterAction(`Imagen retirada: ${cardLabel(img.card_id)}.`);
        // Si era la vigente y había una anterior válida, ofrecer recuperarla.
        if (img.source_type === 'community' && img.is_primary) {
          const prev = await previousRestorable(img.card_id, img.side).catch(() => null);
          if (prev) setTimeout(() => offerRestore(prev), 0);
        }
      },
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3 items-center">
        <select className="input sm:max-w-xs !mt-0 !py-2.5 flex-1 sm:flex-none" value={status} onChange={(e) => setStatus(e.target.value as ReportStatus | '')}>
          <option value="open">Abiertos</option>
          <option value="resolved_removed">Resueltos: retirada</option>
          <option value="resolved_kept">Resueltos: mantenida</option>
          <option value="dismissed">Descartados</option>
          <option value="">Todos</option>
        </select>
        <button className="btn-secondary" onClick={load} disabled={loading}><RefreshCw size={14} /> Recargar</button>
      </div>

      {rows.length === 0 && !loading && <p className="text-violet-100/70">No hay reportes en este estado.</p>}

      <div className="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {rows.map((r) => {
          const img = r.card_images;
          const card = img ? cardsById.get(img.card_id) : undefined;
          const url = img && img.status === 'approved' && !img.taken_down_at ? imageUrlFor(img) : null;
          return (
            <div key={r.id} className="rounded-3xl border border-violet-200/15 bg-white/5 p-3 sm:p-4 space-y-3 min-w-0">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-bold text-white">{img ? cardLabel(img.card_id) : `Imagen #${r.card_image_id}`}</div>
                  <div className="text-xs text-violet-100/60 font-mono">{card?.code}</div>
                </div>
                <span className={`shrink-0 rounded-lg px-2 py-1 text-xs font-bold ${r.reason === 'copyright' ? 'bg-red-500/25 text-red-100' : 'bg-white/10'}`}>
                  {REPORT_REASON_LABEL[r.reason] || r.reason}
                </span>
              </div>
              <Thumb label={img ? `${img.source_type}${img.contributor_handle ? ` · @${img.contributor_handle}` : ''} · ${img.side === 'back' ? 'reverso' : 'frente'}` : ''} url={url} emptyText={img?.taken_down_at ? 'Retirada' : 'Sin imagen'} />
              {r.detail && <p className="text-sm text-violet-50 break-words">“{r.detail}”</p>}
              <div className="text-xs text-violet-100/60">
                {fmtDate(r.created_at)} · {REPORT_STATUS_LABEL[r.status]}
                {r.resolution_note && <> · Nota: {r.resolution_note}</>}
              </div>
              {r.status === 'open' && (
                <div className="flex gap-2 flex-wrap">
                  <button className="basis-full sm:basis-auto flex-1 btn-primary !py-2 bg-red-600 hover:bg-red-500" disabled={!img || img.status !== 'approved' || Boolean(img.taken_down_at)} onClick={() => takedown(r)}>
                    <Ban size={15} /> Retirar
                  </button>
                  <button className="flex-1 btn-secondary" onClick={() => keep(r)}><Check size={15} /> Mantener</button>
                  <button className="flex-1 btn-secondary" onClick={() => dismiss(r)}><X size={15} /> Descartar</button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {loading && <p className="text-violet-100/60 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Cargando…</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Propuestas de cards nuevas
// ---------------------------------------------------------------------------

function Submissions({ albumsById, versionsById, categoriesById, setsById, setPrompt, setNotice, afterAction, filters, typeAlbumIds }: Shared) {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [rows, setRows] = useState<CardSubmission[]>([]);
  const [urls, setUrls] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [adjusting, setAdjusting] = useState<{ s: CardSubmission; side: 'front' | 'back' } | null>(null);
  /**
   * Medidas reales de lo ajustado en esta sesión. La propuesta no se puede
   * actualizar desde acá, así que al aprobar se corrigen en card_images.
   */
  const adjusted = useRef(new Map<number, { front?: AdjustMeta; back?: AdjustMeta }>());
  const [bulk, setBulk] = useState<BulkProgress | null>(null);
  const pendingIds = useMemo(() => rows.filter((s) => s.status === 'pending').map((s) => s.id), [rows]);
  const sel = useSelection(pendingIds);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await applyFilters(
        supabase
          .from('card_submissions')
          .select('*')
          .eq('status', status)
          .order('created_at', { ascending: status === 'pending' })
          .limit(100),
        filters, typeAlbumIds, '', null,
      );
      if (error) throw error;
      const list = (data || []) as CardSubmission[];
      const reviewPaths = list
        .flatMap((s) => [s.bucket_id === REVIEW_BUCKET ? s.storage_path : '', s.back_storage_path || ''])
        .filter(Boolean);
      let signed = new Map<string, string>();
      try { signed = await signedReviewUrls(reviewPaths); } catch { /* aprobadas ya no están en revisión */ }
      setUrls(signed);
      setRows(list);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Error cargando propuestas' });
    } finally {
      setLoading(false);
    }
  }, [status, setNotice, filters, typeAlbumIds]);

  useEffect(() => { void load(); }, [load]);

  /** Reduce frente y reverso a máx. 400 px y aprueba. Lanza si falla. */
  async function approveOne(s: CardSubmission) {
    for (const side of ['front', 'back'] as const) {
      const path = side === 'front' ? s.storage_path : s.back_storage_path;
      if (!path || s.bucket_id !== REVIEW_BUCKET) continue;
      const small = await shrinkReviewImage(path, outputTypeForPath(path));
      if (!small) continue;
      await overwriteReviewImage(path, small.blob);
      const prev = adjusted.current.get(s.id) || {};
      adjusted.current.set(s.id, { ...prev, [side]: { width: small.width, height: small.height, byte_size: small.blob.size } });
    }
    const res = await moderateCardSubmission({ action: 'approve', submissionId: s.id });
    await fixAdjustedMeta(s.id, res.cardId, res.backPendingImageId);
    return res;
  }

  function subLabel(s: CardSubmission) {
    return `${s.card_name || 'Sin nombre'} · ${s.member}`;
  }

  async function bulkApprove() {
    const list = rows.filter((s) => sel.selected.has(s.id));
    const failed: { s: CardSubmission; msg: string }[] = [];
    let created = 0;
    let resolved = 0;
    let backs = 0;
    setBulk({ label: 'Aprobando', done: 0, total: list.length });
    for (const [i, s] of list.entries()) {
      try {
        const res = await approveOne(s);
        if (res.action === 'resolve') resolved++;
        else created++;
        if (res.backPendingImageId) backs++;
      } catch (err) {
        failed.push({ s, msg: err instanceof Error ? err.message : 'error' });
      }
      setBulk({ label: 'Aprobando', done: i + 1, total: list.length });
    }
    await load();
    setBulk(null);
    sel.setSelected(new Set(failed.map((f) => f.s.id)));
    const parts = [`Grupo aprobado: ${created} card${created === 1 ? '' : 's'} creada${created === 1 ? '' : 's'}.`];
    if (resolved) parts.push(`${resolved} de álbum no listado marcada${resolved === 1 ? '' : 's'} como resuelta${resolved === 1 ? '' : 's'} (crea esas cards a mano).`);
    if (backs) parts.push(`${backs} reverso${backs === 1 ? '' : 's'} quedó pendiente en Imágenes.`);
    const text = bulkSummary(parts.join(' '), [], '', failed.map((f) => `${subLabel(f.s)}: ${f.msg}`));
    await afterAction(text);
    if (failed.length) setNotice({ kind: 'error', text });
  }

  function bulkReject() {
    const list = rows.filter((s) => sel.selected.has(s.id));
    setPrompt({
      title: `Rechazar ${list.length} propuesta${list.length === 1 ? '' : 's'}`,
      description: 'Se usa el mismo motivo para todas. Lo ve cada persona que propuso una.',
      confirmLabel: `Rechazar ${list.length}`,
      presets: SUBMISSION_REJECT_PRESETS,
      danger: true,
      run: async (reason) => { void runBulkReject(list, reason); },
    });
  }

  async function runBulkReject(list: CardSubmission[], reason: string) {
    const failed: { s: CardSubmission; msg: string }[] = [];
    setBulk({ label: 'Rechazando', done: 0, total: list.length });
    for (const [i, s] of list.entries()) {
      try {
        await moderateCardSubmission({ action: 'reject', submissionId: s.id, reason });
      } catch (err) {
        failed.push({ s, msg: err instanceof Error ? err.message : 'error' });
      }
      setBulk({ label: 'Rechazando', done: i + 1, total: list.length });
    }
    await load();
    setBulk(null);
    sel.setSelected(new Set(failed.map((f) => f.s.id)));
    const ok = list.length - failed.length;
    const text = bulkSummary(`Grupo rechazado: ${ok} propuesta${ok === 1 ? '' : 's'} («${reason}»).`, [], '', failed.map((f) => `${subLabel(f.s)}: ${f.msg}`));
    await afterAction(text);
    if (failed.length) setNotice({ kind: 'error', text });
  }

  async function approve(s: CardSubmission) {
    if (busyId != null || bulk) return;
    setBusyId(s.id);
    try {
      const res = await approveOne(s);
      await load();
      if (res.action === 'resolve') {
        await afterAction('Propuesta marcada como resuelta. Al ser de un álbum no listado, no se creó ninguna card: créala a mano en Álbumes / Carga masiva.');
      } else {
        await afterAction(
          `Card creada: #${res.cardId} (${res.code}).` +
          (res.backPendingImageId ? ' El reverso quedó pendiente en la bandeja de Imágenes.' : ''),
        );
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'No se pudo aprobar' });
    } finally {
      setBusyId(null);
    }
  }

  /** Pone en card_images las medidas del archivo ajustado (best-effort). */
  async function fixAdjustedMeta(submissionId: number, cardId?: number, backImageId?: number | null) {
    const meta = adjusted.current.get(submissionId);
    if (!meta || !cardId) return;
    const toPatch = (m: AdjustMeta) => ({ width: m.width, height: m.height, byte_size: m.byte_size });
    if (meta.front) {
      await supabase.from('card_images').update(toPatch(meta.front))
        .eq('card_id', cardId).eq('side', 'front').eq('source_type', 'community');
    }
    if (meta.back && backImageId) {
      await supabase.from('card_images').update(toPatch(meta.back)).eq('id', backImageId);
    }
    adjusted.current.delete(submissionId);
  }

  async function saveAdjust(s: CardSubmission, side: 'front' | 'back', result: AdjustResult, andApprove: boolean) {
    const path = side === 'front' ? s.storage_path : s.back_storage_path;
    if (!path) throw new Error('La propuesta no tiene esa imagen.');
    await overwriteReviewImage(path, result.blob);
    const prev = adjusted.current.get(s.id) || {};
    adjusted.current.set(s.id, { ...prev, [side]: { width: result.width, height: result.height, byte_size: result.blob.size } });
    setUrls((m) => new Map(m).set(path, URL.createObjectURL(result.blob)));
    if (andApprove) {
      await approve(s);
    } else {
      setNotice({ kind: 'ok', text: `Encuadre ajustado (${side === 'front' ? 'frente' : 'reverso'}, ${result.width}×${result.height}).` });
    }
  }

  function reject(s: CardSubmission) {
    setPrompt({
      title: 'Rechazar propuesta',
      description: 'El motivo lo ve quien la propuso.',
      confirmLabel: 'Rechazar',
      presets: SUBMISSION_REJECT_PRESETS,
      danger: true,
      run: async (reason) => {
        await moderateCardSubmission({ action: 'reject', submissionId: s.id, reason });
        await load();
        await afterAction('Propuesta rechazada.');
      },
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3 items-center">
        <select className="input sm:max-w-xs !mt-0 !py-2.5 flex-1 sm:flex-none" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="pending">Pendientes</option>
          <option value="approved">Aprobadas</option>
          <option value="rejected">Rechazadas</option>
        </select>
        <button className="btn-secondary" onClick={load} disabled={loading || bulk != null}><RefreshCw size={14} /> Recargar</button>
        {pendingIds.length > 0 && (
          <button className="btn-secondary" onClick={sel.selectVisible} disabled={bulk != null || sel.selected.size >= Math.min(BULK_MAX, pendingIds.length)}>
            <Check size={14} /> Seleccionar visibles (máx. {BULK_MAX})
          </button>
        )}
        <p className="text-xs text-violet-100/60">Aprobar crea la card (visible) con un code automático y publica el frente. El reverso queda pendiente en Imágenes.</p>
      </div>

      {rows.length === 0 && !loading && <p className="text-violet-100/70">No hay propuestas en este estado.</p>}

      <div className="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
        {rows.map((s) => {
          const album = s.album_id != null ? albumsById.get(s.album_id) : undefined;
          const version = s.version_id != null ? versionsById.get(s.version_id) : undefined;
          const category = s.category_id != null ? categoriesById.get(s.category_id) : undefined;
          const set = s.card_set_id != null ? setsById.get(s.card_set_id) : undefined;
          const checked = sel.selected.has(s.id);
          const busy = busyId === s.id || bulk != null;
          return (
            <div key={s.id} className={`rounded-3xl border p-3 sm:p-4 space-y-3 min-w-0 ${checked ? 'border-fuchsia-400/70 bg-fuchsia-500/10' : 'border-violet-200/15 bg-white/5'}`}>
              <div className="flex items-start gap-3">
                {s.status === 'pending' && (
                  <SelectBox checked={checked} disabled={busy || (!checked && sel.selected.size >= BULK_MAX)} onChange={() => sel.toggle(s.id)} />
                )}
                <div className="min-w-0">
                  <div className="font-bold text-white">{s.card_name || 'Sin nombre'} · {s.member}</div>
                  <div className="text-xs text-violet-100/70">@{s.contributor_handle || 'sin usuario'} · {fmtDate(s.created_at)}</div>
                </div>
              </div>
              {s.album_unlisted ? (
                <div className="rounded-2xl bg-amber-500/15 text-amber-100 text-xs px-3 py-2">
                  Álbum no listado: hay que crearlo a mano. Aprobar solo la marca como resuelta.
                </div>
              ) : (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <dt className="text-violet-100/50">Álbum</dt><dd>{album?.name || s.album_id}</dd>
                  <dt className="text-violet-100/50">Versión</dt><dd>{version?.name || '-'}</dd>
                  <dt className="text-violet-100/50">Categoría</dt><dd>{category?.name || s.category_id}</dd>
                  <dt className="text-violet-100/50">Card set</dt><dd>{set?.name || '-'}</dd>
                </dl>
              )}
              {s.notes && <p className="text-sm text-violet-50 break-words">“{s.notes}”</p>}
              <div className="grid grid-cols-2 gap-2">
                <Thumb label="Frente" url={urls.get(s.storage_path) ?? null} emptyText={s.status === 'approved' ? 'Publicada' : 'Sin vista previa'} />
                <Thumb label="Reverso" url={s.back_storage_path ? urls.get(s.back_storage_path) ?? null : null} emptyText={s.back_storage_path ? 'Sin vista previa' : 'No enviado'} />
              </div>
              {s.status === 'pending' && s.bucket_id === REVIEW_BUCKET && (
                <div className="grid grid-cols-2 gap-2">
                  <button className="btn-secondary !py-1.5 text-xs" disabled={busy || !urls.get(s.storage_path)} onClick={() => setAdjusting({ s, side: 'front' })}>
                    <Crop size={13} /> Ajustar frente
                  </button>
                  <button className="btn-secondary !py-1.5 text-xs" disabled={busy || !s.back_storage_path} onClick={() => setAdjusting({ s, side: 'back' })}>
                    <Crop size={13} /> Ajustar reverso
                  </button>
                </div>
              )}
              {s.rejection_reason && <p className="text-xs text-violet-100/60">Motivo: {s.rejection_reason}</p>}
              {s.created_card_id && <p className="text-xs text-violet-100/60">Card creada: #{s.created_card_id}</p>}
              {s.status === 'pending' && (
                <div className="flex gap-2">
                  <button className="flex-1 btn-primary !py-2 disabled:opacity-60" disabled={busy} onClick={() => approve(s)}>
                    {busyId === s.id ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />}
                    {s.album_unlisted ? 'Marcar resuelta' : 'Aprobar y crear card'}
                  </button>
                  <button className="flex-1 btn-secondary text-red-200" disabled={busy} onClick={() => reject(s)}>
                    <X size={15} /> Rechazar
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {loading && <p className="text-violet-100/60 flex items-center gap-2"><Loader2 size={14} className="animate-spin" /> Cargando…</p>}

      <BulkBar
        count={sel.selected.size}
        selectable={pendingIds.length}
        progress={bulk}
        approveCount={sel.selected.size}
        approveLabel={`Aprobar ${sel.selected.size}`}
        onSelectVisible={sel.selectVisible}
        onClear={sel.clear}
        onApprove={() => void bulkApprove()}
        onReject={bulkReject}
      />

      {adjusting && (() => {
        const { s, side } = adjusting;
        const path = (side === 'front' ? s.storage_path : s.back_storage_path) || '';
        return (
          <ImageAdjustModal
            key={`${s.id}:${side}`}
            title={`${s.card_name || 'Propuesta'} · ${s.member}`}
            subtitle={`${side === 'back' ? 'Reverso' : 'Frente'} · @${s.contributor_handle || 'sin usuario'} · propuesta de card nueva`}
            storagePath={path}
            currentUrl={urls.get(path) ?? null}
            currentLabel="Como está ahora"
            approveLabel={s.album_unlisted ? 'Guardar y marcar resuelta' : 'Guardar y crear card'}
            outputType={outputTypeForPath(path)}
            onClose={() => setAdjusting(null)}
            onSave={(result, andApprove) => saveAdjust(s, side, result, andApprove)}
          />
        );
      })()}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Piezas compartidas
// ---------------------------------------------------------------------------

function FilterBar({ filters, setFilters, albums, versions, categories, cards, collectionTypes, showSide, total, totalLabel }: {
  filters: Filters;
  setFilters: (f: Filters) => void;
  albums: Album[];
  versions: AlbumVersion[];
  categories: CardCategory[];
  cards: Card[];
  collectionTypes: CollectionType[];
  showSide: boolean;
  total: number;
  totalLabel: string;
}) {
  const albumOptions = useMemo(
    () => albums
      .filter((a) => !filters.typeId || String(a.collection_type_id) === filters.typeId)
      .sort((a, b) => (a.sort_order ?? 9999) - (b.sort_order ?? 9999) || a.name.localeCompare(b.name)),
    [albums, filters.typeId],
  );
  const versionOptions = useMemo(
    () => versions.filter((v) => String(v.album_id) === filters.albumId).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
    [versions, filters.albumId],
  );
  const memberOptions = useMemo(() => {
    const set = new Set(cards.filter((c) => !filters.albumId || String(c.album_id) === filters.albumId).map((c) => c.member));
    const rank = (m: string) => (MEMBER_ORDER.indexOf(m) === -1 ? 99 : MEMBER_ORDER.indexOf(m));
    return Array.from(set).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [cards, filters.albumId]);

  function set<K extends keyof Filters>(key: K, value: Filters[K]) {
    const next = { ...filters, [key]: value };
    if (key === 'typeId') { next.albumId = ''; next.versionId = ''; }
    if (key === 'albumId') next.versionId = '';
    setFilters(next);
  }

  const active = activeFilterCount(filters);
  const sel = 'input !mt-0 !py-2 !px-3 text-sm min-w-0';
  // En el celular los filtros se pliegan para que la lista quede a la vista.
  const [open, setOpen] = useState(false);
  const today = localDay();
  const presets: { label: string; from: string; to: string }[] = [
    { label: 'Hoy', from: today, to: today },
    { label: 'Ayer', from: localDay(1), to: localDay(1) },
    { label: 'Últimos 7 días', from: localDay(6), to: today },
  ];

  return (
    <div className="rounded-2xl border border-violet-200/15 bg-white/5 p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-violet-100/80">
        <button type="button" className="flex items-center gap-1.5 sm:pointer-events-none" onClick={() => setOpen((o) => !o)}>
          <Filter size={13} /> Filtros
          <span className="sm:hidden text-violet-100/60">{open ? '▲' : '▼'}</span>
        </button>
        <span className="rounded-lg bg-fuchsia-500/25 px-2 py-0.5 text-sm font-black text-white">
          {total.toLocaleString('es-CL')} {totalLabel}{active > 0 ? ' con este filtro' : ''}
        </span>
        {active > 0 && (
          <button className="ml-auto icon-btn !py-1 text-xs" onClick={() => setFilters(EMPTY_FILTERS)}>
            <X size={12} /> Limpiar ({active})
          </button>
        )}
      </div>
      <div className={`${open ? 'grid' : 'hidden'} sm:grid gap-2 grid-cols-2 md:grid-cols-3 xl:grid-cols-6`}>
        <select className={sel} value={filters.typeId} onChange={(e) => set('typeId', e.target.value)}>
          <option value="">Todos los tipos</option>
          {collectionTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
        <select className={sel} value={filters.albumId} onChange={(e) => set('albumId', e.target.value)}>
          <option value="">Todos los álbumes</option>
          {albumOptions.map((a) => <option key={a.id} value={a.id}>{a.short_name ? `${a.short_name} · ${a.name}` : a.name}</option>)}
        </select>
        <select className={sel} value={filters.versionId} onChange={(e) => set('versionId', e.target.value)} disabled={!filters.albumId}>
          <option value="">{filters.albumId ? 'Todas las versiones' : 'Versión (elige álbum)'}</option>
          {versionOptions.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <select className={sel} value={filters.categoryId} onChange={(e) => set('categoryId', e.target.value)}>
          <option value="">Todas las categorías</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <select className={sel} value={filters.member} onChange={(e) => set('member', e.target.value)}>
          <option value="">Todos los miembros</option>
          {memberOptions.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        {showSide && (
          <select className={sel} value={filters.side} onChange={(e) => set('side', e.target.value as Filters['side'])}>
            <option value="">Frente y reverso</option>
            <option value="front">Solo frente</option>
            <option value="back">Solo reverso</option>
          </select>
        )}
      </div>
      <div className={`${open ? 'flex' : 'hidden'} sm:flex flex-wrap items-center gap-2 text-xs text-violet-100/80`}>
        <span className="font-bold w-full sm:w-auto">Enviados</span>
        <label className="flex items-center gap-1 flex-1 sm:flex-none min-w-[140px]">
          desde
          <input type="date" className={`${sel} flex-1 sm:!w-auto`} value={filters.dateFrom} max={filters.dateTo || today}
            onChange={(e) => set('dateFrom', e.target.value)} />
        </label>
        <label className="flex items-center gap-1 flex-1 sm:flex-none min-w-[140px]">
          hasta
          <input type="date" className={`${sel} flex-1 sm:!w-auto`} value={filters.dateTo} min={filters.dateFrom || undefined} max={today}
            onChange={(e) => set('dateTo', e.target.value)} />
        </label>
        {presets.map((p) => (
          <button key={p.label} type="button"
            className={`icon-btn !py-1 text-xs ${filters.dateFrom === p.from && filters.dateTo === p.to ? '!bg-fuchsia-500/40 text-white' : ''}`}
            onClick={() => setFilters({ ...filters, dateFrom: p.from, dateTo: p.to })}>
            {p.label}
          </button>
        ))}
        {(filters.dateFrom || filters.dateTo) && (
          <button type="button" className="icon-btn !py-1 text-xs" onClick={() => setFilters({ ...filters, dateFrom: '', dateTo: '' })}>
            <X size={12} /> Cualquier fecha
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Selección para aprobar/rechazar en grupo. `ids` son los elementos que se
 * pueden seleccionar ahora; lo que deja de estar en la lista se quita solo.
 */
function useSelection(ids: number[]) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const key = ids.join(',');
  useEffect(() => {
    const visible = new Set(ids);
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [key]);

  const toggle = (id: number) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else if (next.size < BULK_MAX) next.add(id);
    return next;
  });
  const selectVisible = () => setSelected((prev) => {
    const next = new Set(prev);
    for (const id of ids) {
      if (next.size >= BULK_MAX) break;
      next.add(id);
    }
    return next;
  });
  const clear = () => setSelected(new Set());
  return { selected, setSelected, toggle, selectVisible, clear };
}

/** Resumen de una acción en grupo, con lo saltado y lo fallido por línea. */
function bulkSummary(done: string, skipped: string[], skippedWhy: string, failed: string[]) {
  const lines = [done];
  if (skipped.length) lines.push(`Saltadas (${skippedWhy}), siguen seleccionadas:`, ...skipped.map((s) => `• ${s}`));
  if (failed.length) lines.push('Fallaron, siguen seleccionadas:', ...failed.map((s) => `• ${s}`));
  return lines.join('\n');
}

function SelectBox({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: () => void }) {
  return (
    <label className="shrink-0 -m-1 p-1 cursor-pointer" title={disabled ? `Máximo ${BULK_MAX} por grupo` : 'Seleccionar para el grupo'}>
      <input type="checkbox" className="h-5 w-5 accent-fuchsia-500 cursor-pointer disabled:cursor-not-allowed" checked={checked} disabled={disabled} onChange={onChange} />
    </label>
  );
}

function BulkBar({ count, selectable, progress, approveCount, approveLabel, hint, onSelectVisible, onClear, onApprove, onReject }: {
  count: number;
  selectable: number;
  progress: BulkProgress | null;
  approveCount: number;
  approveLabel: string;
  hint?: string;
  onSelectVisible: () => void;
  onClear: () => void;
  onApprove: () => void;
  onReject: () => void;
}) {
  if (!progress && selectable === 0) return null;
  const active = count > 0 || progress;
  return (
    <div className={`${active ? 'sticky bottom-2 z-30 shadow-2xl shadow-black/50 bg-[#2a0f45]/95 backdrop-blur border-fuchsia-400/40' : 'bg-white/5 border-violet-200/15'} rounded-2xl border p-2.5 sm:p-3 flex flex-wrap items-center gap-2`}>
      {progress ? (
        <span className="flex items-center gap-2 text-sm font-bold text-white">
          <Loader2 size={15} className="animate-spin" /> {progress.label} {progress.done}/{progress.total}…
        </span>
      ) : (
        <>
          <span className="text-sm font-bold text-white mr-1">
            {count > 0 ? `${count} seleccionada${count === 1 ? '' : 's'}` : 'Grupo'}
            <span className="text-violet-100/50 font-normal"> · máx. {BULK_MAX}</span>
          </span>
          <button className="icon-btn !py-1.5 text-xs" onClick={onSelectVisible} disabled={count >= Math.min(BULK_MAX, selectable)}>
            Seleccionar visibles
          </button>
          {count > 0 && (
            <>
              <button className="icon-btn !py-1.5 text-xs" onClick={onClear}><X size={12} /> Limpiar</button>
              <div className="basis-full sm:basis-auto sm:ml-auto flex gap-2">
                <button className="flex-1 sm:flex-none btn-primary !py-2 disabled:opacity-50" disabled={approveCount === 0} onClick={onApprove}>
                  <Check size={15} /> {approveLabel}
                </button>
                <button className="flex-1 sm:flex-none btn-secondary !py-2 text-red-200" onClick={onReject}>
                  <X size={15} /> Rechazar {count}
                </button>
              </div>
              {hint && <p className="basis-full text-[11px] text-amber-100/80">{hint}</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Thumb({ label, url, emptyText = 'Sin imagen' }: { label: string; url: string | null; emptyText?: string }) {
  return (
    <div className="space-y-1">
      {url ? (
        <a href={url} target="_blank" rel="noreferrer">
          <img src={url} alt={label} className="w-full h-44 object-contain rounded-xl bg-black/25" loading="lazy" />
        </a>
      ) : (
        <div className="w-full h-44 rounded-xl bg-black/25 flex items-center justify-center text-xs text-violet-100/40">{emptyText}</div>
      )}
      {label && <div className="text-[11px] text-violet-100/60 truncate">{label}</div>}
    </div>
  );
}

function SectionButton({ active, onClick, icon, label, count }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; count: number }) {
  return (
    <button onClick={onClick} className={`rounded-xl px-2 sm:px-3 py-2 sm:py-1.5 text-xs font-bold flex items-center justify-center gap-1.5 transition ${active ? 'bg-fuchsia-600 text-white' : 'bg-white/10 border border-violet-200/20 text-violet-100 hover:bg-white/15'}`}>
      {icon} {label}
      {count > 0 && <span className="rounded-full bg-white/20 px-1.5 text-[10px]">{count}</span>}
    </button>
  );
}

function ReasonModal({ prompt, onClose }: { prompt: ReasonPrompt; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canConfirm = prompt.optional || reason.trim().length > 0;

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await prompt.run(reason.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error');
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-2 sm:p-4" onClick={() => !busy && onClose()}>
      <div className="admin-card p-4 sm:p-6 max-w-md w-full space-y-4 max-h-[90vh] overflow-y-auto !rounded-3xl sm:!rounded-[2rem]" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-lg font-bold text-white">{prompt.title}</h3>
        <p className="text-sm text-violet-100/80">{prompt.description}</p>
        {prompt.presets && (
          <div className="flex flex-wrap gap-1.5">
            {prompt.presets.map((p) => (
              <button key={p} type="button" className="icon-btn !py-1" onClick={() => setReason(p)}>{p}</button>
            ))}
          </div>
        )}
        <label className="block">
          <span className="label">{prompt.optional ? 'Nota (opcional)' : 'Motivo (obligatorio)'}</span>
          <textarea className="input min-h-[80px]" value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        </label>
        {error && <p className="text-sm text-red-300">{error}</p>}
        <div className="flex gap-3">
          <button type="button" className="flex-1 btn-secondary" onClick={onClose} disabled={busy}>Cancelar</button>
          <button
            type="button"
            className={`flex-1 btn-primary disabled:opacity-60 ${prompt.danger ? 'bg-red-600 hover:bg-red-500' : ''}`}
            onClick={confirm}
            disabled={busy || !canConfirm}
          >
            {busy ? <Loader2 size={15} className="animate-spin" /> : null} {prompt.confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
