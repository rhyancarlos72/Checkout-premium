import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clapperboard, MousePointerClick, Plus, Rocket, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { ImageUpload } from '@/components/ImageUpload';
import { Button, cn, Field, Input, Modal, Select, Switch, Textarea } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { brl, centsToInput, parseMoney, productCode } from '@/lib/format';
import type { Product } from './ProductsPage';

export interface Upsell {
  id: string;
  product_id: string;
  offer_product_id: string;
  headline: string | null;
  title: string | null;
  description: string | null;
  image_url: string | null;
  price_cents: number;
  compare_at_cents: number | null;
  cta_text: string | null;
  active: boolean;
  /** página de vendas upsell: depois de pagar, a pessoa vai para ela (no lugar do popup) */
  page_id?: string | null;
}
interface PageOpt { id: string; slug: string; title: string; active: boolean; checkout: { slug: string; name: string } | null }

/** Upsell 2 e 3 do produto (sequência): popup com 1 clique para o Pix. */
export interface SeqOffer { active: boolean; offer_product_id: string; price_cents: number; compare_at_cents: number | null; headline: string; title: string; description: string; image_url: string | null; cta_text: string }

/**
 * Seção do card do produto: Upsell 1, 2 e 3 depois do pagamento.
 * Upsell 1 aparece quando o Pix é aprovado; comprando ou recusando, aparece o 2, e depois o 3.
 */
export function UpsellSection({ product, products, upsell, seq, onEdit, onEditSeq }: { product: Product; products: Product[]; upsell?: Upsell; seq?: (SeqOffer | null)[]; onEdit: () => void; onEditSeq: (n: 2 | 3) => void }) {
  const offer = upsell ? products.find((p) => p.id === upsell.offer_product_id) : null;
  const nameOf = (id: string) => products.find((p) => p.id === id)?.name ?? 'Oferta';
  const row = (label: string, onClick: () => void, filled: { icon: ReactNode; name: string; price: number; active: boolean } | null) => (
    <button onClick={onClick} className={cn('flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition', filled ? (filled.active ? 'bg-violet-50 hover:bg-violet-100' : 'bg-zinc-100 hover:bg-zinc-200') : 'border border-dashed border-zinc-300 text-zinc-500 hover:border-violet-500 hover:text-violet-600')}>
      <span className="w-[58px] shrink-0 font-semibold text-zinc-500">{label}</span>
      {filled ? (
        <>
          {filled.icon}
          <span className="pv min-w-0 flex-1 truncate font-medium text-zinc-800">{filled.name}</span>
          {!filled.active && <span className="shrink-0 text-[11px] text-zinc-500">pausado</span>}
          <span className="pv shrink-0 font-semibold tabular-nums text-zinc-700">{brl(filled.price)}</span>
        </>
      ) : (
        <span className="flex flex-1 items-center gap-1.5"><Plus className="h-3.5 w-3.5" /> Selecionar produto</span>
      )}
    </button>
  );
  const s2 = seq?.[0] ?? null;
  const s3 = seq?.[1] ?? null;
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Upsell (após o pagamento)</p>
      </div>
      <div className="space-y-1.5">
        {row('Upsell 1', onEdit, upsell ? { icon: upsell.page_id ? <Clapperboard className="h-3.5 w-3.5 shrink-0 text-violet-600" /> : <Rocket className="h-3.5 w-3.5 shrink-0 text-violet-600" />, name: upsell.page_id ? `Página de vendas · ${offer?.name ?? ''}` : upsell.title || offer?.name || 'Oferta', price: upsell.price_cents, active: upsell.active } : null)}
        {row('Upsell 2', () => onEditSeq(2), s2 ? { icon: <Rocket className="h-3.5 w-3.5 shrink-0 text-violet-600" />, name: s2.title || nameOf(s2.offer_product_id), price: s2.price_cents, active: s2.active } : null)}
        {row('Upsell 3', () => onEditSeq(3), s3 ? { icon: <Rocket className="h-3.5 w-3.5 shrink-0 text-violet-600" />, name: s3.title || nameOf(s3.offer_product_id), price: s3.price_cents, active: s3.active } : null)}
      </div>
      {upsell && upsell.offer_product_id === product.id && <p className="mt-1 text-[11px] text-red-600">O upsell precisa ser outro produto.</p>}
    </div>
  );
}

