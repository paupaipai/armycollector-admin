import { useEffect, useState } from 'react';
import { LogOut, Database, Images, Layers3, Scissors, Tags, CreditCard, BookOpen, CalendarDays, Package, ShieldCheck, Trophy } from 'lucide-react';
import { supabase } from './lib/supabase';
import { fetchCardImages } from './lib/cardImages';
import { Login } from './components/Login';
import { AlbumsPanel } from './components/AlbumsPanel';
import { VersionsPanel } from './components/VersionsPanel';
import { BulkCardsPanel } from './components/BulkCardsPanel';
import { CropperPanel } from './components/CropperPanel';
import { CategoriesPanel } from './components/CategoriesPanel';
import { CardsPanel } from './components/CardsPanel';
import { CollectionTypesPanel } from './components/CollectionTypesPanel';
import { AlbumErasPanel } from './components/AlbumErasPanel';
import { CardSetsPanel } from './components/CardSetsPanel';
import { ModerationPanel } from './components/ModerationPanel';
import { ChallengePanel } from './components/ChallengePanel';
import type { Album, AlbumVersion, CardCategory, Card, CardImage, ImportedCropFile, CollectionType, AlbumEra, CardSet } from './types';

type Tab = 'bulk' | 'cropper' | 'albums' | 'versions' | 'categories' | 'cards' | 'collection-types' | 'album-eras' | 'card-sets' | 'moderation' | 'challenge';

