import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowLeft, Check, ChevronDown, Copy, ExternalLink, LayoutGrid, List, QrCode, Search, ShieldCheck, ShoppingBag, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Route, Routes, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { cn } from '@/components/ui';
import { ApiError, publicApi } from '@/lib/api';
import { BrandMark, useBrand } from '@/lib/brand';
import { brl, digits, maskPhone, nationalPhone } from '@/lib/format';
import { thumbProps } from '@/lib/img';
import { collectTracking, initMetaPixel, pixel, setPixelUser, track, visitorExternalId } from '@/lib/tracking';

/**
 * Loja (/loja): vitrine dos produtos por nicho, busca, página do produto e compra pelo popup
 * (o Pix é gerado aqui mesmo, sem sair da loja).
 */
type Card = { slug: string; name: string; short: string | null; image: string | null; price_cents: number; category: string | null; featured: boolean; code: string };
type Category = { slug: string; name: string; emoji: string | null; count: number };
type Home = { categories: Category[]; products: Card[] };
type Product = {
  slug: string;
  name: string;
  code: string;
  short: string | null;
  description: string | null;
  images: string[];
  price_cents: number;
  category: Category | null;
  checkout_slug: string;
  pixel_id: string | null;
  related: Card[];
};
interface Order {
  status: string;
  total_cents: number;
  pix_code: string | null;
  pix_qr_image: string | null;
  items: { kind: string; name: string; price_cents: number }[];
  content_ids?: string[];
  customer?: { name: string; email: string } | null;
  purchase_event_id: string | null;
  delivery: { name: string; url: string | null; note: string | null }[];
}

const GREEN = '#16a34a';

export default function StoreApp() {
  return (
    <div className="min-h-svh bg-white text-zinc-900">
      <Routes>
        <Route index element={<StoreHome />} />
        <Route path="p/:slug" element={<ProductPage />} />
        <Route path="*" element={<StoreHome />} />
      </Routes>
    </div>
  );
}

function useHome() {
  return useQuery({ queryKey: ['store-home'], queryFn: () => publicApi.get<Home>('/store'), staleTime: 60_000 });
}

