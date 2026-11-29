import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Card, cn, Field, Input, Select, Switch, Textarea, useToast } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { brl } from '@/lib/format';

/** Oferta do Clube nos 4 canais (order bump, página de obrigado, área de membros e e-mail), com desconto no 1º mês. */
type Channel = 'bump' | 'thanks' | 'members' | 'email';
type Cfg = {
  enabled: boolean;
  product_id: string | null;
  page_slug: string;
  channels: Record<Channel, boolean>;
  discounts: Record<Channel, number>;
  emailDelayHours: number;
  badge: string;
  imported: { enabled: boolean; startPerDay: number; rampPerDay: number; maxPerDay: number; productLabel: string; style: 'pincel' | 'pessoal' | 'visual'; recommend: boolean; signature: string; clubItems: string[]; startedAt: string | null; paused_reason: string | null };
};
type Data = {
  config: Cfg;
  product: { id: string; name: string; monthly_cents: number } | null;
  prices: Record<Channel, number> | null;
  pages: { slug: string; title: string; active: boolean }[];
  clubs: { id: string; name: string }[];
  pix_auto: boolean;
  emails_30d: number;
  imported: { sent: number; today: number; quota: number; contacts: number; remaining: number; enabled: boolean; paused_reason: string | null; funnel?: { opened: number; clicked: number; orders: number; paid: number; revenue_cents: number } };
};
const LABEL: Record<Channel, { name: string; hint: string }> = {
  bump: { name: 'Order bump no checkout', hint: 'Caixinha “leve também” em todos os checkouts (menos o do Clube). Só aparece com o Pix Automático ligado.' },
  thanks: { name: 'Página de obrigado', hint: 'Depois do Pix pago, leva para a página de vendas do Clube (quando o produto não tem upsell próprio).' },
  members: { name: 'Área de membros', hint: 'Em primeiro na vitrine “Cursos adicionais”, com o selo.' },
  email: { name: 'E-mail', hint: 'Algumas horas depois da compra. 1 por cliente a cada 7 dias, com descadastro.' },
};

