import { ImageUpload } from '@/components/ImageUpload';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Check, Copy, CopyPlus, ExternalLink, Link2, Palette, Pencil, Plus, Search, Trash2, Zap } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { Badge, Button, cn, Card, EmptyState, Field, Input, Modal, PageLoader, Select, Switch, Textarea, useToast } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { checkoutUrl } from '@/lib/links';
import { brl, centsToInput, parseMoney, productCode } from '@/lib/format';
import { PageHeader } from './AdminApp';
import { ProductBumpsModal } from './ProductBumpsModal';
import { SeqUpsellModal, UpsellModal, UpsellSection, type SeqOffer, type Upsell } from './ProductUpsell';
import { useCrud } from './crud';
import { useMe } from '@/lib/me';
import { ClubPlans } from './ClubPlans';

export interface Product {
  id: string;
  /** ID numérico próprio (#1001…) */
  number?: number;
  name: string;
  description: string | null;
  price_cents: number;
  image_url: string | null;
  delivery_type: 'link' | 'file' | 'none' | 'members';
  /** entregue pela área de membros (forma de entrega "Área de membros") */
  members_enabled?: boolean;
  delivery_url: string | null;
  delivery_note: string | null;
  active: boolean;
  /** assinatura mensal (Pix Automático) quando oferecido como order bump */
  recurring?: boolean;
  recurring_price_cents?: number | null;
  /** Clube: área de membros recorrente (o produto principal é a mensalidade) */
  club?: boolean;
  /** internacional: checkout no idioma do comprador e pagamento pela Stripe */
  international?: boolean;
  intl_currency?: 'auto' | 'usd' | 'eur' | 'brl';
  price_usd_cents?: number | null;
  price_eur_cents?: number | null;
  checkouts?: { id: string; slug: string; name: string; active: boolean; created_at?: string; checkout_bumps?: { sort: number; bump: { id: string; product_id: string; title: string; price_cents: number } | null }[] }[];
}

