import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowRight, BadgeCheck, CircleDollarSign, Gift, MousePointerClick, Pencil, RefreshCw, ShoppingCart, TicketPercent, TrendingDown, Zap } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, cn, EmptyState, Field, Input, Modal, PageLoader, Select, Switch, Textarea, useToast } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { brl, centsToInput, parseMoney } from '@/lib/format';
import { PageHeader } from './AdminApp';

/**
 * Funil de vendas por produto (visual): checkout (+ order bump e cupom de saída) → compra aprovada → upsell →
 * (recusou) downsell → obrigado, e a recuperação de quem gerou o Pix e não pagou. Cada bloco mostra seus números.
 * O downsell é configurado aqui; os outros blocos levam para onde já são configurados.
 */
type Downsell = { active: boolean; offer_product_id: string; price_cents: number; compare_at_cents: number | null; headline: string; title: string; description: string; image_url: string | null; cta_text: string };
type Product = { id: string; name: string; image_url: string | null; upsell: { active: boolean; name: string | null; price_cents: number } | null; downsell: Downsell | null };
type List = { ready: boolean; sql_hint: string | null; products: Product[] };
type Step = { key: string; label: string; count: number; rate?: number | null; revenue_cents?: number };
type Template = { product_id: string; price_cents: number; headline: string; subheadline: string; bullets: string[]; cta_text: string; video_url: string | null };
type DefaultCfg = { enabled: boolean; mode: 'modelo' | 'pagina'; upsell_template: Template | null; upsell_page_slug: string | null; downsell: Downsell | null };
type DefaultData = { config: DefaultCfg; pages: { slug: string; title: string; active: boolean; product: string | null; price_cents: number | null }[] };
type Stats = { days: number; checkouts: { id: string; slug: string; name: string; exit_offer: boolean }[]; steps: Step[]; total_cents: number };