export function ClubOfferCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['club-offer'], queryFn: () => adminApi.get<Data>('/club-offer') });
  const [c, setC] = useState<Cfg | null>(null);
  useEffect(() => {
    if (q.data && !c) setC(q.data.config);
  }, [q.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    // linhas vazias da lista do Clube saem antes de salvar
    mutationFn: (v: Cfg) => adminApi.put('/club-offer', { ...v, imported: { ...v.imported, clubItems: v.imported.clubItems.map((t) => t.trim()).filter((t) => t.length >= 2) } }),
    onSuccess: () => (toast.ok('Oferta do Clube salva'), qc.invalidateQueries({ queryKey: ['club-offer'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  const d = q.data;
  if (!d || !c) return null;
  const monthly = d.product?.monthly_cents ?? 0;
  const price = (pct: number) => Math.max(100, Math.round((monthly * (100 - pct)) / 100));
  const dirty = JSON.stringify(c) !== JSON.stringify(d.config && { ...d.config });
  return (
    <Card className="mb-6">
      {toast.node}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-2 font-semibold"><Gift className="h-4 w-4 text-orange-500" /> Oferta do Clube nos 4 canais</p>
          <p className="mt-1 text-sm text-zinc-500">
            {d.product ? <>Oferece o <b>{d.product.name}</b> ({brl(monthly)}/mês) para quem compra outro produto. O desconto vale só no 1º mês e só pelo link do canal. Quem já tem o Clube não recebe.</> : 'Nenhum produto marcado como Clube.'}
          </p>
        </div>
        <Switch checked={c.enabled} onChange={(v) => setC({ ...c, enabled: v })} label={c.enabled ? 'Ligada' : 'Desligada'} />
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        {d.clubs.length > 1 && (
          <Field label="Produto do Clube">
            <Select value={c.product_id ?? ''} onChange={(e) => setC({ ...c, product_id: e.target.value || null })}>
              <option value="">Automático</option>
              {d.clubs.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Página de vendas do Clube" hint="Usada na página de obrigado, membros e e-mail">
          <Select value={c.page_slug} onChange={(e) => setC({ ...c, page_slug: e.target.value })}>
            {d.pages.map((p) => <option key={p.slug} value={p.slug}>/oferta/{p.slug}{p.active ? '' : ' (pausada)'}</option>)}
          </Select>
        </Field>
        <Field label="Selo">
          <Input value={c.badge} maxLength={40} onChange={(e) => setC({ ...c, badge: e.target.value })} />
        </Field>
      </div>

      <ul className="mt-4 divide-y divide-zinc-100 rounded-xl border border-zinc-200">
        {(['bump', 'thanks', 'members', 'email'] as Channel[]).map((ch) => (
          <li key={ch} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center">
            <div className="min-w-0 flex-1">
              <Switch checked={c.channels[ch]} onChange={(v) => setC({ ...c, channels: { ...c.channels, [ch]: v } })} label={LABEL[ch].name} />
              <p className="mt-1 pl-14 text-xs text-zinc-500">{LABEL[ch].hint}</p>
              {ch === 'bump' && !d.pix_auto && <p className="mt-1 pl-14 text-xs font-medium text-amber-600">Pix Automático desligado ou recusado pela Efí: o order bump do Clube fica escondido até funcionar.</p>}
              {ch === 'email' && <p className="mt-1 pl-14 text-xs text-zinc-500">{d.emails_30d} e-mail(s) enviados nos últimos 30 dias.</p>}
            </div>
            <div className="flex shrink-0 items-end gap-2">
              <Field label="Desconto (%)">
                <Input type="number" min={0} max={90} className="w-20" value={c.discounts[ch]} onChange={(e) => setC({ ...c, discounts: { ...c.discounts, [ch]: Math.min(90, Math.max(0, Number(e.target.value) || 0)) } })} />
              </Field>
              {ch === 'email' && (
                <Field label="Enviar após (h)">
                  <Input type="number" min={1} max={168} className="w-20" value={c.emailDelayHours} onChange={(e) => setC({ ...c, emailDelayHours: Math.min(168, Math.max(1, Number(e.target.value) || 1)) })} />
                </Field>
              )}
              <p className={cn('mb-2 w-28 text-right text-sm', c.discounts[ch] ? 'font-semibold text-emerald-700' : 'text-zinc-500')}>{brl(price(c.discounts[ch]))}<span className="block text-[11px] font-normal text-zinc-500">no 1º mês</span></p>
            </div>
          </li>
        ))}
      </ul>
      <ImportedBox c={c} setC={setC} stats={d.imported} />

      <div className="mt-4 flex justify-end">
        <Button loading={save.isPending} disabled={!dirty} onClick={() => save.mutate(c)}>Salvar oferta</Button>
      </div>
    </Card>
  );
}

/** E-mail para os contatos importados (checkout antigo): produto que comprou + Clube, envio gradual. */
/** Funil do e-mail: enviados → abriram → clicaram → Pix gerados → pagos (com a taxa de cada etapa). */
function Funnel({ f, sent }: { f: NonNullable<Data['imported']['funnel']>; sent: number }) {
  const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%` : '—');
  const steps: [string, number, string][] = [
    ['Enviados', sent, ''],
    ['Abriram*', f.opened, pct(f.opened, sent)],
    ['Clicaram', f.clicked, pct(f.clicked, sent)],
    ['Pix gerados', f.orders, pct(f.orders, f.clicked)],
    ['Pagos', f.paid, pct(f.paid, f.clicked)],
  ];
  return (
    <div className="mt-3">
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
        {steps.map(([label, v, rate]) => (
          <div key={label} className="rounded-lg bg-white px-2 py-2 text-center ring-1 ring-orange-200">
            <p className="text-[11px] text-zinc-500">{label}</p>
            <p className="text-base font-bold text-zinc-900">{v.toLocaleString('pt-BR')}</p>
            {rate && <p className="text-[11px] text-orange-700">{rate}</p>}
          </div>
        ))}
        <div className="rounded-lg bg-white px-2 py-2 text-center ring-1 ring-orange-200">
          <p className="text-[11px] text-zinc-500">Faturamento</p>
          <p className="text-base font-bold text-emerald-700">{brl(f.revenue_cents)}</p>
          <p className="text-[11px] text-orange-700">conv. {pct(f.paid, sent)}</p>
        </div>
      </div>
      <p className="mt-1 text-[11px] text-zinc-500">*Abertura é aproximada (iPhone e Gmail às vezes abrem sozinhos). Cliques e vendas são exatos. Pix gerados e pagos: % sobre quem clicou; conv. = pagos ÷ enviados.</p>
    </div>
  );
}

function ImportedBox({ c, setC, stats }: { c: Cfg; setC: (c: Cfg) => void; stats: Data['imported'] }) {
  const toast = useToast();
  const [to, setTo] = useState('');
  const im = c.imported;
  const set = (p: Partial<Cfg['imported']>) => setC({ ...c, imported: { ...im, ...p } });
  const test = useMutation({
    mutationFn: () => adminApi.post<{ ok: boolean; message: string }>('/club-offer/imported/test', { to: to.trim() }),
    onSuccess: (r) => (r.ok ? toast.ok(r.message) : toast.err(r.message)),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro'),
  });
  const pct = stats.contacts ? Math.min(100, Math.round((stats.sent / stats.contacts) * 100)) : 0;
  return (
    <div className="mt-5 rounded-xl border border-orange-200 bg-orange-50/50 p-4">
      {toast.node}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold">E-mail para os contatos importados (checkout antigo)</p>
          <p className="mt-1 text-xs text-zinc-600">Mostra o produto que a pessoa comprou (na página da loja) e o Clube com o desconto do e-mail ({c.discounts.email}%). Envio gradual para não cair no spam: das 8h às 20h, mais recentes primeiro, 1 vez por contato. Pausa sozinho se muitos e-mails falharem.</p>
        </div>
        <Switch checked={im.enabled} onChange={(v) => set({ enabled: v })} label={im.enabled ? 'Enviando' : 'Desligado'} />
      </div>
      {stats.paused_reason && <p className="mt-2 rounded-lg bg-amber-100 px-3 py-2 text-xs font-medium text-amber-800">{stats.paused_reason}</p>}
      <div className="mt-3">
        <div className="flex justify-between text-xs text-zinc-600"><span>{stats.sent.toLocaleString('pt-BR')} de {stats.contacts.toLocaleString('pt-BR')} enviados</span><span>hoje: {stats.today} de {stats.quota}</span></div>
        <div className="mt-1 h-2 overflow-hidden rounded-full bg-white ring-1 ring-orange-200"><div className="h-full rounded-full bg-orange-500" style={{ width: `${pct}%` }} /></div>
      </div>
      {stats.funnel && <Funnel f={stats.funnel} sent={stats.sent} />}
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Field label="1º dia"><Input type="number" min={10} value={im.startPerDay} onChange={(e) => set({ startPerDay: Math.max(10, Number(e.target.value) || 10) })} /></Field>
        <Field label="Sobe por dia"><Input type="number" min={0} value={im.rampPerDay} onChange={(e) => set({ rampPerDay: Math.max(0, Number(e.target.value) || 0) })} /></Field>
        <Field label="Máximo por dia"><Input type="number" min={10} value={im.maxPerDay} onChange={(e) => set({ maxPerDay: Math.max(10, Number(e.target.value) || 10) })} /></Field>
        <Field label="Selo do produto"><Input value={im.productLabel} maxLength={40} onChange={(e) => set({ productLabel: e.target.value })} /></Field>
      </div>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field
          label="Estilo do e-mail"
          hint={
            im.style === 'pincel'
              ? 'Conversa com títulos em pincelada, foto menor e poucos botões: visual bonito sem cara de propaganda'
              : im.style === 'pessoal'
                ? 'Texto simples, como um e-mail de pessoa: o que mais cai na caixa principal'
                : 'Cards grandes com imagens e botões: costuma ir para Promoções'
          }
        >
          <Select value={im.style} onChange={(e) => set({ style: e.target.value as 'pincel' | 'pessoal' | 'visual' })}>
            <option value="pincel">Pincel (recomendado)</option>
            <option value="pessoal">Pessoal (só texto)</option>
            <option value="visual">Visual (cards grandes)</option>
          </Select>
        </Field>
        <Field label="Quem assina" hint="Ex.: Rhyan, da Prime Pay (aparece também como remetente)">
          <Input value={im.signature} maxLength={60} onChange={(e) => set({ signature: e.target.value })} placeholder="Equipe da loja" />
        </Field>
      </div>
      {im.style === 'pincel' && (
        <div className="mt-3">
          <Switch checked={im.recommend} onChange={(v) => set({ recommend: v })} label="Mostrar “Separei esses pra você” (3 produtos da loja: mesmo nicho primeiro, depois os mais vendidos)" />
        </div>
      )}
      <Field label="O que tem dentro do Clube (uma linha por item, como exemplos, sem número exato de materiais)" className="mt-3">
        <Textarea rows={6} value={im.clubItems.join('\n')} onChange={(e) => set({ clubItems: e.target.value.split('\n').map((t) => t.trimStart()).slice(0, 8) })} />
      </Field>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Input type="email" placeholder="seu e-mail para o teste" value={to} onChange={(e) => setTo(e.target.value)} />
        <Button variant="secondary" className="shrink-0" loading={test.isPending} disabled={!/@/.test(to)} onClick={() => test.mutate()}>Enviar teste</Button>
      </div>
      <p className="mt-1 text-[11px] text-zinc-500">O teste usa o contato mais recente como exemplo e vai só para o e-mail informado. Ligar o envio exige clicar em “Salvar oferta”.</p>
    </div>
  );
}
