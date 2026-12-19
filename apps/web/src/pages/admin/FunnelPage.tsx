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
type UpsellInfo = { active: boolean; offer_product_id: string; name: string | null; price_cents: number; headline: string | null; page_id: string | null; page: { slug: string; subheadline: string | null; bullets: string[] | null; cta_text: string | null; video_url: string | null; active: boolean } | null };
type Product = { id: string; name: string; image_url: string | null; upsell: UpsellInfo | null; downsell: Downsell | null };
type EmailStep = { enabled: boolean; hours: number; subject: string; text: string; style: 'pessoal' | 'misto' | 'pincel' };
type EmailCfg = { enabled: boolean; signature: string; steps: { upsell: EmailStep; downsell: EmailStep; last: EmailStep } };
type EmailData = { config: EmailCfg; stats: Record<'upsell' | 'downsell' | 'last', { sent: number; clicked: number }> };
type ExitCfg = { enabled: boolean; percent: number; title: string; text: string; minutes: number };
type List = { ready: boolean; sql_hint: string | null; products: Product[] };
type Step = { key: string; label: string; count: number; rate?: number | null; revenue_cents?: number };
type Stats = { days: number; checkouts: { id: string; slug: string; name: string; exit_offer: boolean }[]; steps: Step[]; total_cents: number };

export default function FunnelPage() {
  const q = useQuery({ queryKey: ['funnels'], queryFn: () => adminApi.get<List>('/funnels') });
  // produto aberto fica guardado (ao voltar para a aba, abre no mesmo)
  const [pid, setPidState] = useState<string>(() => {
    try {
      return localStorage.getItem('funnel_pid') ?? '';
    } catch {
      return '';
    }
  });
  const setPid = (v: string) => {
    setPidState(v);
    try {
      localStorage.setItem('funnel_pid', v);
    } catch {
      /* ignore */
    }
  };
  const exitAll = useQuery({ queryKey: ['funnels', 'exit-offer'], queryFn: () => adminApi.get<ExitCfg>('/funnels/exit-offer') });
  useEffect(() => {
    if (q.data?.products.length && !q.data.products.some((x) => x.id === pid)) setPid(q.data.products[0].id);
  }, [q.data, pid]); // eslint-disable-line react-hooks/exhaustive-deps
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
          <SequenceCard products={products} />
          <ExitOfferAllCard />
          <FunnelEmailsCard />
          <SavedFunnels products={products} onOpen={(id) => (setPid(id), window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }))} />
          <div className="mb-5 max-w-md">
            <Field label="Produto">
              <Select value={pid} onChange={(e) => setPid(e.target.value)}>
                {products.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </Select>
            </Field>
          </div>
          {p && <Flow p={p} products={products} exitAll={Boolean(exitAll.data?.enabled)} />}
        </>
      )}
    </>
  );
}