export default function FunnelPage() {
  const q = useQuery({ queryKey: ['funnels'], queryFn: () => adminApi.get<List>('/funnels') });
  const [pid, setPid] = useState<string>('');
  const def = useQuery({ queryKey: ['funnels', 'default'], queryFn: () => adminApi.get<DefaultData>('/funnels/default') });
  useEffect(() => {
    if (!pid && q.data?.products.length) setPid(q.data.products[0].id);
  }, [q.data, pid]);
  if (q.isLoading) return <PageLoader />;
  const products = q.data?.products ?? [];
  const p = products.find((x) => x.id === pid) ?? null;
  return (
    <>
      <PageHeader title="Funil de vendas" subtitle="O caminho de cada produto: checkout, order bump, cupom de saída, upsell, downsell e recuperação, com os números de cada etapa." />
      {q.data?.sql_hint && <p className="mb-4 rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800 ring-1 ring-amber-200">{q.data.sql_hint}</p>}
      {!products.length ? (
        <Card><EmptyState icon={<ShoppingCart className="h-6 w-6" />} title="Nenhum produto" text="Cadastre um produto para montar o funil." /></Card>
      ) : (
        <>
          <DefaultFunnelCard products={products} />
          <div className="mb-5 max-w-md">
            <Field label="Produto">
              <Select value={pid} onChange={(e) => setPid(e.target.value)}>
                {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </Select>
            </Field>
          </div>
          {p && <Flow p={p} products={products} def={def.data ?? null} />}
        </>
      )}
    </>
  );
}

function Flow({ p, products, def }: { p: Product; products: Product[]; def: DefaultData | null }) {
  const [days, setDays] = useState(30);
  const [edit, setEdit] = useState(false);
  const s = useQuery({ queryKey: ['funnels', p.id, days], queryFn: () => adminApi.get<Stats>(`/funnels/${p.id}/stats?days=${days}`) });
  const st = (k: string) => s.data?.steps.find((x) => x.key === k);
  const n = (k: string) => (st(k)?.count ?? 0).toLocaleString('pt-BR');
  const r = (k: string) => (st(k)?.rate != null ? `${st(k)!.rate!.toLocaleString('pt-BR')}%` : '—');
  const money = (k: string) => brl(st(k)?.revenue_cents ?? 0);
  const exitOn = (s.data?.checkouts ?? []).some((c) => c.exit_offer);
  const cfg = def?.config;
  const defOn = Boolean(cfg?.enabled);
  const defPage = defOn && cfg?.upsell_page_slug ? def!.pages.find((x) => x.slug === cfg.upsell_page_slug) : null;
  const d = p.downsell?.active ? p.downsell : defOn && cfg?.downsell?.active ? cfg.downsell : p.downsell;
  const dInherited = !p.downsell?.active && defOn && Boolean(cfg?.downsell?.active);
  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-zinc-500">Faturamento do funil: <b className="text-zinc-900">{brl(s.data?.total_cents ?? 0)}</b> {s.isFetching && <RefreshCw className="ml-1 inline h-3.5 w-3.5 animate-spin" />}</p>
        <Select value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-36" aria-label="Período">
          <option value={7}>7 dias</option>
          <option value={30}>30 dias</option>
          <option value={90}>90 dias</option>
        </Select>
      </div>
      <div className="-mx-2 overflow-x-auto px-2 pb-2">
        <div className="flex min-w-[980px] items-start gap-2">
          {/* coluna 1: checkout (+ cupom de saída e recuperação embaixo) */}
          <div className="flex w-56 flex-col items-center gap-2">
            <Node tone="blue" icon={<ShoppingCart className="h-5 w-5" />} title="Checkout" lines={[`${n('visits')} visitas`, `${n('pix')} Pix gerados (${r('pix')})`]} action={<Link to="/admin/checkouts">Editar</Link>} />
            <Down label="tentou sair" />
            <Node tone={exitOn ? 'amber' : 'off'} icon={<TicketPercent className="h-5 w-5" />} title="Cupom de saída" lines={exitOn ? [`${n('exit_shown')} viram`, `${n('exit_accepted')} aplicaram`, `${n('exit_paid')} pagaram · ${money('exit_paid')}`] : ['Desligado']} action={<Link to="/admin/checkouts">{exitOn ? 'Editar' : 'Ligar'}</Link>} />
            <Down label="Pix não pago" />
            <Node tone="slate" icon={<RefreshCw className="h-5 w-5" />} title="Recuperação" lines={[`${n('recovered')} recuperados`, 'E-mail + WhatsApp']} action={<Link to="/admin/audios#recuperacao">Editar</Link>} />
          </div>
          <Arrow />
          {/* coluna 2: order bump + compra aprovada */}
          <div className="flex w-56 flex-col items-center gap-2">
            <Node tone="violet" icon={<Zap className="h-5 w-5" />} title="Order bump" lines={[`${n('bump')} levaram`, `${r('bump')} das compras`]} action={<Link to="/admin/order-bumps">Editar</Link>} />
            <Down />
            <Node tone="green" icon={<CircleDollarSign className="h-5 w-5" />} title="Compra aprovada" lines={[`${n('paid')} compras (${r('paid')})`, money('paid')]} />
          </div>
          <Arrow />
          {/* coluna 3: upsell + downsell */}
          <div className="flex w-60 flex-col items-center gap-2">
            <Node
              tone={p.upsell?.active || defPage ? 'orange' : 'off'}
              icon={<Gift className="h-5 w-5" />}
              title={p.upsell?.active ? 'Upsell' : defPage ? 'Upsell (funil padrão)' : 'Upsell'}
              lines={
                p.upsell?.active
                  ? [`${p.upsell.name ?? 'Oferta'} · ${brl(p.upsell.price_cents)}`, `${n('upsell')} aceitaram (${r('upsell')})`, `${n('upsell_paid')} pagaram · ${money('upsell_paid')}`]
                  : defPage
                    ? [`Página /oferta/${defPage.slug}`, `${defPage.product ?? ''}${defPage.price_cents ? ` · ${brl(defPage.price_cents)}` : ''}`]
                    : ['Sem upsell próprio (pode cair na oferta do Clube)']
              }
              action={<Link to="/admin/produtos">Editar</Link>}
            />
            <Down label="não quero" />
            <Node
              tone={d?.active ? 'rose' : 'off'}
              icon={<TrendingDown className="h-5 w-5" />}
              title={dInherited ? 'Downsell (funil padrão)' : 'Downsell'}
              lines={d?.active ? [`${d.title || products.find((x) => x.id === d.offer_product_id)?.name || 'Oferta'} · ${brl(d.price_cents)}`, `${n('downsell')} aceitaram`, `${n('downsell_paid')} pagaram · ${money('downsell_paid')}`] : ['Oferta menor para quem recusou o upsell']}
              action={<button type="button" onClick={() => setEdit(true)}>{p.downsell ? 'Editar' : dInherited ? 'Próprio' : 'Criar'}</button>}
            />
          </div>
          <Arrow />
          <div className="flex w-48 flex-col items-center gap-2 pt-10">
            <Node tone="green" icon={<BadgeCheck className="h-5 w-5" />} title="Obrigado" lines={['Acesso por e-mail', 'e WhatsApp']} />
          </div>
        </div>
      </div>
      <p className="mt-3 flex items-center gap-1.5 text-xs text-zinc-500"><MousePointerClick className="h-3.5 w-3.5" /> Clique em “Editar” em cada bloco para mudar a configuração. Os números são dos últimos {days} dias.</p>
      {edit && <DownsellModal title={`Downsell · ${p.name}`} initial={p.downsell} products={products.filter((x) => x.id !== p.id)} onClose={() => setEdit(false)} onSave={(downsell) => adminApi.put(`/funnels/${p.id}`, { downsell })} />}
    </Card>
  );
}