export default function App() {
  const [loading, setLoading] = useState(true);
  const [sessionEmail, setSessionEmail] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [tab, setTab] = useState<Tab>('collection-types');
  const [importedCropFiles, setImportedCropFiles] = useState<ImportedCropFile[]>([]);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [versions, setVersions] = useState<AlbumVersion[]>([]);
  const [categories, setCategories] = useState<CardCategory[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [cardImages, setCardImages] = useState<CardImage[]>([]);
  const [collectionTypes, setCollectionTypes] = useState<CollectionType[]>([]);
  const [albumEras, setAlbumEras] = useState<AlbumEra[]>([]);
  const [cardSets, setCardSets] = useState<CardSet[]>([]);
  const [adminError, setAdminError] = useState<string | null>(null);

  async function fetchAllCards(): Promise<{ data: Card[]; error: Error | null }> {
    const pageSize = 1000;
    const all: Card[] = [];
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from('cards')
        .select('*')
        .order('id', { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) return { data: all, error };
      all.push(...(data || []));
      if (!data || data.length < pageSize) break;
      from += pageSize;
    }
    return { data: all, error: null };
  }

  async function loadData() {
    console.log('[loadData] iniciando...');
    const [albumsRes, versionsRes, categoriesRes, cardsRes, collTypesRes, erasRes, setsRes, imagesRes] = await Promise.all([
      supabase.from('albums').select('*').order('id', { ascending: true }),
      supabase.from('album_versions').select('*').order('id', { ascending: true }),
      supabase.from('card_categories').select('*').order('id', { ascending: true }),
      fetchAllCards(),
      supabase.from('collection_types').select('*').order('id', { ascending: true }),
      supabase.from('album_eras').select('*').order('id', { ascending: true }).order('sort_order', { ascending: true }),
      supabase.from('card_sets').select('*').order('id', { ascending: true }),
      // Aprobadas: es lo que la app muestra (y las legacy retiradas, que siguen 'approved').
      fetchCardImages((q) => q.eq('status', 'approved'))
        .then((data) => ({ data, error: null }))
        .catch((error: Error) => ({ data: [] as CardImage[], error })),
    ]);

    if (albumsRes.error) console.error('[loadData] albums:', albumsRes.error);
    else setAlbums(albumsRes.data || []);

    if (versionsRes.error) console.error('[loadData] album_versions:', versionsRes.error);
    else setVersions(versionsRes.data || []);

    if (categoriesRes.error) console.error('[loadData] card_categories:', categoriesRes.error);
    else setCategories(categoriesRes.data || []);

    if (cardsRes.error) console.error('[loadData] cards:', cardsRes.error);
    else setCards(cardsRes.data || []);

    console.log('[loadData] collection_types result:', collTypesRes.error, collTypesRes.data);
    if (collTypesRes.error) console.error('[loadData] collection_types error:', collTypesRes.error);
    else setCollectionTypes(collTypesRes.data || []);

    if (erasRes.error) console.error('[loadData] album_eras:', erasRes.error);
    else setAlbumEras(erasRes.data || []);

    if (setsRes.error) console.error('[loadData] card_sets:', setsRes.error);
    else setCardSets(setsRes.data || []);

    if (imagesRes.error) console.error('[loadData] card_images:', imagesRes.error);
    else setCardImages(imagesRes.data);
  }

  async function checkSession(showSpinner = true) {
    if (showSpinner) setLoading(true);
    setAdminError(null);

    try {
      const { data } = await supabase.auth.getSession();
      const user = data.session?.user;

      if (!user) {
        setSessionEmail(null);
        setIsAdmin(false);
        return;
      }

      if (import.meta.env.VITE_SKIP_ADMIN_CHECK === 'true') {
        setSessionEmail(user.email || null);
        setIsAdmin(true);
        await loadData();
        return;
      }

      const { data: profile, error } = await supabase
        .from('user_profiles')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();

      setSessionEmail(user.email || null);

      if (error) {
        setAdminError(`No pude validar is_admin en user_profiles: ${error.message}`);
        setIsAdmin(false);
      } else {
        setIsAdmin(Boolean(profile?.is_admin));
        if (profile?.is_admin) await loadData();
      }
    } catch (err) {
      setAdminError(err instanceof Error ? err.message : 'Error de conexión con Supabase.');
      setIsAdmin(false);
    } finally {
      if (showSpinner) setLoading(false);
    }
  }

  useEffect(() => {
    checkSession();
    const { data } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN') checkSession(false);
      if (event === 'SIGNED_OUT') {
        setSessionEmail(null);
        setIsAdmin(false);
        setAlbums([]);
        setVersions([]);
        setCategories([]);
        setCards([]);
        setCardImages([]);
        setCollectionTypes([]);
        setAlbumEras([]);
        setCardSets([]);
      }
    });
    return () => data.subscription.unsubscribe();
  }, []);

  async function signOut() {
    await supabase.auth.signOut();
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[radial-gradient(circle_at_top_left,#7c3aed_0,#4a176d_38%,#2b0a4a_100%)] flex items-center justify-center">
        <div className="h-12 w-12 rounded-full border-4 border-violet-300/30 border-t-fuchsia-500 animate-spin" />
      </div>
    );
  }

  if (!sessionEmail) return <Login />;

  if (!isAdmin) {
    return (
      <main className="min-h-screen bg-[radial-gradient(circle_at_top_left,#6d28d9_0,#4a176d_42%,#2b0a4a_100%)] flex items-center justify-center p-6">
        <div className="max-w-lg rounded-[2rem] bg-white/90 backdrop-blur border border-violet-100 p-8 text-center shadow-2xl shadow-black/20">
          <h1 className="text-2xl font-bold text-ink">Acceso no autorizado</h1>
          <p className="text-gray-600 mt-3">
            Tu usuario existe, pero no tiene permiso admin. Un administrador debe marcar tu perfil con <code>is_admin = true</code> desde el dashboard de Supabase (solo se puede con service_role).
          </p>
          {adminError && <p className="mt-4 text-sm text-red-500">{adminError}</p>}
          <button onClick={signOut} className="mt-6 rounded-2xl bg-kpurple text-white px-5 py-3 font-bold">Salir</button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top_left,#7c3aed_0,#4a176d_38%,#2b0a4a_100%)]">
      <header className="sticky top-0 z-10 border-b border-violet-300/20 bg-[#210c36]/80 backdrop-blur-xl">
        <div className="px-4 py-2 flex items-center gap-3">
          <div className="shrink-0">
            <h1 className="text-base font-black text-white leading-tight">Army-Collector Admin</h1>
            <p className="hidden sm:block text-[11px] text-violet-100/70">{sessionEmail}</p>
          </div>
          <nav className="flex-1 flex gap-1.5 overflow-x-auto scrollbar-hide min-w-0">
            <TabButton active={tab === 'collection-types'} onClick={() => setTab('collection-types')} icon={<BookOpen size={14} />} label="Tipos" />
            <TabButton active={tab === 'album-eras'} onClick={() => setTab('album-eras')} icon={<CalendarDays size={14} />} label="Eras" />
            <TabButton active={tab === 'albums'} onClick={() => setTab('albums')} icon={<Database size={14} />} label="Álbumes" />
            <TabButton active={tab === 'versions'} onClick={() => setTab('versions')} icon={<Layers3 size={14} />} label="Versiones" />
            <TabButton active={tab === 'categories'} onClick={() => setTab('categories')} icon={<Tags size={14} />} label="Categorías" />
            <TabButton active={tab === 'card-sets'} onClick={() => setTab('card-sets')} icon={<Package size={14} />} label="Card Sets" />
            <TabButton active={tab === 'cropper'} onClick={() => setTab('cropper')} icon={<Scissors size={14} />} label="Cropper" />
            <TabButton active={tab === 'bulk'} onClick={() => setTab('bulk')} icon={<Images size={14} />} label="Carga masiva" />
            <TabButton active={tab === 'cards'} onClick={() => setTab('cards')} icon={<CreditCard size={14} />} label="Cards" />
            <TabButton active={tab === 'moderation'} onClick={() => setTab('moderation')} icon={<ShieldCheck size={14} />} label="Moderación" />
            <TabButton active={tab === 'challenge'} onClick={() => setTab('challenge')} icon={<Trophy size={14} />} label="Challenge" />
          </nav>
          <button onClick={signOut} className="shrink-0 rounded-xl border border-violet-200/20 bg-white/10 px-3 py-1.5 text-xs font-bold text-violet-100 flex items-center gap-1.5 hover:bg-white/15">
            <LogOut size={14} /> Salir
          </button>
        </div>
      </header>

      <section className="w-full p-2 sm:p-4 md:p-6">
        <div className={tab !== 'collection-types' ? 'hidden' : ''}><CollectionTypesPanel collectionTypes={collectionTypes} onChanged={loadData} /></div>
        <div className={tab !== 'album-eras' ? 'hidden' : ''}><AlbumErasPanel collectionTypes={collectionTypes} albumEras={albumEras} onChanged={loadData} /></div>
        <div className={tab !== 'albums' ? 'hidden' : ''}><AlbumsPanel albums={albums} collectionTypes={collectionTypes} albumEras={albumEras} onChanged={loadData} /></div>
        <div className={tab !== 'versions' ? 'hidden' : ''}><VersionsPanel albums={albums} versions={versions} onChanged={loadData} /></div>
        <div className={tab !== 'categories' ? 'hidden' : ''}><CategoriesPanel categories={categories} onChanged={loadData} /></div>
        <div className={tab !== 'card-sets' ? 'hidden' : ''}><CardSetsPanel albums={albums} versions={versions} categories={categories} cardSets={cardSets} onChanged={loadData} /></div>
        <div className={tab !== 'cards' ? 'hidden' : ''}><CardsPanel albums={albums} versions={versions} categories={categories} cardSets={cardSets} cards={cards} cardImages={cardImages} collectionTypes={collectionTypes} albumEras={albumEras} onChanged={loadData} /></div>
        <div className={tab !== 'bulk' ? 'hidden' : ''}><BulkCardsPanel albums={albums} versions={versions} categories={categories} cardSets={cardSets} collectionTypes={collectionTypes} albumEras={albumEras} importedFiles={importedCropFiles} onChanged={loadData} /></div>
        {/* Se montan solo al abrirse: cargan sus propios datos (bandejas, ranking). */}
        {tab === 'moderation' && <ModerationPanel albums={albums} versions={versions} categories={categories} cardSets={cardSets} cards={cards} cardImages={cardImages} collectionTypes={collectionTypes} onChanged={loadData} />}
        {tab === 'challenge' && <ChallengePanel cards={cards} albums={albums} />}
        <div className={tab !== 'cropper' ? 'hidden' : ''}><CropperPanel onSendToBulk={(files) => { setImportedCropFiles(files); setTab('bulk'); }} /></div>
      </section>
    </main>
  );
}

function TabButton({ active, onClick, icon, label }: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button onClick={onClick} className={`shrink-0 rounded-xl px-3 py-1.5 text-xs font-bold flex items-center gap-1.5 transition ${active ? 'bg-fuchsia-600 text-white shadow-lg shadow-fuchsia-950/20' : 'bg-white/10 border border-violet-200/20 text-violet-100 hover:bg-white/15'}`}>
      {icon}
      {label}
    </button>
  );
}