function Flow({ p, products, exitAll }: { p: Product; products: Product[]; exitAll: boolean }) {
  const [days, setDays] = useState(30);
  const [edit, setEdit] = useState(false);
  const s = useQuery({ queryKey: ['funnels', p.id, days], queryFn: () => adminApi.get<Stats>(`/funnels/${p.id}/stats?days=${days}`) });
  const st = (k: string) => s.data?.steps.find((x) => x.key === k);
  const n = (k: string) => (st(k)?.count ?? 0).toLocaleString('pt-BR');
  const r = (k: string) => (st(k)?.rate != null ? `${st(k)!.rate!.toLocaleString('pt-BR')}%` : '—');
  const money = (k: string) => brl(st(k)?.revenue_cents ?? 0);
  const exitOn = exitAll || (s.data?.checkouts ?? []).some((c) => c.exit_offer);
  const d = p.downsell;
  const up = p.upsell?.active ? p.upsell : null;
  const [editUp, setEditUp] = useState(false);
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
              tone={up ? 'orange' : 'off'}
              icon={<Gift className="h-5 w-5" />}
              title="Upsell"
              lines={up ? [`${up.name ?? 'Oferta'} · ${brl(up.price_cents)}`, up.page?.slug ? `Página /oferta/${up.page.slug}` : 'Popup na página de obrigado', `${n('upsell')} aceitaram (${r('upsell')}) · ${n('upsell_paid')} pagaram`, money('upsell_paid')] : ['Escolha o produto oferecido depois da compra']}
              action={<button type="button" onClick={() => setEditUp(true)}>{up ? 'Editar' : 'Criar'}</button>}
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
      {editUp && <UpsellModal p={p} products={products.filter((x) => x.id !== p.id)} onClose={() => setEditUp(false)} />}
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

function DownsellModal({ title, initial, products, onClose, onSave, hint, label = 'downsell' }: { title: string; initial: Downsell | null; products: { id: string; name: string }[]; onClose: () => void; onSave: (d: Downsell | null) => Promise<unknown>; hint?: string; label?: string }) {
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
        <p className="text-sm text-zinc-500">{hint ?? 'Aparece logo depois que a pessoa clica em “Não quero” no upsell (popup na página de obrigado), com 1 clique para gerar o Pix.'}</p>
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
          {d ? <Button variant="ghost" onClick={() => save.mutate(true)} loading={save.isPending}>Remover {label}</Button> : <span />}
          <Button disabled={!ok} loading={save.isPending} onClick={() => save.mutate(false)}>Salvar {label}</Button>
        </div>
      </div>
    </Modal>
  );
}