const TONES: Record<string, string> = {
  blue: 'border-sky-300 bg-sky-50 text-sky-700',
  amber: 'border-amber-300 bg-amber-50 text-amber-700',
  slate: 'border-zinc-300 bg-zinc-50 text-zinc-700',
  violet: 'border-violet-300 bg-violet-50 text-violet-700',
  green: 'border-emerald-300 bg-emerald-50 text-emerald-700',
  orange: 'border-orange-300 bg-orange-50 text-orange-700',
  rose: 'border-rose-300 bg-rose-50 text-rose-700',
  off: 'border-dashed border-zinc-300 bg-white text-zinc-400',
};
function Node({ tone, icon, title, lines, action }: { tone: string; icon: ReactNode; title: string; lines: string[]; action?: ReactNode }) {
  return (
    <div className={cn('w-full rounded-2xl border-2 p-3 shadow-sm', TONES[tone])}>
      <div className="flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/80">{icon}</span>
        <p className="min-w-0 flex-1 truncate font-semibold text-zinc-900">{title}</p>
        {action && <span className="flex items-center gap-1 text-xs font-semibold text-blue-600 hover:underline [&>*]:flex [&>*]:items-center"><Pencil className="h-3 w-3" />{action}</span>}
      </div>
      <div className="mt-2 space-y-0.5 text-[13px] leading-snug text-zinc-700">{lines.map((l, i) => <p key={i} className={cn(i === 0 && 'font-medium')}>{l}</p>)}</div>
    </div>
  );
}
const Arrow = () => <div className="flex shrink-0 items-center self-stretch pt-12 text-zinc-300"><ArrowRight className="h-7 w-7" /></div>;
const Down = ({ label }: { label?: string }) => (
  <div className="flex flex-col items-center text-zinc-400">
    <ArrowDown className="h-5 w-5" />
    {label && <span className="text-[11px] font-medium">{label}</span>}
  </div>
);

