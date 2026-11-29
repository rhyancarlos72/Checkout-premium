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
type Stats = { days: number; checkouts: { id: string; slug: string; name: string; exit_offer: boolean }[]; steps: Step[]; total_cents: number };

export default function FunnelPage() {
  const q = useQuery({ queryKey: ['funnels'], queryFn: () => adminApi.get<List>('/funnels') });
  const [pid, setPid] = useState<string>('');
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
          <div className="mb-5 max-w-md">
            <Field label="Produto">
              <Select value={pid} onChange={(e) => setPid(e.target.value)}>
                {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </Select>
            </Field>
          </div>
          {p && <Flow p={p} products={products} />}
        </>
      )}
    </>
  );
}

function Flow({ p, products }: { p: Product; products: Product[] }) {
  const [days, setDays] = useState(30);
  const [edit, setEdit] = useState(false);
  const s = useQuery({ queryKey: ['funnels', p.id, days], queryFn: () => adminApi.get<Stats>(`/funnels/${p.id}/stats?days=${days}`) });
  const st = (k: string) => s.data?.steps.find((x) => x.key === k);
  const n = (k: string) => (st(k)?.count ?? 0).toLocaleString('pt-BR');
  const r = (k: string) => (st(k)?.rate != null ? `${st(k)!.rate!.toLocaleString('pt-BR')}%` : '—');
  const money = (k: string) => brl(st(k)?.revenue_cents ?? 0);
  const exitOn = (s.data?.checkouts ?? []).some((c) => c.exit_offer);
  const d = p.downsell;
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
              tone={p.upsell?.active ? 'orange' : 'off'}
              icon={<Gift className="h-5 w-5" />}
              title="Upsell"
              lines={p.upsell?.active ? [`${p.upsell.name ?? 'Oferta'} · ${brl(p.upsell.price_cents)}`, `${n('upsell')} aceitaram (${r('upsell')})`, `${n('upsell_paid')} pagaram · ${money('upsell_paid')}`] : ['Sem upsell próprio (pode cair na oferta do Clube)']}
              action={<Link to="/admin/produtos">Editar</Link>}
            />
            <Down label="não quero" />
            <Node
              tone={d?.active ? 'rose' : 'off'}
              icon={<TrendingDown className="h-5 w-5" />}
              title="Downsell"
              lines={d?.active ? [`${d.title || products.find((x) => x.id === d.offer_product_id)?.name || 'Oferta'} · ${brl(d.price_cents)}`, `${n('downsell')} aceitaram`, `${n('downsell_paid')} pagaram · ${money('downsell_paid')}`] : ['Oferta menor para quem recusou o upsell']}
              action={<button type="button" onClick={() => setEdit(true)}>{d ? 'Editar' : 'Criar'}</button>}
            />
          </div>
          <Arrow />
          <div className="flex w-48 flex-col items-center gap-2 pt-10">
            <Node tone="green" icon={<BadgeCheck className="h-5 w-5" />} title="Obrigado" lines={['Acesso por e-mail', 'e WhatsApp']} />
          </div>
        </div>
      </div>
      <p className="mt-3 flex items-center gap-1.5 text-xs text-zinc-500"><MousePointerClick className="h-3.5 w-3.5" /> Clique em “Editar” em cada bloco para mudar a configuração. Os números são dos últimos {days} dias.</p>
      {edit && <DownsellModal p={p} products={products} onClose={() => setEdit(false)} />}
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

function DownsellModal({ p, products, onClose }: { p: Product; products: Product[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const d = p.downsell;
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
      adminApi.put(`/funnels/${p.id}`, {
        downsell: off
          ? null
          : { active: f.active, offer_product_id: f.offer_product_id, price_cents: parseMoney(f.price), compare_at_cents: f.compare ? parseMoney(f.compare) : null, headline: f.headline, title: f.title, description: f.description, image_url: f.image_url || null, cta_text: f.cta_text },
      }),
    onSuccess: () => (qc.invalidateQueries({ queryKey: ['funnels'] }), onClose()),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  const ok = f.offer_product_id && parseMoney(f.price) > 0;
  return (
    <Modal open onClose={onClose} title={`Downsell · ${p.name}`}>
      {toast.node}
      <div className="space-y-3">
        <p className="text-sm text-zinc-500">Aparece logo depois que a pessoa clica em “Não quero” no upsell (popup na página de obrigado), com 1 clique para gerar o Pix.</p>
        <Switch checked={f.active} onChange={(v) => set({ active: v })} label={f.active ? 'Ligado' : 'Desligado'} />
        <Field label="Produto oferecido">
          <Select value={f.offer_product_id} onChange={(e) => set({ offer_product_id: e.target.value })}>
            <option value="">Escolha o produto</option>
            {products.filter((x) => x.id !== p.id).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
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
