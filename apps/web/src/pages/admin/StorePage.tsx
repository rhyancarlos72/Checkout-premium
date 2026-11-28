import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ExternalLink, Pencil, Plus, Star, Store, Trash2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ImageUpload } from '@/components/ImageUpload';
import { Button, Card, cn, EmptyState, Field, Input, Modal, PageLoader, Switch, Textarea, useToast } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { brl } from '@/lib/format';
import { PageHeader } from './AdminApp';

/** Painel → Loja: nichos e quais produtos aparecem na vitrine (/loja), com resumo, descrição e fotos. */
interface Category { id: string; name: string; slug: string; emoji: string | null; sort: number; active: boolean }
interface StoreProduct {
  id: string;
  name: string;
  code: string;
  image_url: string | null;
  description: string | null;
  active: boolean;
  club: boolean;
  price_cents: number;
  has_checkout: boolean;
  /** entrega cadastrada (link, arquivo ou área de membros): sem ela o produto não aparece na loja */
  has_delivery?: boolean;
  store_visible: boolean;
  store_slug: string | null;
  category_id: string | null;
  short_description: string | null;
  long_description: string | null;
  gallery: string[];
  store_featured: boolean;
}
const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : 'Não foi possível salvar');

export default function StorePage() {
  const [tab, setTab] = useState<'produtos' | 'nichos'>('produtos');
  return (
    <>
      <PageHeader
        title="Loja"
        subtitle="Sua vitrine em /loja: os produtos por nicho, com página própria e compra pelo Pix sem sair da loja."
        action={
          <a href="/loja" target="_blank" rel="noopener noreferrer">
            <Button variant="secondary" className="whitespace-nowrap"><ExternalLink className="h-4 w-4" /> Abrir a loja</Button>
          </a>
        }
      />
      <div className="mb-6 inline-flex rounded-xl border border-zinc-200 bg-white p-1">
        {(['produtos', 'nichos'] as const).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={cn('rounded-lg px-4 py-2 text-sm font-semibold transition', tab === t ? 'bg-blue-600 text-white' : 'text-zinc-600 hover:bg-zinc-100')}>
            {t === 'produtos' ? 'Produtos na loja' : 'Nichos'}
          </button>
        ))}
      </div>
      {tab === 'produtos' ? <ProductsTab /> : <CategoriesTab />}
    </>
  );
}

function useCategories() {
  return useQuery({ queryKey: ['store-admin', 'categories'], queryFn: () => adminApi.get<{ ready: boolean; categories: Category[] }>('/store/categories') });
}