function DownsellModal({ title, initial, products, onClose, onSave }: { title: string; initial: Downsell | null; products: { id: string; name: string }[]; onClose: () => void; onSave: (d: Downsell | null) => Promise<unknown> }) {
  const qc = useQueryClient();
  const toast = useToast();
  const d = initial;
  const [f, setF] = useState({
    active: d?.active ?? true,
    offer_product_id: d?.offer_product_id ?? '',
    price: centsToInput(d?.price_cents ?? null),
    compare: centsToInput(d?.compare_at_cents ?? null),
    headline: d?.headline ?? 'Espera! Tenho uma condição ainda melhor',
    title: d?.title ?? '',
    description: d?.description ?? '',
    image_url: d?.image_url ?? '',
    cta_text: d?.cta_text ?? 'Quero aproveitar',
  });
  const set = (x: Partial<typeof f>) => setF((c) => ({ ...c, ...x }));
  const save = useMutation({
    mutationFn: (off: boolean) =>
      onSave(
        off
          ? null
          : { active: f.active, offer_product_id: f.offer_product_id, price_cents: parseMoney(f.price), compare_at_cents: f.compare ? parseMoney(f.compare) : null, headline: f.headline, title: f.title, description: f.description, image_url: f.image_url || null, cta_text: f.cta_text },
      ),
    onSuccess: () => (qc.invalidateQueries({ queryKey: ['funnels'] }), onClose()),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  const ok = f.offer_product_id && parseMoney(f.price) > 0;
  return (
    <Modal open onClose={onClose} title={title}>
      {toast.node}
      <div className="space-y-3">
        <p className="text-sm text-zinc-500">Aparece logo depois que a pessoa clica em “Não quero” no upsell (popup na página de obrigado), com 1 clique para gerar o Pix.</p>
        <Switch checked={f.active} onChange={(v) => set({ active: v })} label={f.active ? 'Ligado' : 'Desligado'} />
        <Field label="Produto oferecido">
          <Select value={f.offer_product_id} onChange={(e) => set({ offer_product_id: e.target.value })}>
            <option value="">Escolha o produto</option>
            {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Preço (R$)"><Input inputMode="decimal" value={f.price} onChange={(e) => set({ price: e.target.value })} placeholder="9,90" /></Field>
          <Field label="Preço “de” (opcional)"><Input inputMode="decimal" value={f.compare} onChange={(e) => set({ compare: e.target.value })} placeholder="19,90" /></Field>
        </div>
        <Field label="Chamada"><Input value={f.headline} maxLength={120} onChange={(e) => set({ headline: e.target.value })} /></Field>
        <Field label="Título (vazio = nome do produto)"><Input value={f.title} maxLength={120} onChange={(e) => set({ title: e.target.value })} /></Field>
        <Field label="Descrição"><Textarea rows={3} value={f.description} maxLength={600} onChange={(e) => set({ description: e.target.value })} /></Field>
        <Field label="Imagem (endereço https, vazio = foto do produto)"><Input value={f.image_url} onChange={(e) => set({ image_url: e.target.value })} /></Field>
        <Field label="Texto do botão"><Input value={f.cta_text} maxLength={60} onChange={(e) => set({ cta_text: e.target.value })} /></Field>
        <div className="flex flex-wrap justify-between gap-2 pt-2">
          {d ? <Button variant="ghost" onClick={() => save.mutate(true)} loading={save.isPending}>Remover downsell</Button> : <span />}
          <Button disabled={!ok} loading={save.isPending} onClick={() => save.mutate(false)}>Salvar downsell</Button>
        </div>
      </div>
    </Modal>
  );
}

/** Funil padrão: vale para todos os produtos principais sem upsell/downsell próprio. */
function DefaultFunnelCard({ products }: { products: Product[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['funnels', 'default'], queryFn: () => adminApi.get<DefaultData>('/funnels/default') });
  const [edit, setEdit] = useState(false);
  const save = useMutation({
    mutationFn: (v: DefaultCfg) => adminApi.put('/funnels/default', v),
    onSuccess: () => (toast.ok('Funil padrão salvo'), qc.invalidateQueries({ queryKey: ['funnels'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  const c = q.data?.config;
  if (!c) return null;
  const set = (x: Partial<DefaultCfg>) => save.mutate({ ...c, ...x });
  const d = c.downsell;
  return (
    <Card className="mb-6">
      {toast.node}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold">Funil padrão (todos os produtos principais)</p>
          <p className="mt-1 text-sm text-zinc-500">Depois do Pix pago, a pessoa vai primeiro para a página de vendas do upsell. No “Não, obrigado”, aparece o downsell; depois, o acesso (o e-mail de acesso continua saindo na hora). Produtos com upsell ou downsell próprio usam o deles.</p>
        </div>
        <Switch checked={c.enabled} onChange={(v) => set({ enabled: v })} label={c.enabled ? 'Ligado' : 'Desligado'} />
      </div>
      <div className="mt-4 space-y-3">
        <Field label="1º: upsell (depois do Pix pago)">
          <div className="inline-flex rounded-xl border border-zinc-200 bg-white p-1">
            {([['modelo', 'Escolher o produto (modelo pronto)'], ['pagina', 'Usar uma página que já existe']] as const).map(([m, l]) => (
              <button key={m} type="button" onClick={() => set({ mode: m })} className={cn('rounded-lg px-3 py-1.5 text-sm font-medium', c.mode === m ? 'bg-blue-600 text-white shadow-sm' : 'text-zinc-600 hover:bg-zinc-100')}>{l}</button>
            ))}
          </div>
        </Field>
        {c.mode === 'modelo' ? (
          <TemplateForm c={c} products={products} onSave={(t) => save.mutateAsync({ ...c, mode: 'modelo', upsell_template: t })} saving={save.isPending} />
        ) : (
          <Field label="Página de vendas do upsell" hint="Em Páginas upsell. O preço é o do checkout da página.">
            <Select value={c.upsell_page_slug ?? ''} onChange={(e) => set({ upsell_page_slug: e.target.value || null })}>
              <option value="">Nenhuma</option>
              {(q.data?.pages ?? []).filter((p) => p.slug !== 'upsell-padrao').map((p) => (
                <option key={p.slug} value={p.slug}>/oferta/{p.slug} · {p.product ?? p.title}{p.price_cents ? ` · ${brl(p.price_cents)}` : ''}{p.active ? '' : ' (pausada)'}</option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="2º: downsell (se recusar)">
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 truncate rounded-xl border border-zinc-200 px-3 py-2.5 text-sm">{d?.active ? `${d.title || products.find((x) => x.id === d.offer_product_id)?.name || 'Oferta'} · ${brl(d.price_cents)}` : 'Nenhum'}</p>
            <Button variant="secondary" onClick={() => setEdit(true)}>{d ? 'Editar' : 'Criar'}</Button>
          </div>
        </Field>
      </div>
      {edit && <DownsellModal title="Downsell do funil padrão" initial={d} products={products} onClose={() => setEdit(false)} onSave={(downsell) => adminApi.put('/funnels/default', { ...c, downsell })} />}
    </Card>
  );
}

/** Modelo de upsell: produto + preço + textos; o sistema monta a página /oferta/upsell-padrao (com a foto do produto). */
function TemplateForm({ c, products, onSave, saving }: { c: DefaultCfg; products: Product[]; onSave: (t: Template) => Promise<unknown>; saving: boolean }) {
  const t = c.upsell_template;
  const [f, setF] = useState({
    product_id: t?.product_id ?? '',
    price: centsToInput(t?.price_cents ?? 990),
    headline: t?.headline ?? 'Espera! Antes de acessar, uma oferta só para você',
    subheadline: t?.subheadline ?? '',
    bullets: [...(t?.bullets ?? []), '', '', ''].slice(0, 3),
    cta_text: t?.cta_text ?? 'Sim, quero aproveitar',
    video_url: t?.video_url ?? '',
  });
  const set = (x: Partial<typeof f>) => setF((v) => ({ ...v, ...x }));
  const ok = f.product_id && parseMoney(f.price) >= 100;
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_140px]">
        <Field label="Produto do upsell">
          <Select value={f.product_id} onChange={(e) => set({ product_id: e.target.value })}>
            <option value="">Escolha o produto</option>
            {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
        <Field label="Preço (R$)"><Input inputMode="decimal" value={f.price} onChange={(e) => set({ price: e.target.value })} placeholder="9,90" /></Field>
      </div>
      <Field label="Título da página"><Input value={f.headline} maxLength={200} onChange={(e) => set({ headline: e.target.value })} /></Field>
      <Field label="Subtítulo (opcional)"><Input value={f.subheadline} maxLength={400} onChange={(e) => set({ subheadline: e.target.value })} /></Field>
      <Field label="Benefícios (até 3)">
        <div className="space-y-2">{f.bullets.map((b, i) => <Input key={i} value={b} maxLength={120} placeholder={['Acesso na hora', 'Material pronto para imprimir', 'Pagamento único no Pix'][i]} onChange={(e) => set({ bullets: f.bullets.map((x, j) => (j === i ? e.target.value : x)) })} />)}</div>
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Texto do botão"><Input value={f.cta_text} maxLength={60} onChange={(e) => set({ cta_text: e.target.value })} /></Field>
        <Field label="Vídeo (opcional, endereço https)"><Input value={f.video_url} onChange={(e) => set({ video_url: e.target.value })} placeholder="sem vídeo: mostra a foto do produto" /></Field>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {t ? <a href="/oferta/upsell-padrao" target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-blue-600 hover:underline">Ver a página</a> : <span />}
        <Button disabled={!ok} loading={saving} onClick={() => void onSave({ product_id: f.product_id, price_cents: parseMoney(f.price), headline: f.headline, subheadline: f.subheadline, bullets: f.bullets.map((b) => b.trim()).filter(Boolean), cta_text: f.cta_text, video_url: f.video_url.trim() || null })}>Salvar modelo</Button>
      </div>
      <p className="text-xs text-zinc-500">Para mudar o visual (vídeo, cores, modelo Destaque), edite a página “upsell-padrao” em Páginas upsell.</p>
    </div>
  );
}