/** Cupom de saída em TODOS os checkouts: um botão liga (ex.: 10%). Checkout com cupom próprio ligado usa o dele. */
function ExitOfferAllCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['funnels', 'exit-offer'], queryFn: () => adminApi.get<ExitCfg>('/funnels/exit-offer') });
  const [f, setF] = useState<ExitCfg | null>(null);
  useEffect(() => {
    if (q.data && !f) setF(q.data);
  }, [q.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    mutationFn: (v: ExitCfg) => adminApi.put<ExitCfg>('/funnels/exit-offer', { ...v, percent: Math.min(90, Math.max(1, Math.round(v.percent) || 10)), minutes: Math.min(1440, Math.max(1, Math.round(v.minutes) || 15)) }),
    onSuccess: (v) => (setF(v), toast.ok(v.enabled ? 'Cupom de saída ligado em todos os checkouts' : 'Cupom de saída desligado'), qc.invalidateQueries({ queryKey: ['funnels'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  if (!f) return null;
  const set = (x: Partial<ExitCfg>) => setF({ ...f, ...x });
  return (
    <Card className="mb-6">
      {toast.node}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold"><TicketPercent className="h-4 w-4 text-amber-500" /> Cupom de saída em todos os checkouts</p>
          <p className="mt-1 text-sm text-zinc-500">Quando a pessoa tenta sair do checkout (botão voltar ou mouse indo fechar a aba), aparece o popup com o desconto. 1 vez por pessoa, nunca por tempo. Fica de fora o checkout do Clube (mensalidade).</p>
        </div>
        <Switch checked={f.enabled} onChange={(v) => save.mutate({ ...f, enabled: v })} label={f.enabled ? 'Ligado' : 'Desligado'} />
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-4">
        <Field label="Desconto (%)"><Input type="number" min={1} max={90} value={f.percent} onChange={(e) => set({ percent: Number(e.target.value) })} /></Field>
        <Field label="Vale por (min)"><Input type="number" min={1} max={1440} value={f.minutes} onChange={(e) => set({ minutes: Number(e.target.value) })} /></Field>
        <Field label="Título" className="sm:col-span-2"><Input value={f.title} maxLength={80} onChange={(e) => set({ title: e.target.value })} /></Field>
      </div>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field label="Texto" className="flex-1"><Input value={f.text} maxLength={240} onChange={(e) => set({ text: e.target.value })} /></Field>
        <Button loading={save.isPending} onClick={() => save.mutate(f)}>Salvar</Button>
      </div>
    </Card>
  );
}

/** Upsell de UM produto principal: escolhe o produto oferecido e o preço; o sistema monta a página de vendas. */
function UpsellModal({ p, products, onClose }: { p: Product; products: Product[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const u = p.upsell;
  const [f, setF] = useState({
    product_id: u?.offer_product_id ?? '',
    price: centsToInput(u?.price_cents ?? 990),
    headline: u?.headline ?? 'Espera! Antes de acessar, uma oferta só para você',
    subheadline: u?.page?.subheadline ?? '',
    bullets: [...(u?.page?.bullets ?? []), '', '', ''].slice(0, 3),
    cta_text: u?.page?.cta_text ?? 'Sim, quero aproveitar',
    video_url: u?.page?.video_url ?? '',
  });
  const set = (x: Partial<typeof f>) => setF((v) => ({ ...v, ...x }));
  const done = () => (qc.invalidateQueries({ queryKey: ['funnels'] }), onClose());
  const fail = (e: unknown) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar');
  const save = useMutation({
    mutationFn: () => adminApi.put<{ slug: string }>(`/funnels/${p.id}/upsell`, { product_id: f.product_id, price_cents: parseMoney(f.price), headline: f.headline, subheadline: f.subheadline, bullets: f.bullets.map((b) => b.trim()).filter(Boolean), cta_text: f.cta_text, video_url: f.video_url.trim() || null }),
    onSuccess: done,
    onError: fail,
  });
  const remove = useMutation({ mutationFn: () => adminApi.del(`/funnels/${p.id}/upsell`), onSuccess: done, onError: fail });
  const ok = f.product_id && parseMoney(f.price) >= 100;
  return (
    <Modal open onClose={onClose} title={`Upsell · ${p.name}`}>
      {toast.node}
      <div className="space-y-3">
        <p className="text-sm text-zinc-500">Quem comprar <b>{p.name}</b>, depois do Pix pago, vai para a página de vendas desta oferta. O sistema monta a página com a foto do produto; o e-mail de acesso continua saindo na hora.</p>
        <div className="grid gap-3 sm:grid-cols-[1fr_140px]">
          <Field label="Produto oferecido">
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
          <Field label="Vídeo (opcional, https)"><Input value={f.video_url} onChange={(e) => set({ video_url: e.target.value })} placeholder="sem vídeo: foto do produto" /></Field>
        </div>
        {u?.page?.slug && <a href={`/oferta/${u.page.slug}`} target="_blank" rel="noopener noreferrer" className="inline-block text-sm font-semibold text-blue-600 hover:underline">Ver a página /oferta/{u.page.slug}</a>}
        <div className="flex flex-wrap justify-between gap-2 pt-2">
          {u ? <Button variant="ghost" loading={remove.isPending} onClick={() => confirm('Tirar o upsell deste produto?') && remove.mutate()}>Remover upsell</Button> : <span />}
          <Button disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>Salvar upsell</Button>
        </div>
        <p className="text-xs text-zinc-500">Para mudar o visual (vídeo enviado, cores, modelo Destaque), edite a página em Páginas upsell.</p>
      </div>
    </Modal>
  );
}

/** Todos os produtos com upsell/downsell salvos: cada produto principal com a oferta dele. */
function SavedFunnels({ products, onOpen }: { products: Product[]; onOpen: (id: string) => void }) {
  const rows = products.filter((p) => p.upsell?.active || p.downsell?.active);
  const nameOf = (id?: string) => products.find((x) => x.id === id)?.name ?? '—';
  return (
    <Card title={`Funis salvos (${rows.length})`} className="mb-6">
      {!rows.length ? (
        <p className="text-sm text-zinc-500">Nenhum produto com upsell ainda. Escolha um produto abaixo e clique em “Criar” no Upsell.</p>
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500">
                <th className="px-2 py-2">Produto principal</th>
                <th className="px-2 py-2">Upsell</th>
                <th className="px-2 py-2">Downsell</th>
                <th className="px-2 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className="border-b border-zinc-100">
                  <td className="px-2 py-2 font-medium text-zinc-900">{p.name}</td>
                  <td className="px-2 py-2">
                    {p.upsell?.active ? (
                      <>
                        {p.upsell.name ?? nameOf(p.upsell.offer_product_id)} · <b>{brl(p.upsell.price_cents)}</b>
                        <span className="block text-xs text-zinc-500">{p.upsell.page?.slug ? `página /oferta/${p.upsell.page.slug}` : 'popup na página de obrigado'}</span>
                      </>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2">{p.downsell?.active ? <>{p.downsell.title || nameOf(p.downsell.offer_product_id)} · <b>{brl(p.downsell.price_cents)}</b></> : <span className="text-zinc-400">—</span>}</td>
                  <td className="px-2 py-2 text-right"><button type="button" className="text-xs font-semibold text-blue-600 hover:underline" onClick={() => onOpen(p.id)}>Abrir</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const STEP_INFO: Record<'upsell' | 'downsell' | 'last', { title: string; hint: string }> = {
  upsell: { title: '1º e-mail: upsell', hint: 'A oferta do upsell do produto (página de vendas ou popup).' },
  downsell: { title: '2º e-mail: downsell', hint: 'A oferta menor do downsell do produto.' },
  last: { title: '3º e-mail: última chance', hint: 'O downsell de novo, avisando que termina hoje.' },
};
/** Funil por e-mail: depois da compra, quem não levou o upsell recebe upsell → downsell → última chance. */
function FunnelEmailsCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['funnels', 'emails'], queryFn: () => adminApi.get<EmailData>('/funnels/emails') });
  const [f, setF] = useState<EmailCfg | null>(null);
  const [to, setTo] = useState('');
  const [testStep, setTestStep] = useState<'upsell' | 'downsell' | 'last'>('upsell');
  useEffect(() => {
    if (q.data && !f) setF(q.data.config);
  }, [q.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const fail = (e: unknown) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar');
  const save = useMutation({
    mutationFn: (v: EmailCfg) => adminApi.put<EmailCfg>('/funnels/emails', v),
    onSuccess: (v) => (setF(v), toast.ok(v.enabled ? 'Funil por e-mail salvo e ligado' : 'Funil por e-mail salvo'), qc.invalidateQueries({ queryKey: ['funnels', 'emails'] })),
    onError: fail,
  });
  const test = useMutation({
    mutationFn: () => adminApi.post<{ ok: boolean; message: string }>('/funnels/emails/test', { to: to.trim(), step: testStep }),
    onSuccess: (r) => (r.ok ? toast.ok(r.message) : toast.err(r.message)),
    onError: fail,
  });
  if (!f) return null;
  const setStep = (k: keyof EmailCfg['steps'], x: Partial<EmailStep>) => setF({ ...f, steps: { ...f.steps, [k]: { ...f.steps[k], ...x } } });
  const st = q.data?.stats;
  return (
    <Card className="mb-6">
      {toast.node}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold">Funil por e-mail (depois da compra)</p>
          <p className="mt-1 text-sm text-zinc-500">Quem comprou o produto principal e não levou o upsell recebe os e-mails abaixo, com a oferta configurada no funil de cada produto. Para sozinho quando a pessoa compra ou se descadastra. Envio das 7h às 23h. Use {'{nome}'}, {'{produto}'} (o que comprou) e {'{oferta}'} no texto.</p>
        </div>
        <Switch checked={f.enabled} onChange={(v) => save.mutate({ ...f, enabled: v })} label={f.enabled ? 'Ligado' : 'Desligado'} />
      </div>
      <Field label="Quem assina (vazio = o da Lista de e-mail)" className="mt-4 max-w-sm"><Input value={f.signature} maxLength={60} onChange={(e) => setF({ ...f, signature: e.target.value })} placeholder="Rhyan, da Prime Pay" /></Field>
      <div className="mt-4 grid gap-3 lg:grid-cols-3">
        {(['upsell', 'downsell', 'last'] as const).map((k) => (
          <div key={k} className={cn('rounded-xl border p-3', f.steps[k].enabled ? 'border-zinc-200' : 'border-dashed border-zinc-200 opacity-70')}>
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold">{STEP_INFO[k].title}</p>
              <Switch checked={f.steps[k].enabled} onChange={(v) => setStep(k, { enabled: v })} />
            </div>
            <p className="mt-0.5 text-xs text-zinc-500">{STEP_INFO[k].hint}</p>
            {st && <p className="mt-1 text-xs font-medium text-zinc-700">{st[k].sent} enviados · {st[k].clicked} clicaram (30 dias)</p>}
            <Field
              label="Estilo"
              className="mt-2"
              hint={
                f.steps[k].style === 'pessoal'
                  ? 'Só texto, como e-mail de pessoa: o que mais cai na caixa principal'
                  : f.steps[k].style === 'misto'
                    ? 'Conversa + 1 foto do produto + botão discreto: gancho visual sem cara de propaganda'
                    : 'Pincel completo: foto, preço grande e botão laranja (costuma ir para Promoções)'
              }
            >
              <Select value={f.steps[k].style} onChange={(e) => setStep(k, { style: e.target.value as 'pessoal' | 'misto' | 'pincel' })}>
                <option value="misto">Pessoal com foto (recomendado)</option>
                <option value="pessoal">Pessoal (só texto)</option>
                <option value="pincel">Pincel (foto, preço e botão)</option>
              </Select>
            </Field>
            <Field label="Enviar depois da compra (horas)" className="mt-2"><Input type="number" min={1} max={720} value={f.steps[k].hours} onChange={(e) => setStep(k, { hours: Math.max(1, Number(e.target.value) || 1) })} /></Field>
            <Field label="Assunto" className="mt-2"><Input value={f.steps[k].subject} maxLength={140} onChange={(e) => setStep(k, { subject: e.target.value })} /></Field>
            <Field label="Texto" className="mt-2"><Textarea rows={6} value={f.steps[k].text} maxLength={2000} onChange={(e) => setStep(k, { text: e.target.value })} /></Field>
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-1 flex-col gap-2 sm:flex-row sm:items-end">
          <Field label="Testar no seu e-mail" className="flex-1"><Input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="seu@email.com" /></Field>
          <Select value={testStep} onChange={(e) => setTestStep(e.target.value as 'upsell' | 'downsell' | 'last')} className="sm:w-44">
            <option value="upsell">1º: upsell</option>
            <option value="downsell">2º: downsell</option>
            <option value="last">3º: última chance</option>
          </Select>
          <Button variant="secondary" loading={test.isPending} disabled={!/@/.test(to)} onClick={() => test.mutate()}>Enviar teste</Button>
        </div>
        <Button loading={save.isPending} onClick={() => save.mutate(f)}>Salvar funil por e-mail</Button>
      </div>
    </Card>
  );
}

type SeqStat = { step: number; accepted: number; paid: number; declined: number; revenue_cents: number };
type SeqData = { config: { enabled: boolean; offers: Downsell[] }; stats: SeqStat[] };

/**
 * Sequência de upsells para TODOS os produtos: depois da compra, oferta 1 → (comprou ou recusou) → oferta 2 → oferta 3.
 * Ligada, substitui o upsell/downsell de cada produto. Oferta de produto que a pessoa já tem é pulada.
 */
function SequenceCard({ products }: { products: Product[] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [days, setDays] = useState(30);
  const q = useQuery({ queryKey: ['funnels', 'sequence', days], queryFn: () => adminApi.get<SeqData>(`/funnels/sequence?days=${days}`) });
  const [editing, setEditing] = useState<number | null>(null);
  const cfg = q.data?.config ?? { enabled: false, offers: [] };
  const put = (c: SeqData['config']) => adminApi.put('/funnels/sequence', c);
  const toggle = useMutation({
    mutationFn: (on: boolean) => put({ ...cfg, enabled: on }),
    onSuccess: (_r, on) => (toast.ok(on ? 'Sequência de upsells ligada em todos os produtos' : 'Sequência desligada: volta o upsell de cada produto'), qc.invalidateQueries({ queryKey: ['funnels', 'sequence'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  // salvar/remover uma oferta: as outras continuam na mesma ordem (removida no fim = lista menor)
  const saveOffer = async (i: number, d: Downsell | null) => {
    const offers = [...cfg.offers];
    if (d) offers[i] = d;
    else offers.splice(i, 1);
    const enabled = cfg.enabled && offers.some((o) => o.active);
    await put({ enabled, offers });
    await qc.invalidateQueries({ queryKey: ['funnels', 'sequence'] });
  };
  const name = (id: string) => products.find((x) => x.id === id)?.name ?? 'Produto';
  const slots = Math.min(3, cfg.offers.length + 1);
  return (
    <Card className="mb-6">
      {toast.node}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold"><Gift className="h-4 w-4 text-orange-500" /> Sequência de upsells (todos os produtos)</p>
          <p className="mt-1 text-sm text-zinc-500">Depois da compra aprovada aparece a oferta 1. Comprando ou recusando, aparece a oferta 2, e depois a 3. Ligada, vale para todos os produtos no lugar do upsell/downsell antigo. Produto com Upsell 2 ou 3 próprio (no card do produto, em Produtos) usa os dele. Quem já tem o produto da oferta pula para a próxima. Só vendas com Pix.</p>
        </div>
        <Switch checked={cfg.enabled} onChange={(v) => toggle.mutate(v)} label={cfg.enabled ? 'Ligada' : 'Desligada'} />
      </div>
      <div className="mt-3 flex justify-end">
        <Select value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-36" aria-label="Período">
          <option value={7}>7 dias</option>
          <option value={30}>30 dias</option>
          <option value={90}>90 dias</option>
        </Select>
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        {Array.from({ length: slots }, (_, i) => {
          const o = cfg.offers[i];
          const st = q.data?.stats.find((x) => x.step === i);
          return (
            <div key={i} className={cn('rounded-xl border p-4 text-sm', o?.active ? 'border-orange-200 bg-orange-50/50' : 'border-dashed border-zinc-300')}>
              <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Oferta {i + 1}</p>
              {o ? (
                <>
                  <p className="mt-1 font-semibold text-zinc-900">{o.title || name(o.offer_product_id)}</p>
                  <p className="text-zinc-600">{brl(o.price_cents)}{!o.active && ' · desligada'}</p>
                  <p className="mt-2 text-xs text-zinc-500">{st?.accepted ?? 0} aceitaram · {st?.paid ?? 0} pagaram · {st?.declined ?? 0} recusaram</p>
                  <p className="text-xs font-medium text-emerald-700">{brl(st?.revenue_cents ?? 0)}</p>
                  <Button variant="ghost" className="mt-2" onClick={() => setEditing(i)}><Pencil className="mr-1 h-3.5 w-3.5" /> Editar</Button>
                </>
              ) : (
                <Button variant="ghost" className="mt-2" onClick={() => setEditing(i)}>+ Adicionar oferta</Button>
              )}
            </div>
          );
        })}
      </div>
      {editing !== null && (
        <DownsellModal
          title={`Sequência · Oferta ${editing + 1}`}
          label="oferta"
          hint={editing === 0 ? 'Aparece logo depois do pagamento aprovado (popup na página de obrigado), com 1 clique para gerar o Pix.' : `Aparece depois que a pessoa compra ou recusa a oferta ${editing}.`}
          initial={cfg.offers[editing] ?? null}
          products={products}
          onClose={() => setEditing(null)}
          onSave={(d) => saveOffer(editing, d)}
        />
      )}
    </Card>
  );
}