// ------------------------------------------------------------------ produtos
function ProductsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['store-admin', 'products'], queryFn: () => adminApi.get<{ ready: boolean; products: StoreProduct[] }>('/store/products') });
  const cats = useCategories();
  const [editing, setEditing] = useState<StoreProduct | null>(null);
  const [filter, setFilter] = useState<'todos' | 'na-loja' | 'fora'>('todos');
  const refresh = () => qc.invalidateQueries({ queryKey: ['store-admin'] });
  const save = useMutation({
    mutationFn: (p: { id: string; patch: Record<string, unknown> }) => adminApi.put(`/store/products/${p.id}`, p.patch),
    onSuccess: refresh,
    onError: (e) => toast.err(errMsg(e)),
  });
  const bulk = useMutation({
    mutationFn: (b: { ids: string[]; store_visible?: boolean; category_id?: string | null }) => adminApi.post('/store/products/bulk', b),
    onSuccess: () => (refresh(), toast.ok('Loja atualizada')),
    onError: (e) => toast.err(errMsg(e)),
  });
  const all = (q.data?.products ?? []).filter((p) => p.active && !p.club && p.has_checkout);
  const list = useMemo(() => all.filter((p) => (filter === 'todos' ? true : filter === 'na-loja' ? p.store_visible : !p.store_visible)), [all, filter]);
  if (q.isLoading) return <PageLoader />;
  if (q.data && !q.data.ready) return <Card><p className="text-sm text-amber-700">Falta rodar o SQL da loja no Supabase (20261127000000_store.sql).</p></Card>;
  const visible = all.filter((p) => p.store_visible).length;

  return (
    <div className="space-y-4">
      {toast.node}
      <Card>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-semibold">{visible} de {all.length} produtos na loja</p>
            <p className="text-sm text-zinc-500">Ligue "Na loja" e escolha o nicho. O preço é o do checkout do produto. Clube e produtos sem checkout ativo ficam de fora.</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button size="sm" variant="secondary" loading={bulk.isPending} onClick={() => bulk.mutate({ ids: all.map((p) => p.id), store_visible: true })}>Mostrar todos</Button>
            <Button size="sm" variant="ghost" onClick={() => confirm('Tirar todos os produtos da loja?') && bulk.mutate({ ids: all.map((p) => p.id), store_visible: false })}>Esconder todos</Button>
          </div>
        </div>
        <div className="mt-4 flex gap-1">
          {(['todos', 'na-loja', 'fora'] as const).map((f) => (
            <button key={f} type="button" onClick={() => setFilter(f)} className={cn('rounded-full px-3 py-1 text-xs font-semibold', filter === f ? 'bg-blue-600 text-white' : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200')}>
              {f === 'todos' ? 'Todos' : f === 'na-loja' ? 'Na loja' : 'Fora da loja'}
            </button>
          ))}
        </div>
      </Card>

      {!list.length ? (
        <EmptyState icon={<Store className="h-6 w-6" />} title="Nenhum produto aqui" text="Troque o filtro acima." />
      ) : (
        <Card className="p-0">
          <ul className="divide-y divide-zinc-100">
            {list.map((p) => (
              <li key={p.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  {p.image_url ? <RowImage url={p.image_url} /> : <div className="h-12 w-12 shrink-0 rounded-lg bg-zinc-100" />}
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{p.name}</p>
                    <p className="truncate text-xs text-zinc-500">
                      {brl(p.price_cents)}
                      {p.store_slug && p.store_visible ? <> · <a href={`/loja/p/${p.store_slug}`} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">/loja/p/{p.store_slug}</a></> : null}
                      {p.store_visible && !p.short_description && !p.description ? <span className="text-amber-600"> · sem descrição</span> : null}
                      {p.has_delivery === false ? <span className="font-semibold text-red-600"> · sem entrega cadastrada: não aparece na loja (Produtos → Entrega)</span> : null}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                  <select
                    value={p.category_id ?? ''}
                    onChange={(e) => save.mutate({ id: p.id, patch: { category_id: e.target.value || null } })}
                    aria-label={`Nicho de ${p.name}`}
                    className="h-9 max-w-[180px] rounded-lg border border-zinc-300 bg-white px-2 text-sm"
                  >
                    <option value="">Sem nicho</option>
                    {(cats.data?.categories ?? []).map((c) => <option key={c.id} value={c.id}>{c.emoji ? `${c.emoji} ` : ''}{c.name}</option>)}
                  </select>
                  <button
                    type="button"
                    onClick={() => save.mutate({ id: p.id, patch: { store_featured: !p.store_featured } })}
                    aria-label={p.store_featured ? 'Tirar dos destaques' : 'Destacar'}
                    title={p.store_featured ? 'Em destaque (aparece primeiro)' : 'Destacar (aparece primeiro)'}
                    className={cn('rounded-lg p-2 transition', p.store_featured ? 'text-amber-500' : 'text-zinc-300 hover:text-zinc-500')}
                  >
                    <Star className="h-5 w-5" fill={p.store_featured ? 'currentColor' : 'none'} />
                  </button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(p)}><Pencil className="h-4 w-4" /> Editar</Button>
                  <Switch checked={p.store_visible} onChange={(v) => save.mutate({ id: p.id, patch: { store_visible: v } })} label="Na loja" />
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {editing && <EditProduct product={editing} onClose={() => setEditing(null)} onSaved={() => (refresh(), setEditing(null), toast.ok('Produto salvo'))} />}
    </div>
  );
}

/** Miniatura da linha + aviso quando a foto é pequena (fica borrada na página do produto). */
function RowImage({ url }: { url: string }) {
  const [small, setSmall] = useState(false);
  return (
    <div className="relative shrink-0">
      <img src={url} alt="" onLoad={(e) => setSmall(e.currentTarget.naturalWidth < 900)} className="h-12 w-12 rounded-lg object-cover ring-1 ring-zinc-200" />
      {small && <span title="Foto pequena: envie de novo em alta resolução (Editar → Foto principal)" className="absolute -bottom-1 -right-1 rounded-full bg-amber-500 px-1 text-[9px] font-bold text-white">baixa</span>}
    </div>
  );
}

function EditProduct({ product: p, onClose, onSaved }: { product: StoreProduct; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    store_slug: p.store_slug ?? '',
    short_description: p.short_description ?? '',
    long_description: p.long_description ?? p.description ?? '',
    gallery: p.gallery ?? [],
    image_url: p.image_url ?? '',
  });
  const save = useMutation({
    mutationFn: () => {
      const { image_url, ...rest } = f;
      return adminApi.put(`/store/products/${p.id}`, { ...rest, store_slug: f.store_slug.trim() || null, ...(image_url ? { image_url } : {}) });
    },
    onSuccess: onSaved,
    onError: (e) => toast.err(errMsg(e)),
  });
  return (
    <Modal open onClose={onClose} title={`Loja · ${p.name}`} wide>
      {toast.node}
      <form className="space-y-4" onSubmit={(e) => (e.preventDefault(), save.mutate())}>
        <Field label="Endereço do produto" hint="Vazio = gerado pelo nome. Só letras minúsculas, números e hífen.">
          <div className="flex items-center gap-1">
            <span className="shrink-0 text-sm text-zinc-500">/loja/p/</span>
            <Input value={f.store_slug} onChange={(e) => setF({ ...f, store_slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} placeholder="kit-2500-atividades" />
          </div>
        </Field>
        <Field label="Resumo (aparece na vitrine)" hint={`${f.short_description.length}/220`}>
          <Textarea rows={2} maxLength={220} value={f.short_description} onChange={(e) => setF({ ...f, short_description: e.target.value })} placeholder="Ex.: Mais de 2.500 atividades prontas para imprimir, da educação infantil ao 5º ano." />
        </Field>
        <Field label="Descrição completa (página do produto)" hint="Pode usar quebras de linha.">
          <Textarea rows={8} maxLength={8000} value={f.long_description} onChange={(e) => setF({ ...f, long_description: e.target.value })} />
        </Field>
        <div className="max-w-sm">
          <ImageUpload kind="product" label="Foto principal (quadrada, mínimo 1200×1200 px)" value={f.image_url || null} onChange={(url) => setF((cur) => ({ ...cur, image_url: url.split('#')[0] }))} />
          <p className="mt-1 text-xs text-zinc-500">É a mesma foto do checkout. Envie em alta resolução para não ficar borrada na página do produto.</p>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">Fotos extras <span className="font-normal text-zinc-500">(a 1ª foto é a imagem do produto)</span></p>
          <div className="flex flex-wrap gap-2">
            {f.gallery.map((u, i) => (
              <div key={u} className="relative h-20 w-20 overflow-hidden rounded-lg ring-1 ring-zinc-200">
                <img src={u} alt="" className="h-full w-full object-cover" />
                <button type="button" aria-label="Remover foto" onClick={() => setF({ ...f, gallery: f.gallery.filter((_, j) => j !== i) })} className="absolute right-1 top-1 rounded-full bg-black/60 p-0.5 text-white"><X className="h-3.5 w-3.5" /></button>
              </div>
            ))}
          </div>
          {f.gallery.length < 8 && (
            <div className="mt-2 max-w-sm">
              <ImageUpload kind="product" label="Adicionar foto" value={null} onChange={(url) => url && setF((cur) => ({ ...cur, gallery: [...cur.gallery, url.split('#')[0]] }))} />
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button type="submit" loading={save.isPending}>Salvar</Button>
        </div>
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ nichos
function CategoriesTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useCategories();
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState('');
  const [edit, setEdit] = useState<{ id: string; name: string; emoji: string } | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ['store-admin'] });
  const run = useMutation({ mutationFn: (fn: () => Promise<unknown>) => fn(), onSuccess: refresh, onError: (e) => toast.err(errMsg(e)) });
  const list = q.data?.categories ?? [];
  if (q.isLoading) return <PageLoader />;
  if (q.data && !q.data.ready) return <Card><p className="text-sm text-amber-700">Falta rodar o SQL da loja no Supabase (20261127000000_store.sql).</p></Card>;
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    const ids = list.map((c) => c.id);
    [ids[i], ids[j]] = [ids[j], ids[i]];
    run.mutate(() => adminApi.post('/store/categories/reorder', { ids }));
  };
  return (
    <div className="space-y-4">
      {toast.node}
      <Card>
        <p className="font-semibold">Nichos da loja</p>
        <p className="mt-1 text-sm text-zinc-500">Aparecem como abas no topo da loja, nesta ordem. Nicho sem produto não aparece para o cliente.</p>
        {list.length > 0 && (
          <ul className="mt-4 divide-y divide-zinc-100 rounded-xl border border-zinc-200">
            {list.map((c, i) => (
              <li key={c.id} className="flex items-center gap-2 px-3 py-2">
                {edit?.id === c.id ? (
                  <form className="flex flex-1 gap-2" onSubmit={(e) => (e.preventDefault(), run.mutate(() => adminApi.put(`/store/categories/${c.id}`, { name: edit.name, emoji: edit.emoji, active: c.active })), setEdit(null))}>
                    <Input value={edit.emoji} onChange={(e) => setEdit({ ...edit, emoji: e.target.value })} className="w-16" aria-label="Emoji" maxLength={8} />
                    <Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} aria-label="Nome do nicho" maxLength={40} autoFocus />
                    <Button type="submit" size="sm">Salvar</Button>
                  </form>
                ) : (
                  <p className="min-w-0 flex-1 truncate font-medium">{c.emoji ? `${c.emoji} ` : ''}{c.name}</p>
                )}
                <div className="flex shrink-0">
                  <IconBtn label="Subir" onClick={() => move(i, -1)}><ArrowUp className="h-4 w-4" /></IconBtn>
                  <IconBtn label="Descer" onClick={() => move(i, 1)}><ArrowDown className="h-4 w-4" /></IconBtn>
                  <IconBtn label="Renomear" onClick={() => setEdit({ id: c.id, name: c.name, emoji: c.emoji ?? '' })}><Pencil className="h-4 w-4" /></IconBtn>
                  <IconBtn label="Excluir nicho" danger onClick={() => confirm(`Excluir o nicho “${c.name}”? Os produtos continuam na loja, sem nicho.`) && run.mutate(() => adminApi.del(`/store/categories/${c.id}`))}><Trash2 className="h-4 w-4" /></IconBtn>
                </div>
              </li>
            ))}
          </ul>
        )}
        <form
          className="mt-4 flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim().length < 2) return toast.err('Dê um nome ao nicho');
            run.mutate(() => adminApi.post('/store/categories', { name: name.trim(), emoji: emoji.trim() }));
            setName('');
            setEmoji('');
          }}
        >
          <Input value={emoji} onChange={(e) => setEmoji(e.target.value)} placeholder="🎒" aria-label="Emoji do nicho" className="sm:w-20" maxLength={8} />
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Alfabetização" aria-label="Nome do novo nicho" maxLength={40} />
          <Button type="submit" className="shrink-0"><Plus className="h-4 w-4" /> Novo nicho</Button>
        </form>
      </Card>
    </div>
  );
}

function IconBtn({ label, onClick, children, danger }: { label: string; onClick: () => void; children: React.ReactNode; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label} className={cn('rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-100', danger ? 'hover:text-red-600' : 'hover:text-zinc-700')}>
      {children}
    </button>
  );
}