// ------------------------------------------------------------------ topo (logo + busca + nichos)
function Header({ categories, current, query, onQuery }: { categories?: Category[]; current?: string | null; query?: string; onQuery?: (q: string) => void }) {
  const brand = useBrand();
  const navigate = useNavigate();
  const [q, setQ] = useState(query ?? '');
  useEffect(() => setQ(query ?? ''), [query]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (onQuery) onQuery(q.trim());
    else navigate(`/loja${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`);
  };
  return (
    <header className="sticky top-0 z-30 border-b border-zinc-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center gap-3 px-4 py-3 sm:gap-6 sm:py-4">
        <Link to="/loja" className="flex min-w-0 shrink-0 items-center gap-2" aria-label="Início da loja">
          <BrandMark brand={brand} className="h-9 w-9" iconClassName="h-5 w-5" />
          <span className="hidden max-w-[180px] truncate font-display text-lg font-bold tracking-tight sm:block">{brand.name}</span>
        </Link>
        <form onSubmit={submit} className="relative min-w-0 flex-1" role="search">
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              onQuery?.(e.target.value.trim());
            }}
            placeholder="Buscar materiais…"
            aria-label="Buscar produtos"
            className="h-11 w-full rounded-full border border-zinc-300 bg-white pl-4 pr-12 text-[15px] outline-none transition focus:border-zinc-900 focus:ring-4 focus:ring-zinc-900/5 sm:h-12 sm:pl-5"
          />
          <button type="submit" aria-label="Buscar" className="absolute right-1 top-1 flex h-9 w-9 items-center justify-center rounded-full text-white sm:h-10 sm:w-10" style={{ background: GREEN }}>
            <Search className="h-4 w-4" />
          </button>
        </form>
        <Link to="/membros/login" className="hidden shrink-0 text-sm font-semibold text-zinc-700 hover:text-zinc-950 sm:block">Minhas compras</Link>
      </div>
      {categories && categories.length > 0 && (
        <nav aria-label="Nichos" className="mx-auto flex max-w-6xl gap-1 overflow-x-auto px-4 pb-2 [scrollbar-width:none]">
          {[{ slug: '', name: 'Tudo', emoji: null as string | null }, ...categories].map((c) => {
            const on = (current ?? '') === c.slug;
            return (
              <Link
                key={c.slug || 'tudo'}
                to={c.slug ? `/loja?nicho=${c.slug}` : '/loja'}
                aria-current={on ? 'page' : undefined}
                className={cn('shrink-0 whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-medium transition', on ? 'bg-zinc-900 text-white' : 'text-zinc-700 hover:bg-zinc-100')}
              >
                {c.emoji ? `${c.emoji} ` : ''}
                {c.name}
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
}

// ------------------------------------------------------------------ vitrine
type Sort = 'relevancia' | 'menor' | 'maior' | 'az';
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function StoreHome() {
  const { data, isLoading, error } = useHome();
  const [params, setParams] = useSearchParams();
  const nicho = params.get('nicho');
  const q = params.get('q') ?? '';
  const [sort, setSort] = useState<Sort>('relevancia');
  const [view, setView] = useState<'list' | 'grid'>(() => (typeof window !== 'undefined' && window.innerWidth < 640 ? 'grid' : 'list'));
  const [buying, setBuying] = useState<string | null>(null);
  const cat = data?.categories.find((c) => c.slug === nicho) ?? null;
  const list = useMemo(() => {
    let l = (data?.products ?? []).filter((p) => !nicho || p.category === nicho);
    if (q) {
      const t = norm(q);
      l = l.filter((p) => norm(`${p.name} ${p.short ?? ''}`).includes(t));
    }
    if (sort === 'menor') l = [...l].sort((a, b) => a.price_cents - b.price_cents);
    if (sort === 'maior') l = [...l].sort((a, b) => b.price_cents - a.price_cents);
    if (sort === 'az') l = [...l].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    return l;
  }, [data, nicho, q, sort]);
  const setQuery = (v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set('q', v);
    else next.delete('q');
    setParams(next, { replace: true });
  };

  return (
    <>
      <Header categories={data?.categories} current={nicho} query={q} onQuery={setQuery} />
      <main className="mx-auto max-w-6xl px-4 pb-20 pt-6 sm:pt-8">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-display text-[28px] font-bold leading-tight tracking-tight sm:text-[38px]">{q ? `Resultados para “${q}”` : cat ? `${cat.emoji ? `${cat.emoji} ` : ''}${cat.name}` : 'Todos os materiais'}</h1>
            <p className="mt-1 text-sm text-zinc-500">{isLoading ? 'Carregando…' : `${list.length} ${list.length === 1 ? 'produto' : 'produtos'}`}</p>
          </div>
          <div className="flex items-center gap-2">
            <label className="relative">
              <span className="sr-only">Ordenar</span>
              <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="h-10 appearance-none rounded-full border border-zinc-200 bg-white pl-4 pr-9 text-sm font-medium text-zinc-800">
                <option value="relevancia">Mais relevantes</option>
                <option value="menor">Menor preço</option>
                <option value="maior">Maior preço</option>
                <option value="az">Nome (A–Z)</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-3 top-3 h-4 w-4 text-zinc-500" />
            </label>
            <div className="flex rounded-full border border-zinc-200 p-1">
              <button type="button" aria-label="Ver em lista" aria-pressed={view === 'list'} onClick={() => setView('list')} className={cn('rounded-full p-1.5', view === 'list' ? 'bg-emerald-50 text-emerald-700' : 'text-zinc-500')}><List className="h-4 w-4" /></button>
              <button type="button" aria-label="Ver em grade" aria-pressed={view === 'grid'} onClick={() => setView('grid')} className={cn('rounded-full p-1.5', view === 'grid' ? 'bg-emerald-50 text-emerald-700' : 'text-zinc-500')}><LayoutGrid className="h-4 w-4" /></button>
            </div>
          </div>
        </div>

        {error && <p className="mt-10 text-center text-zinc-500">Não foi possível carregar a loja. Atualize a página.</p>}
        {!isLoading && !error && !list.length && (
          <div className="mt-12 rounded-3xl border border-dashed border-zinc-300 p-10 text-center">
            <ShoppingBag className="mx-auto h-8 w-8 text-zinc-400" />
            <p className="mt-3 font-semibold">Nenhum produto encontrado</p>
            {(q || nicho) && <Link to="/loja" className="mt-2 inline-block text-sm font-semibold text-emerald-700 underline">Ver todos os produtos</Link>}
          </div>
        )}

        {view === 'list' ? (
          <ul className="mt-6 divide-y divide-zinc-100">
            {list.map((p) => (
              <li key={p.slug} className="grid grid-cols-[96px_minmax(0,1fr)] gap-4 py-6 sm:grid-cols-[180px_minmax(0,1fr)_200px] sm:gap-7">
                <Link to={`/loja/p/${p.slug}`} className="block overflow-hidden rounded-xl bg-zinc-100 ring-1 ring-zinc-200">
                  {p.image ? <img {...thumbProps(p.image, 180)} alt="" loading="lazy" decoding="async" className="aspect-square h-full w-full object-cover transition duration-300 hover:scale-105" /> : <div className="aspect-square" />}
                </Link>
                <div className="min-w-0">
                  {p.featured && <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800"><Zap className="h-3 w-3" /> Destaque</span>}
                  <Link to={`/loja/p/${p.slug}`} className="block font-display text-lg font-bold leading-snug tracking-tight hover:underline sm:text-[22px]">{p.name}</Link>
                  {p.short && <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-zinc-600 sm:text-[15px]">{p.short}</p>}
                  <div className="mt-3 flex flex-wrap items-center gap-3 sm:hidden">
                    <span className="text-lg font-bold">{brl(p.price_cents)}</span>
                    <button type="button" onClick={() => setBuying(p.slug)} className="rounded-full px-4 py-2 text-sm font-bold text-white" style={{ background: GREEN }}>Comprar</button>
                  </div>
                </div>
                <div className="hidden flex-col gap-2.5 sm:flex">
                  <span className="font-display text-[28px] font-bold leading-none">{brl(p.price_cents)}</span>
                  <span className="text-xs text-zinc-500">Pix · acesso imediato</span>
                  <button type="button" onClick={() => setBuying(p.slug)} className="mt-1 h-12 rounded-full text-[15px] font-bold text-white transition hover:brightness-110" style={{ background: GREEN }}>Comprar agora</button>
                  <Link to={`/loja/p/${p.slug}`} className="flex h-11 items-center justify-center rounded-full border border-zinc-300 text-sm font-semibold text-zinc-800 hover:bg-zinc-50">Ver detalhes</Link>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <ProductGrid items={list} onBuy={setBuying} className="mt-6" />
        )}
      </main>
      <StoreFooter />
      {buying && <BuyFromSlug slug={buying} onClose={() => setBuying(null)} />}
    </>
  );
}

function ProductGrid({ items, onBuy, className }: { items: Card[]; onBuy: (slug: string) => void; className?: string }) {
  return (
    <ul className={cn('grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 lg:grid-cols-4', className)}>
      {items.map((p) => (
        <li key={p.slug} className="flex min-w-0 flex-col">
          <Link to={`/loja/p/${p.slug}`} className="block overflow-hidden rounded-2xl bg-zinc-100 ring-1 ring-zinc-200">
            {p.image ? <img {...thumbProps(p.image, 300)} alt="" loading="lazy" decoding="async" className="aspect-square w-full object-cover transition duration-300 hover:scale-105" /> : <div className="aspect-square" />}
          </Link>
          <Link to={`/loja/p/${p.slug}`} className="mt-2.5 line-clamp-2 text-[15px] font-semibold leading-snug hover:underline">{p.name}</Link>
          <div className="mt-auto flex items-center justify-between gap-2 pt-2">
            <span className="text-[17px] font-bold">{brl(p.price_cents)}</span>
            <button type="button" onClick={() => onBuy(p.slug)} className="rounded-full px-3.5 py-1.5 text-sm font-bold text-white" style={{ background: GREEN }}>Comprar</button>
          </div>
        </li>
      ))}
    </ul>
  );
}

function StoreFooter() {
  const brand = useBrand();
  return (
    <footer className="border-t border-zinc-200 bg-zinc-50">
      <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-8 text-sm text-zinc-500 sm:flex-row sm:items-center sm:justify-between">
        <span>© {new Date().getFullYear()} {brand.name}</span>
        <span className="flex items-center gap-1.5"><ShieldCheck className="h-4 w-4 text-emerald-600" /> Pagamento seguro pelo Pix · acesso enviado na hora</span>
      </div>
    </footer>
  );
}

// ------------------------------------------------------------------ página do produto
function embeddedProduct(slug?: string): Product | undefined {
  try {
    const el = document.getElementById('ck-store-product');
    const j = el ? JSON.parse(el.textContent ?? '') : null;
    return j?.slug === slug ? j.data : undefined;
  } catch {
    return undefined;
  }
}

function useProduct(slug?: string) {
  return useQuery({ queryKey: ['store-product', slug], enabled: Boolean(slug), queryFn: () => publicApi.get<Product>(`/store/p/${slug}`), initialData: () => embeddedProduct(slug), staleTime: 60_000 });
}

function ProductPage() {
  const { slug } = useParams();
  const home = useHome();
  const { data: p, isLoading, error } = useProduct(slug);
  const [img, setImg] = useState(0);
  const [buying, setBuying] = useState<string | null>(null);
  const seen = useRef<string | null>(null);
  useEffect(() => setImg(0), [slug]);
  useEffect(() => {
    if (!p || seen.current === p.slug) return;
    seen.current = p.slug;
    document.title = p.name;
    initMetaPixel(p.pixel_id, { externalId: visitorExternalId() });
    pixel('ViewContent', { value: p.price_cents / 100, currency: 'BRL', content_type: 'product', content_ids: [p.code], content_name: p.name });
    track(p.checkout_slug, 'store_view', { store: p.slug }); // visita com UTM (relatório de origens)
  }, [p]);

  if (isLoading) return <><Header categories={home.data?.categories} /><div className="flex h-[60vh] items-center justify-center"><span className="h-8 w-8 animate-spin rounded-full border-2 border-zinc-200 border-t-zinc-900" /></div></>;
  if (error || !p)
    return (
      <>
        <Header categories={home.data?.categories} />
        <div className="mx-auto max-w-md px-4 py-24 text-center">
          <p className="text-lg font-semibold">Produto não encontrado</p>
          <Link to="/loja" className="mt-3 inline-block font-semibold text-emerald-700 underline">Voltar para a loja</Link>
        </div>
      </>
    );

  return (
    <>
      <Header categories={home.data?.categories} current={p.category?.slug ?? null} />
      <main className="mx-auto max-w-6xl px-4 pb-32 pt-5 sm:pb-20 sm:pt-8">
        <Link to={p.category ? `/loja?nicho=${p.category.slug}` : '/loja'} className="inline-flex items-center gap-1 text-sm font-medium text-zinc-500 hover:text-zinc-900"><ArrowLeft className="h-4 w-4" /> {p.category ? p.category.name : 'Todos os materiais'}</Link>
        <div className="mt-4 grid gap-8 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] lg:gap-12">
          <div className="min-w-0">
            <div className="flex aspect-square items-center justify-center overflow-hidden rounded-3xl bg-zinc-50 ring-1 ring-zinc-200">
              {p.images[img] ? <SharpImage key={p.images[img]} src={p.images[img]} alt={p.name} /> : null}
            </div>
            {p.images.length > 1 && (
              <div className="mt-3 flex gap-2 overflow-x-auto">
                {p.images.map((u, i) => (
                  <button key={u} type="button" onClick={() => setImg(i)} aria-label={`Foto ${i + 1}`} className={cn('h-16 w-16 shrink-0 overflow-hidden rounded-xl ring-2 transition', i === img ? 'ring-zinc-900' : 'ring-transparent opacity-70 hover:opacity-100')}>
                    <img {...thumbProps(u, 64)} alt="" className="h-full w-full object-cover" />
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="min-w-0">
            {p.category && <Link to={`/loja?nicho=${p.category.slug}`} className="text-xs font-bold uppercase tracking-wider text-emerald-700">{p.category.emoji ? `${p.category.emoji} ` : ''}{p.category.name}</Link>}
            <h1 className="mt-1 font-display text-[28px] font-bold leading-tight tracking-tight sm:text-[36px]">{p.name}</h1>
            {p.short && <p className="mt-3 text-[15px] leading-relaxed text-zinc-600">{p.short}</p>}
            <div className="mt-6 rounded-3xl border border-zinc-200 p-5">
              <p className="font-display text-[34px] font-bold leading-none">{brl(p.price_cents)}</p>
              <p className="mt-1.5 text-sm text-zinc-500">Pagamento único no Pix · acesso imediato no e-mail e WhatsApp</p>
              <button type="button" onClick={() => setBuying(p.slug)} className="mt-4 hidden h-14 w-full items-center justify-center gap-2 rounded-full text-[17px] font-extrabold text-white transition hover:brightness-110 sm:flex" style={{ background: GREEN }}>
                <QrCode className="h-5 w-5" /> Comprar agora
              </button>
              <ul className="mt-4 space-y-1.5 text-sm text-zinc-600">
                <li className="flex items-center gap-2"><Check className="h-4 w-4 text-emerald-600" /> Material digital: chega na hora</li>
                <li className="flex items-center gap-2"><ShieldCheck className="h-4 w-4 text-emerald-600" /> Compra segura pelo Pix</li>
              </ul>
            </div>
          </div>
        </div>

        {p.description && (
          <section className="mt-12 max-w-3xl">
            <h2 className="font-display text-xl font-bold">Sobre o material</h2>
            <div className="mt-3 whitespace-pre-line text-[15px] leading-relaxed text-zinc-700">{p.description}</div>
          </section>
        )}

        {p.related.length > 0 && (
          <section className="mt-14">
            <h2 className="font-display text-xl font-bold">Você também pode gostar</h2>
            <ProductGrid items={p.related.slice(0, 8)} onBuy={setBuying} className="mt-5" />
          </section>
        )}
      </main>
      {/* celular: botão de compra sempre visível */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-zinc-200 bg-white/95 p-3 backdrop-blur sm:hidden">
        <button type="button" onClick={() => setBuying(p.slug)} className="flex h-13 w-full items-center justify-center gap-2 rounded-full py-3.5 text-[16px] font-extrabold text-white" style={{ background: GREEN }}>
          <QrCode className="h-5 w-5" /> Comprar por {brl(p.price_cents)}
        </button>
      </div>
      <StoreFooter />
      {buying && (buying === p.slug ? <BuySheet product={p} onClose={() => setBuying(null)} /> : <BuyFromSlug slug={buying} onClose={() => setBuying(null)} />)}
    </>
  );
}

/**
 * Foto principal na resolução original e NUNCA esticada além do tamanho real (esticar é o que deixa a imagem
 * borrada): foto pequena aparece no tamanho dela, centralizada; foto grande ocupa o quadro todo.
 */
function SharpImage({ src, alt }: { src: string; alt: string }) {
  const [natural, setNatural] = useState<number | null>(null);
  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
  return (
    <img
      src={src}
      alt={alt}
      fetchPriority="high"
      decoding="async"
      onLoad={(e) => setNatural(e.currentTarget.naturalWidth)}
      style={natural ? { maxWidth: Math.max(natural / dpr, Math.min(natural, 520)) } : undefined}
      className="h-full w-full object-contain"
    />
  );
}

/** Popup de compra a partir do card (carrega o produto antes de abrir). */
function BuyFromSlug({ slug, onClose }: { slug: string; onClose: () => void }) {
  const { data } = useProduct(slug);
  if (!data)
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
        <span className="h-8 w-8 animate-spin rounded-full border-2 border-white/30 border-t-white" />
      </div>
    );
  return <BuySheet product={data} onClose={onClose} />;
}

// ------------------------------------------------------------------ popup de compra (Pix na hora)
const PREFILL_KEY = 'ck_store_buyer';
function BuySheet({ product: p, onClose }: { product: Product; onClose: () => void }) {
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(PREFILL_KEY) ?? 'null') as { name: string; email: string; phone: string } | null;
    } catch {
      return null;
    }
  })();
  const [v, setV] = useState({ name: saved?.name ?? '', email: saved?.email ?? '', phone: saved?.phone ?? '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [token, setToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fired = useRef(false);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    initMetaPixel(p.pixel_id, { externalId: visitorExternalId() });
    pixel('InitiateCheckout', { value: p.price_cents / 100, currency: 'BRL', content_type: 'product', content_ids: [p.code], num_items: 1 });
    return () => void (document.body.style.overflow = prev);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const create = useMutation({
    mutationFn: () => publicApi.post<{ token: string; order: Order }>(`/store/p/${p.slug}/buy`, { customer: { name: v.name.trim(), email: v.email.trim(), phone: nationalPhone(v.phone) }, tracking: collectTracking() }),
    onSuccess: (r) => setToken(r.token),
  });
  const order = useQuery({
    queryKey: ['store-order', token],
    enabled: Boolean(token),
    initialData: () => create.data?.order,
    queryFn: () => publicApi.get<Order>(`/orders/${token}`),
    refetchInterval: (q) => (q.state.data?.status === 'pending' ? 4000 : false),
    refetchIntervalInBackground: true,
  });
  const o = order.data;

  // Purchase no Pixel (mesmo event_id do servidor → a Meta não conta duas vezes)
  useEffect(() => {
    if (o?.status !== 'paid' || fired.current || !token) return;
    fired.current = true;
    try {
      if (localStorage.getItem(`ck_purchase_${token}`)) return;
      localStorage.setItem(`ck_purchase_${token}`, '1');
    } catch {
      /* ignore */
    }
    pixel('Purchase', { value: o.total_cents / 100, currency: 'BRL', content_type: 'product', content_ids: o.content_ids ?? [p.code], num_items: o.items.length }, o.purchase_event_id ?? undefined);
  }, [o?.status, token]); // eslint-disable-line react-hooks/exhaustive-deps

  function submit(e: FormEvent) {
    e.preventDefault();
    const err: Record<string, string> = {};
    if (v.name.trim().split(/\s+/).length < 2) err.name = 'Informe seu nome completo';
    if (!/^\S+@\S+\.\S{2,}$/.test(v.email.trim())) err.email = 'E-mail inválido';
    if (digits(v.phone).length < 10) err.phone = 'Informe seu WhatsApp com DDD';
    setErrors(err);
    if (Object.keys(err).length) return;
    try {
      localStorage.setItem(PREFILL_KEY, JSON.stringify(v)); // próxima compra na loja já vem preenchida
    } catch {
      /* ignore */
    }
    setPixelUser(p.pixel_id, { email: v.email, phone: v.phone, name: v.name, externalId: visitorExternalId() });
    pixel('AddPaymentInfo', { value: p.price_cents / 100, currency: 'BRL', content_type: 'product', content_ids: [p.code], payment_type: 'pix' });
    create.mutate();
  }
  async function copy() {
    if (!o?.pix_code) return;
    try {
      await navigator.clipboard.writeText(o.pix_code);
    } catch {
      const ta = Object.assign(document.createElement('textarea'), { value: o.pix_code });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  }

  const input = 'h-12 w-full rounded-xl border border-zinc-300 bg-white px-3.5 text-[16px] text-zinc-900 outline-none transition focus:border-zinc-900 focus:ring-4 focus:ring-zinc-900/10';
  const cta = 'flex w-full items-center justify-center gap-2 rounded-2xl py-4 text-[17px] font-extrabold text-white transition hover:brightness-110 disabled:opacity-70';
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="Comprar">
      <div className="max-h-[92vh] w-full max-w-[460px] overflow-y-auto rounded-t-3xl bg-white p-5 text-left shadow-2xl sm:rounded-3xl sm:p-6">
        <div className="mb-4 flex items-start gap-3">
          {p.images[0] && <img {...thumbProps(p.images[0], 56)} alt="" className="h-14 w-14 shrink-0 rounded-xl object-cover ring-1 ring-zinc-200" />}
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold uppercase tracking-wide text-emerald-700">{o?.status === 'paid' ? 'Tudo certo' : 'Falta pouco'}</p>
            <h2 className="line-clamp-2 text-[17px] font-bold leading-snug">{p.name}</h2>
            <p className="text-sm font-semibold text-zinc-900">{brl(p.price_cents)}</p>
          </div>
          {o?.status !== 'paid' && <button type="button" onClick={onClose} aria-label="Fechar" className="rounded-full p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"><X className="h-5 w-5" /></button>}
        </div>

        {!o && (
          <form onSubmit={submit} className="space-y-3" noValidate>
            <Field label="Nome completo" error={errors.name}><input className={input} autoComplete="name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} /></Field>
            <Field label="E-mail (para receber o acesso)" error={errors.email}><input className={input} type="email" inputMode="email" autoComplete="email" value={v.email} onChange={(e) => setV({ ...v, email: e.target.value })} /></Field>
            <Field label="WhatsApp" error={errors.phone}><input className={input} inputMode="tel" autoComplete="tel" value={v.phone} onChange={(e) => setV({ ...v, phone: maskPhone(e.target.value) })} placeholder="(11) 99999-9999" /></Field>
            {create.error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{create.error instanceof ApiError ? create.error.message : 'Não foi possível gerar o Pix. Tente de novo.'}</p>}
            <button type="submit" disabled={create.isPending} className={cta} style={{ background: GREEN }}>
              {create.isPending ? <span className="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" /> : <QrCode className="h-5 w-5" />} {create.isPending ? 'Gerando seu Pix…' : `Pagar ${brl(p.price_cents)} com Pix`}
            </button>
            <p className="flex items-center justify-center gap-1.5 text-xs text-zinc-500"><ShieldCheck className="h-3.5 w-3.5" /> Seus dados ficam protegidos</p>
          </form>
        )}

        {o && o.status !== 'paid' && (
          <div className="text-center">
            {o.pix_qr_image && <img src={o.pix_qr_image} alt="QR Code Pix" className="mx-auto h-52 w-52 rounded-xl border border-zinc-200 p-2" />}
            <p className="mt-3 text-sm text-zinc-600">Abra o app do seu banco e escaneie o QR Code, ou copie o código:</p>
            <button type="button" onClick={copy} className={`${cta} mt-3`} style={{ background: GREEN }}>
              {copied ? <Check className="h-5 w-5" /> : <Copy className="h-5 w-5" />} {copied ? 'Código copiado!' : 'Copiar código Pix'}
            </button>
            <p className="mt-2 break-all rounded-lg bg-zinc-50 px-3 py-2 text-left font-mono text-[11px] leading-snug text-zinc-500">{o.pix_code}</p>
            <p className="mt-4 flex items-center justify-center gap-2 text-sm font-medium text-zinc-700"><span className="h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400" /> Aguardando o pagamento… a tela muda sozinha.</p>
          </div>
        )}

        {o?.status === 'paid' && (
          <div className="text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-500 shadow-lg shadow-emerald-500/30"><Check className="h-8 w-8 text-white" strokeWidth={3} /></div>
            <h3 className="mt-3 text-xl font-bold">Pagamento aprovado!</h3>
            <p className="mt-1 text-sm text-zinc-600">Seu acesso já está liberado. Também enviamos para {o.customer?.email}.</p>
            <div className="mt-4 space-y-2">
              {o.delivery.filter((d) => d.url).map((d, i) => (
                <a key={i} href={d.url!} className="flex w-full items-center justify-center gap-2 rounded-2xl bg-emerald-500 py-4 text-[16px] font-extrabold text-white hover:bg-emerald-400">
                  {d.url!.includes('/membros') ? 'Entrar na área de membros' : `Acessar ${d.name}`} <ExternalLink className="h-4 w-4" />
                </a>
              ))}
              <button type="button" onClick={onClose} className="flex w-full items-center justify-center rounded-2xl border border-zinc-300 py-3.5 text-[15px] font-bold text-zinc-800 hover:bg-zinc-50">Continuar comprando</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Field({ label, error, children }: { label: string; error?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-zinc-700">{label}</span>
      {children}
      {error && <span className="mt-1 block text-xs font-medium text-red-600">{error}</span>}
    </label>
  );
}