/** Upsell 2 ou 3: aparece depois que a pessoa compra ou recusa o upsell anterior (popup, 1 clique para o Pix). */
export function SeqUpsellModal({ product, products, n, initial, onClose, toast }: { product: Product; products: Product[]; n: 2 | 3; initial: SeqOffer | null; onClose: () => void; toast: { ok: (m: string) => void; err: (m: string) => void } }) {
  const qc = useQueryClient();
  const others = products.filter((p) => p.id !== product.id);
  const [f, setF] = useState({
    offer_product_id: initial?.offer_product_id ?? '',
    headline: initial?.headline ?? '',
    title: initial?.title ?? '',
    description: initial?.description ?? '',
    image_url: initial?.image_url ?? '',
    price: initial ? centsToInput(initial.price_cents) : '',
    compare: initial?.compare_at_cents ? centsToInput(initial.compare_at_cents) : '',
    cta_text: initial?.cta_text ?? '',
    active: initial?.active ?? true,
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const offer = others.find((p) => p.id === f.offer_product_id);
  const done = (msg: string) => (qc.invalidateQueries({ queryKey: ['upsells-seq'] }), toast.ok(msg), onClose());
  const save = useMutation({
    mutationFn: () =>
      adminApi.put(`/products/${product.id}/upsell/${n}`, {
        active: f.active,
        offer_product_id: f.offer_product_id,
        price_cents: parseMoney(f.price),
        compare_at_cents: f.compare ? parseMoney(f.compare) : null,
        headline: f.headline || 'Espere! Seu pedido pode ficar ainda melhor',
        title: f.title,
        description: f.description,
        image_url: f.image_url || null,
        cta_text: f.cta_text || 'Quero aproveitar',
      }),
    onSuccess: () => done(`Upsell ${n} salvo`),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro ao salvar'),
  });
  const remove = useMutation({
    mutationFn: () => adminApi.del(`/products/${product.id}/upsell/${n}`),
    onSuccess: () => done(`Upsell ${n} removido`),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro ao remover'),
  });
  return (
    <Modal open onClose={onClose} title={`Upsell ${n} de “${product.name}”`} wide>
      <div className="space-y-5">
        <p className="rounded-xl bg-violet-50 p-3 text-sm text-violet-800">Aparece em um popup depois que o cliente <b>compra ou recusa o Upsell {n - 1}</b>. Se aceitar, recebe um Pix só deste produto, sem preencher nada. Quem já tem o produto pula para o próximo.</p>
        <Field label="Produto oferecido">
          <Select
            value={f.offer_product_id}
            onChange={(e) => {
              const p = others.find((o) => o.id === e.target.value);
              set({ offer_product_id: e.target.value, ...(p && !f.price ? { price: centsToInput(Math.round(p.price_cents * 0.6)), compare: centsToInput(p.price_cents) } : {}) });
            }}
          >
            <option value="">Escolha um produto…</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>{p.number ? `ID: ${productCode(p.number)} · ` : ''}{p.name} ({brl(p.price_cents)})</option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Preço da oferta (R$)"><Input value={f.price} onChange={(e) => set({ price: e.target.value })} inputMode="decimal" placeholder="Ex.: 9,90" /></Field>
          <Field label="Preço “De” riscado (opcional)"><Input value={f.compare} onChange={(e) => set({ compare: e.target.value })} inputMode="decimal" placeholder={offer ? centsToInput(offer.price_cents) : 'Ex.: 27,00'} /></Field>
        </div>
        <Field label="Chamada do topo"><Input value={f.headline} maxLength={120} onChange={(e) => set({ headline: e.target.value })} placeholder="Espere! Seu pedido pode ficar ainda melhor" /></Field>
        <Field label="Título da oferta" hint="Vazio = nome do produto"><Input value={f.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} placeholder={offer?.name ?? ''} /></Field>
        <Field label="Descrição"><Textarea rows={3} value={f.description} maxLength={600} onChange={(e) => set({ description: e.target.value })} placeholder={offer?.description ?? 'Por que vale a pena levar agora?'} /></Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ImageUpload kind="thumb" label="Imagem (vazio = imagem do produto)" value={f.image_url} onChange={(url) => set({ image_url: url })} />
          <Field label="Texto do botão"><Input value={f.cta_text} maxLength={60} onChange={(e) => set({ cta_text: e.target.value })} placeholder="Quero aproveitar" /></Field>
        </div>
        <Switch checked={f.active} onChange={(v) => set({ active: v })} label="Oferta ativa" />
        <div className="flex flex-wrap items-center gap-2">
          {initial && <Button variant="ghost" loading={remove.isPending} onClick={() => confirm(`Remover o Upsell ${n}?`) && remove.mutate()}><Trash2 className="h-4 w-4" /> Remover</Button>}
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button loading={save.isPending} disabled={!f.offer_product_id || parseMoney(f.price) < 100} onClick={() => save.mutate()}>Salvar upsell {n}</Button>
        </div>
      </div>
    </Modal>
  );
}

export function UpsellModal({ product, products, upsell, onClose, toast }: { product: Product; products: Product[]; upsell?: Upsell; onClose: () => void; toast: { ok: (m: string) => void; err: (m: string) => void } }) {
  const qc = useQueryClient();
  const others = products.filter((p) => p.id !== product.id);
  // páginas de vendas upsell (só o dono da plataforma tem; para os outros a opção nem aparece)
  const pages = useQuery({ queryKey: ['upsell-pages'], queryFn: () => adminApi.get<{ pages: PageOpt[] }>('/upsell-pages'), retry: false });
  const pageList = pages.data?.pages ?? [];
  const [mode, setMode] = useState<'popup' | 'page'>(upsell?.page_id ? 'page' : 'popup');
  const [pageId, setPageId] = useState(upsell?.page_id ?? '');
  const [f, setF] = useState({
    offer_product_id: upsell?.offer_product_id ?? '',
    headline: upsell?.headline ?? '',
    title: upsell?.title ?? '',
    description: upsell?.description ?? '',
    image_url: upsell?.image_url ?? '',
    price: upsell ? centsToInput(upsell.price_cents) : '',
    compare: upsell?.compare_at_cents ? centsToInput(upsell.compare_at_cents) : '',
    cta_text: upsell?.cta_text ?? '',
    active: upsell?.active ?? true,
  });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const offer = others.find((p) => p.id === f.offer_product_id);
  const done = (msg: string) => (qc.invalidateQueries({ queryKey: ['upsells'] }), toast.ok(msg), onClose());
  const save = useMutation({
    mutationFn: () =>
      mode === 'page'
        ? adminApi.put(`/products/${product.id}/upsell`, { page_id: pageId, active: f.active })
        : adminApi.put(`/products/${product.id}/upsell`, {
        page_id: null,
        offer_product_id: f.offer_product_id,
        headline: f.headline || null,
        title: f.title || null,
        description: f.description || null,
        image_url: f.image_url || '',
        price_cents: parseMoney(f.price),
        compare_at_cents: f.compare ? parseMoney(f.compare) : null,
        cta_text: f.cta_text || null,
        active: f.active,
      }),
    onSuccess: () => done('Upsell salvo'),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro ao salvar'),
  });
  const remove = useMutation({
    mutationFn: () => adminApi.del(`/products/${product.id}/upsell`),
    onSuccess: () => done('Upsell removido'),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro ao remover'),
  });

  return (
    <Modal open onClose={onClose} title={`Upsell de “${product.name}”`} wide>
      <div className="space-y-5">
        {pageList.length > 0 && (
          <div className="grid gap-2 sm:grid-cols-2">
            {([
              ['popup', MousePointerClick, 'Popup com oferta', 'A oferta aparece em um popup na página de pagamento aprovado.'],
              ['page', Clapperboard, 'Redirecionar para página de vendas', 'Depois de pagar, a pessoa vai para a sua página upsell (vídeo + Pix na página).'],
            ] as const).map(([m, Icon, t, d]) => (
              <button key={m} type="button" onClick={() => setMode(m)} className={cn('rounded-xl border p-3 text-left transition', mode === m ? 'border-violet-500 bg-violet-50 ring-2 ring-violet-500/20' : 'border-zinc-200 hover:border-zinc-300')}>
                <span className="flex items-center gap-2 text-sm font-semibold text-zinc-900"><Icon className="h-4 w-4 text-violet-600" /> {t}</span>
                <span className="mt-1 block text-xs text-zinc-500">{d}</span>
              </button>
            ))}
          </div>
        )}
        {mode === 'page' ? (
          <>
            <p className="rounded-xl bg-violet-50 p-3 text-sm text-violet-800">Assim que o Pix de <b>{product.name}</b> for aprovado, a pessoa vê “Pagamento aprovado” e vai para a página de vendas, já com os dados preenchidos (compra em um toque). Se tocar em <b>“Não quero, obrigado”</b>, volta para a página de acesso do material que comprou.</p>
            <Field label="Página de vendas upsell" hint="Crie e edite as páginas em “Páginas upsell”.">
              <Select value={pageId} onChange={(e) => setPageId(e.target.value)}>
                <option value="">Escolha a página…</option>
                {pageList.map((p) => (
                  <option key={p.id} value={p.id}>{p.title} (/oferta/{p.slug}){p.active ? '' : ' · pausada'}</option>
                ))}
              </Select>
            </Field>
          </>
        ) : (
        <>
        <p className="rounded-xl bg-violet-50 p-3 text-sm text-violet-800">Assim que o Pix de <b>{product.name}</b> for aprovado, o cliente vê esta oferta em um popup. Se aceitar, recebe um Pix só do adicional, sem preencher nada. Se recusar, segue para a página de acesso.</p>
        <Field label="Produto oferecido">
          <Select
            value={f.offer_product_id}
            onChange={(e) => {
              const p = others.find((o) => o.id === e.target.value);
              set({ offer_product_id: e.target.value, ...(p && !f.price ? { price: centsToInput(Math.round(p.price_cents * 0.6)), compare: centsToInput(p.price_cents) } : {}) });
            }}
          >
            <option value="">Escolha um produto…</option>
            {others.map((p) => (
              <option key={p.id} value={p.id}>{p.number ? `ID: ${productCode(p.number)} · ` : ''}{p.name} ({brl(p.price_cents)})</option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Preço da oferta (R$)"><Input value={f.price} onChange={(e) => set({ price: e.target.value })} inputMode="decimal" placeholder="Ex.: 19,90" /></Field>
          <Field label="Preço “De” riscado (opcional)"><Input value={f.compare} onChange={(e) => set({ compare: e.target.value })} inputMode="decimal" placeholder={offer ? centsToInput(offer.price_cents) : 'Ex.: 47,00'} /></Field>
        </div>
        <Field label="Chamada do topo" hint="Ex.: Espere! Uma oferta exclusiva para você"><Input value={f.headline} onChange={(e) => set({ headline: e.target.value })} placeholder="Espere! Uma oferta exclusiva para você" /></Field>
        <Field label="Título da oferta" hint="Vazio = nome do produto"><Input value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder={offer?.name ?? ''} /></Field>
        <Field label="Descrição"><Textarea rows={3} value={f.description} onChange={(e) => set({ description: e.target.value })} placeholder={offer?.description ?? 'Por que vale a pena levar agora?'} /></Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ImageUpload kind="thumb" label="Imagem (vazio = imagem do produto)" value={f.image_url} onChange={(url) => set({ image_url: url })} />
          <Field label="Texto do botão" hint="Vazio = “Sim, quero por R$ X”"><Input value={f.cta_text} onChange={(e) => set({ cta_text: e.target.value })} placeholder="Sim, quero aproveitar!" /></Field>
        </div>
        </>
        )}
        <Switch checked={f.active} onChange={(v) => set({ active: v })} label="Oferta ativa" />
        <div className="flex flex-wrap items-center gap-2">
          {upsell && <Button variant="ghost" loading={remove.isPending} onClick={() => confirm('Remover o upsell deste produto?') && remove.mutate()}><Trash2 className="h-4 w-4" /> Remover</Button>}
          <span className="flex-1" />
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button loading={save.isPending} disabled={mode === 'page' ? !pageId : !f.offer_product_id || parseMoney(f.price) < 100} onClick={() => save.mutate()}>Salvar upsell</Button>
        </div>
      </div>
    </Modal>
  );
}