/** Produtos adicionais (order bump) oferecidos junto com este produto. */
function AdditionalProducts({ product, products, onEdit }: { product: Product; products: Product[]; onEdit: () => void }) {
  const main = [...(product.checkouts ?? [])].sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))[0];
  const bumps = [...(main?.checkout_bumps ?? [])].sort((a, b) => a.sort - b.sort).map((cb) => cb.bump).filter(Boolean) as NonNullable<NonNullable<Product['checkouts']>[number]['checkout_bumps']>[number]['bump'][];
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Produtos adicionais (order bump)</p>
        {main && <button onClick={onEdit} className="text-xs font-semibold text-blue-600 hover:underline">{bumps.length ? 'Editar' : 'Adicionar'}</button>}
      </div>
      {!main ? (
        <p className="text-xs text-zinc-400">Gere o link de checkout para oferecer adicionais.</p>
      ) : bumps.length === 0 ? (
        <button onClick={onEdit} className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-zinc-300 py-2.5 text-xs font-medium text-zinc-500 transition hover:border-blue-500 hover:text-blue-600">
          <Plus className="h-3.5 w-3.5" /> Oferecer outro produto junto
        </button>
      ) : (
        <ul className="space-y-1.5">
          {bumps.map((b) => (
            <li key={b!.id} className={cn('rounded-lg px-2.5 py-1.5 text-xs', b!.product_id === product.id ? 'bg-red-50' : 'bg-amber-50')}>
              <div className="flex items-center gap-2">
                <Zap className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span className="pv min-w-0 flex-1 truncate font-medium text-zinc-800">{products.find((p) => p.id === b!.product_id)?.name ?? b!.title}</span>
                <span className="pv shrink-0 font-semibold tabular-nums text-zinc-700">+ {brl(b!.price_cents)}</span>
              </div>
              {b!.product_id === product.id && <p className="mt-1 text-[11px] font-medium text-red-700">Este bump entrega o próprio produto. Clique em Editar e escolha outro produto.</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Link de checkout do produto, com copiar/abrir. */
function ProductLink({ product, onCreated }: { product: Product; onCreated: () => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  const create = useMutation({ mutationFn: () => adminApi.post(`/products/${product.id}/checkout`), onSuccess: onCreated });
  const links = (product.checkouts ?? []).map((c) => ({ ...c, url: checkoutUrl(c.slug) }));
  if (!links.length)
    return (
      <Button size="sm" variant="brand" className="w-full" loading={create.isPending} onClick={() => create.mutate()} style={{ ['--brand' as any]: '#059669' }}>
        <Link2 className="h-4 w-4" /> Gerar link de checkout
      </Button>
    );
  return (
    <div className="space-y-1.5">
      {links.map((l) => (
        <div key={l.id} className="flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50/60 py-1 pl-3 pr-1">
          <Link2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-emerald-900" title={l.url}>?produto_id={l.slug}</span>
          {!l.active && <span className="shrink-0 rounded bg-zinc-200 px-1.5 text-[10px] font-semibold text-zinc-600">inativo</span>}
          <button
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-semibold text-emerald-700 hover:bg-white"
            onClick={() => navigator.clipboard.writeText(l.url).then(() => (setCopied(l.id), setTimeout(() => setCopied(null), 1500)))}
          >
            {copied === l.id ? <><Check className="h-3.5 w-3.5" /> Copiado</> : <><Copy className="h-3.5 w-3.5" /> Copiar</>}
          </button>
          <a href={l.url} target="_blank" rel="noreferrer" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-emerald-700 hover:bg-white" aria-label="Abrir checkout"><ExternalLink className="h-3.5 w-3.5" /></a>
        </div>
      ))}
    </div>
  );
}

const schema = z.object({
  name: z.string().trim().min(2, 'Obrigatório'),
  description: z.string().optional(),
  price: z.string().refine((v) => parseMoney(v) >= 1, 'Informe o preço'),
  image_url: z.string().optional(),
  delivery_type: z.enum(['link', 'file', 'none', 'members']),
  delivery_url: z.string().optional(),
  delivery_note: z.string().optional(),
  active: z.boolean(),
  recurring: z.boolean(),
  monthly: z.string().optional(),
  club: z.boolean(),
  international: z.boolean(),
  intl_currency: z.enum(['auto', 'usd', 'eur', 'brl']),
  // preços fixos opcionais para estrangeiros (vazio = converte pela cotação)
  price_usd: z.string().optional().refine((v) => !v || parseMoney(v) >= 50, 'Mínimo US$ 0,50'),
  price_eur: z.string().optional().refine((v) => !v || parseMoney(v) >= 50, 'Mínimo € 0,50'),
});
type Form = z.infer<typeof schema>;

export default function ProductsPage() {
  const { list, save, remove } = useCrud<Product>('products');
  const [editing, setEditing] = useState<Product | 'new' | null>(null);
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [bumpsFor, setBumpsFor] = useState<Product | null>(null);
  const [upsellFor, setUpsellFor] = useState<Product | null>(null);
  const upsells = useQuery({ queryKey: ['upsells'], queryFn: () => adminApi.get<Upsell[]>('/upsells'), retry: false });
  const upsellOf = (id: string) => upsells.data?.find((u) => u.product_id === id);
  // Upsell 2 e 3 de cada produto (sequência depois do Upsell 1)
  const seqs = useQuery({ queryKey: ['upsells-seq'], queryFn: () => adminApi.get<{ product_id: string; seq: (SeqOffer | null)[] }[]>('/upsells/seq'), retry: false });
  const seqOf = (id: string) => seqs.data?.find((x) => x.product_id === id)?.seq;
  const [seqFor, setSeqFor] = useState<{ product: Product; n: 2 | 3 } | null>(null);
  const [search, setSearch] = useState('');
  const duplicate = useMutation({
    mutationFn: (id: string) => adminApi.post<any>(`/products/${id}/duplicate`),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ['products'] });
      qc.invalidateQueries({ queryKey: ['checkouts'] });
      toast.ok(`Duplicado${r?.number ? ` · ID: ${productCode(r.number)}` : ''} · produto_id=${r?.checkout?.slug ?? ''}`);
    },
    onError: (e) => toast.err(e.message),
  });

  return (
    <>
      <PageHeader title="Produtos" subtitle="Cada produto tem seu próprio link de checkout, criado automaticamente" action={<Button onClick={() => setEditing('new')}><Plus className="h-4 w-4" /> Novo produto</Button>} />
      {list.isLoading ? (
        <PageLoader />
      ) : !list.data?.length ? (
        <Card>
          <EmptyState icon={<Boxes className="h-6 w-6" />} title="Nenhum produto ainda" text="Cadastre seu primeiro produto digital para criar um checkout." action={<Button onClick={() => setEditing('new')}>Cadastrar produto</Button>} />
        </Card>
      ) : (
        <>
        <div className="mb-4 max-w-md">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar por nome ou ID (ex.: 9452335)" icon={<Search className="h-4 w-4" />} />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {list.data.filter((p) => { const q = search.trim().toLowerCase(); return !q || p.name.toLowerCase().includes(q) || productCode(p.number).includes(q.replace(/\D/g, '') || '§'); }).map((p) => (
            <div key={p.id} className="flex min-w-0 flex-col gap-4 rounded-2xl border border-zinc-200/70 bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,.04),0_8px_24px_-12px_rgba(16,24,40,.08)]">
              <div className="flex gap-4">
                {p.image_url ? <img src={p.image_url} alt="" className="h-20 w-20 shrink-0 rounded-xl object-cover" /> : <div className="flex h-20 w-20 shrink-0 items-center justify-center rounded-xl bg-zinc-100 text-zinc-400"><Boxes className="h-6 w-6" /></div>}
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      {p.number && <button type="button" title="Copiar ID" onClick={() => navigator.clipboard.writeText(productCode(p.number)).then(() => toast.ok(`ID ${productCode(p.number)} copiado`))} className="mb-1 inline-block rounded-md bg-zinc-100 px-2 py-0.5 text-[13px] font-medium text-zinc-500 transition hover:text-zinc-800">ID: {productCode(p.number)}</button>}
                      <p className="pv font-semibold leading-snug">{p.name}</p>
                    </div>
                    {p.international && <Badge tone="info">🌎 Internacional</Badge>}
                    {p.club && <Badge tone="on">Clube · mensal</Badge>}
                    {p.recurring && <Badge tone="info">Assinatura{p.recurring_price_cents ? ` ${brl(p.recurring_price_cents)}/mês` : ''}</Badge>}
                    <Badge tone={p.active ? 'on' : 'off'}>{p.active ? 'Ativo' : 'Inativo'}</Badge>
                  </div>
                  <p className="pv mt-1 text-lg font-bold tabular-nums">{brl(p.price_cents)}</p>
                  <p className="text-xs text-zinc-500">Entrega: {p.members_enabled ? 'área de membros' : { link: 'link de acesso', file: 'arquivo', none: 'manual', members: 'área de membros' }[p.delivery_type]}</p>
                </div>
              </div>
              <div>
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Link de checkout</p>
                <ProductLink product={p} onCreated={() => (qc.invalidateQueries({ queryKey: ['products'] }), qc.invalidateQueries({ queryKey: ['checkouts'] }), toast.ok('Link criado'))} />
              </div>
              <AdditionalProducts product={p} products={list.data ?? []} onEdit={() => setBumpsFor(p)} />
              <UpsellSection product={p} products={list.data ?? []} upsell={upsellOf(p.id)} seq={seqOf(p.id)} onEdit={() => (upsells.isError ? toast.err((upsells.error as Error).message) : setUpsellFor(p))} onEditSeq={(n) => setSeqFor({ product: p, n })} />
              <div className="mt-auto flex flex-wrap items-center gap-1 border-t border-zinc-100 pt-3 [&>button]:whitespace-nowrap">
                <Button size="sm" variant="secondary" onClick={() => setEditing(p)}><Pencil className="h-3.5 w-3.5" /> Editar</Button>
                <Button size="sm" variant="ghost" onClick={() => navigate('/admin/checkouts')}><Palette className="h-3.5 w-3.5" /> Personalizar</Button>
                <Button size="sm" variant="ghost" loading={duplicate.isPending && duplicate.variables === p.id} onClick={() => duplicate.mutate(p.id)} title="Duplicar produto e checkout"><CopyPlus className="h-3.5 w-3.5" /> Duplicar</Button>
                <span className="flex-1" />
                <Button size="sm" variant="ghost" aria-label="Excluir" onClick={() => confirm(`Excluir "${p.name}"?\n\nO link do checkout deste produto para de funcionar. Os pedidos antigos continuam no painel.`) && remove.mutate(p.id, { onError: (e) => toast.err(e.message) })}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            </div>
          ))}
        </div>
        </>
      )}
      {seqFor && <SeqUpsellModal product={seqFor.product} products={list.data ?? []} n={seqFor.n} initial={seqOf(seqFor.product.id)?.[seqFor.n - 2] ?? null} onClose={() => setSeqFor(null)} toast={toast} />}
      {upsellFor && <UpsellModal product={upsellFor} products={list.data ?? []} upsell={upsellOf(upsellFor.id)} onClose={() => setUpsellFor(null)} toast={toast} />}
      {bumpsFor && (
        <ProductBumpsModal
          product={bumpsFor}
          products={list.data ?? []}
          onClose={() => setBumpsFor(null)}
          onSaved={() => {
            setBumpsFor(null);
            qc.invalidateQueries({ queryKey: ['products'] });
            qc.invalidateQueries({ queryKey: ['checkouts'] });
            qc.invalidateQueries({ queryKey: ['product-bumps'] });
            toast.ok('Produtos adicionais salvos');
          }}
        />
      )}
      {editing && (
        <ProductForm
          product={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSave={async (body) => {
            const saved: any = await save.mutateAsync(body);
            qc.invalidateQueries({ queryKey: ['checkouts'] });
            toast.ok(saved?.checkout ? `Produto${saved.number ? ` ID: ${productCode(saved.number)}` : ''} criado · produto_id=${saved.checkout.slug}` : 'Produto salvo');
            setEditing(null);
          }}
        />
      )}
      {toast.node}
    </>
  );
}

function ProductForm({ product, onClose, onSave }: { product: Product | null; onClose: () => void; onSave: (b: any) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const { register, handleSubmit, control, watch, formState } = useForm<Form>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: product?.name ?? '',
      description: product?.description ?? '',
      price: centsToInput(product?.price_cents),
      image_url: product?.image_url ?? '',
      delivery_type: product?.members_enabled ? 'members' : (product?.delivery_type ?? 'link'), // padrão: link (Drive)
      delivery_url: product?.delivery_url ?? '',
      delivery_note: product?.delivery_note ?? '',
      active: product?.active ?? true,
      recurring: product?.recurring ?? false,
      monthly: centsToInput(product?.recurring_price_cents),
      club: product?.club ?? false,
      international: product?.international ?? false,
      intl_currency: product?.intl_currency ?? 'auto',
      price_usd: centsToInput(product?.price_usd_cents),
      price_eur: centsToInput(product?.price_eur_cents),
    },
  });
  const type = watch('delivery_type');
  const recurring = watch('recurring');
  const club = watch('club');
  const international = watch('international');
  const superAdmin = Boolean(useMe().data?.superAdmin);
  const e = formState.errors;

  return (
    <Modal open onClose={onClose} title={product ? `Editar produto${product.number ? ` · ID: ${productCode(product.number)}` : ''}` : 'Novo produto'}>
      <form
        className="space-y-4"
        onSubmit={handleSubmit(async ({ price, recurring, monthly, club, international, intl_currency, price_usd, price_eur, ...v }) => {
          setError(null);
          if (recurring && monthly && parseMoney(monthly) < 100) return setError('Mensalidade mínima de R$ 1,00');
          try {
            await onSave({
              ...v,
              id: product?.id,
              price_cents: parseMoney(price),
              description: v.description || null,
              delivery_url: v.delivery_url || null,
              delivery_note: v.delivery_note || null,
              // só o Super Admin vê a opção (assinatura vale nas vendas da Prime)
              ...(superAdmin ? { recurring: club ? false : recurring, recurring_price_cents: !club && recurring && monthly ? parseMoney(monthly) : null } : {}),
              ...(superAdmin && (club || product?.club) ? { club } : {}),
              // só manda o campo quando mudou ou está ligado (banco sem a coluna não quebra o salvar)
              ...(superAdmin && (international || product?.international) ? { international } : {}),
              // moeda e preços para estrangeiros: só com o produto internacional
              ...(superAdmin && international ? { intl_currency, price_usd_cents: price_usd ? parseMoney(price_usd) : null, price_eur_cents: price_eur ? parseMoney(price_eur) : null } : {}),
            });
          } catch (err) {
            setError(err instanceof ApiError ? err.message : 'Erro ao salvar');
          }
        })}
      >
        <Field label="Nome" error={e.name?.message}><Input {...register('name')} /></Field>
        <Field label="Descrição curta"><Textarea {...register('description')} rows={3} /></Field>
        <Field label="Preço (R$)" error={e.price?.message} hint={product ? 'Ao mudar o preço, o checkout deste produto passa a cobrar o novo valor na hora.' : undefined}><Input {...register('price')} inputMode="decimal" placeholder="97,00" /></Field>
        <Controller control={control} name="image_url" render={({ field }) => <ImageUpload kind="product" label="Imagem do produto (quadrada, mínimo 1200×1200 px)" value={field.value} onChange={field.onChange} />} />
        <Field label="Entrega">
          <Select {...register('delivery_type')}>
            <option value="link">Link de entrega (Google Drive, etc.)</option>
            <option value="members">Área de membros (cursos, módulos e aulas)</option>
            <option value="file">Arquivo (PDF, ZIP…) enviado ao Storage</option>
            <option value="none">Manual (sem link automático)</option>
          </Select>
        </Field>
        {type === 'members' && (
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3.5 text-[13px] leading-relaxed text-blue-900">
            <p className="font-semibold">A área de membros deste produto é criada automaticamente.</p>
            <p className="mt-1">Depois de salvar, monte o curso (seções, módulos e aulas) na aba <a href="/admin/area-de-membros" className="font-semibold underline">Área de membros</a>. Na compra, o cliente recebe no e-mail e no WhatsApp o login (e-mail dele) e uma senha gerada na hora.</p>
          </div>
        )}
        {type === 'link' && <Field label="Link de acesso" hint="Enviado por e-mail e mostrado após o pagamento. {pedido} no link vira o código da compra (libera o acesso no seu app)."><Input {...register('delivery_url')} type="url" placeholder="https://" /></Field>}
        {type === 'file' && (
          <Controller control={control} name="delivery_url" render={({ field }) => <ImageUpload label="Arquivo do produto (privado, link temporário de 7 dias)" bucket="deliverables" accept="*/*" value={field.value} onChange={field.onChange} />} />
        )}
        <Field label="Instruções no e-mail de entrega (opcional)"><Textarea {...register('delivery_note')} rows={2} /></Field>
        {superAdmin && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3.5">
            <Controller control={control} name="club" render={({ field }) => <Switch checked={field.value} onChange={field.onChange} label="Área de membros recorrente (Clube)" />} />
            {club ? (
              <div className="mt-2 space-y-3">
                <p className="text-xs leading-relaxed text-emerald-900/80">
                  O checkout deste produto cobra a <b>mensalidade</b> (Pix Automático: o cliente paga o 1º mês e autoriza o débito no mesmo QR Code). O acesso à área de membros vale enquanto a assinatura estiver em dia, com 3 dias de tolerância. O preço vem do <b>plano à venda</b>; quem assina fica com o preço do plano dele (ex.: fundador) enquanto pagar. Use a entrega "Área de membros".
                </p>
                {product?.id && product.club ? <ClubPlans productId={product.id} /> : <p className="text-xs font-medium text-emerald-900">Salve o produto para cadastrar os planos (ex.: Fundador R$ 9,90 e Padrão R$ 19,90).</p>}
              </div>
            ) : (
              <p className="mt-1.5 text-xs text-emerald-900/70">Desligado: o produto é vendido uma vez e o acesso é para sempre.</p>
            )}
          </div>
        )}
        {superAdmin && !club && (
          <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3.5">
            <Controller control={control} name="recurring" render={({ field }) => <Switch checked={field.value} onChange={field.onChange} label="Assinatura mensal (Pix Automático)" />} />
            {recurring ? (
              <div className="mt-3 space-y-2.5">
                <Field label="Valor de cada mês (R$)" hint="Vazio = o mesmo preço da oferta no order bump. O 1º mês é pago junto com o pedido.">
                  <Input {...register('monthly')} inputMode="decimal" placeholder="9,90" />
                </Field>
                <p className="text-xs leading-relaxed text-indigo-900/80">
                  Quando este produto for oferecido como order bump, o cliente paga o pedido e autoriza a mensalidade no app do banco com o mesmo QR Code (o checkout pede o CPF). O acesso vale 1 mês e renova sozinho a cada débito; sem pagamento, fica liberado por mais 3 dias e depois é pausado. Só no Pix. Ligue o Pix Automático em Integrações. Use a entrega por Área de membros.
                </p>
              </div>
            ) : (
              <p className="mt-1.5 text-xs text-indigo-900/70">Desligado: compra única, com acesso para sempre.</p>
            )}
          </div>
        )}
        {superAdmin && !club && (
          <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-3.5">
            <Controller control={control} name="international" render={({ field }) => <Switch checked={field.value} onChange={field.onChange} label="🌎 Produto internacional (Stripe + idioma do comprador)" />} />
            <p className="mt-1.5 text-xs leading-relaxed text-sky-900/80">
              {international
                ? 'Ligado: o checkout abre em inglês ou espanhol conforme o idioma do navegador de quem compra (português para quem é do Brasil/Portugal). Comprador de fora paga só com cartão pela Stripe, sem CPF nem telefone; brasileiro continua vendo Pix e cartão. Nome e descrição do produto aparecem como você escreveu. Ligue a Stripe em Integrações.'
                : 'Desligado: checkout em português, com Pix e cartão nacional.'}
            </p>
            {international && (
              <div className="mt-3 space-y-3 border-t border-sky-200 pt-3">
                <Field label="Moeda padrão para quem é de fora" hint="Automática: zona do euro vê €, o resto do mundo vê US$. O comprador pode trocar no topo do checkout.">
                  <Select {...register('intl_currency')}>
                    <option value="auto">Automática (pelo país do comprador)</option>
                    <option value="usd">Dólar (US$)</option>
                    <option value="eur">Euro (€)</option>
                    <option value="brl">Real (R$)</option>
                  </Select>
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Preço fixo em US$ (opcional)" error={e.price_usd?.message}><Input {...register('price_usd')} inputMode="decimal" placeholder="Automático" /></Field>
                  <Field label="Preço fixo em € (opcional)" error={e.price_eur?.message}><Input {...register('price_eur')} inputMode="decimal" placeholder="Automático" /></Field>
                </div>
                <p className="text-xs leading-relaxed text-sky-900/80">Vazio = o preço em reais é convertido pela cotação do dia (Integrações → Stripe). Preenchido (ex.: 9,90) = vale o seu valor. Os order bumps têm os mesmos campos na edição de cada bump.</p>
              </div>
            )}
          </div>
        )}
        <Controller control={control} name="active" render={({ field }) => <Switch checked={field.value} onChange={field.onChange} label="Produto ativo" />} />
        {error && <p className="text-sm font-medium text-red-600">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button type="submit" loading={formState.isSubmitting}>Salvar</Button>
        </div>
      </form>
    </Modal>
  );
}
