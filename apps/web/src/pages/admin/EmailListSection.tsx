import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, FileUp, ListChecks, Mail, Send, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Card, cn, EmptyState, Field, Input, Select, Switch, Textarea, useToast } from '@/components/ui';
import { adminApi, ApiError } from '@/lib/api';
import { previewEmailContacts, type EmailPreview } from '@/lib/csv';
import { brl } from '@/lib/format';

/**
 * Páginas upsell → Lista de e-mail: tudo do e-mail para a sua lista (checkout antigo, WooCommerce…) num lugar só.
 * Listas = subir o CSV (só o e-mail é obrigatório). Envio = o e-mail (estilo, ritmo, teste). Resultados = funil e UTMs do e-mail.
 */
type Followup = { enabled: boolean; days2: number; days3: number; clubPercent: number; subject2: string; text2: string; style2: 'pessoal' | 'misto' | 'pincel'; subject3: string; text3: string; style3: 'pessoal' | 'misto' | 'pincel' };
type Imported = { followup: Followup; enabled: boolean; startPerDay: number; rampPerDay: number; maxPerDay: number; productLabel: string; style: 'pincel' | 'pessoal' | 'visual'; recommend: boolean; signature: string; productMap: Rule[]; clubItems: string[]; startedAt: string | null; paused_reason: string | null };
/** produto parecido: nome comprado → produto da loja, e os recomendados do grupo */
type Rule = { from: string; to: string; recs: string[] };
type FunnelData = { opened: number; clicked: number; orders: number; paid: number; revenue_cents: number };
type Stats = { sent: number; today: number; quota: number; contacts: number; remaining: number; enabled: boolean; paused_reason: string | null; status?: string; funnel?: FunnelData };
type ClubData = { config: { discounts: { email: number }; imported: Imported }; imported: Stats; product: { monthly_cents: number } | null; followup: Record<'2' | '3', { sent: number; clicked: number }> | null };
type Lists = { ready: boolean; total: number; sent: number; lists: { name: string; total: number; sent: number }[] };
type Report = { rows: { medium: string; campaign: string; clicked: number; orders: number; paid: number; revenue_cents: number; conversion: number }[]; total: { clicked: number; orders: number; paid: number; revenue_cents: number; conversion: number } };

type Tab = 'listas' | 'envio' | 'resultados';
const TABS: { id: Tab; label: string; icon: typeof Mail }[] = [
  { id: 'listas', label: 'Listas', icon: Users },
  { id: 'envio', label: 'Envio', icon: Send },
  { id: 'resultados', label: 'Resultados', icon: BarChart3 },
];
const readTab = (): Tab => {
  const h = window.location.hash.replace('#email-', '') as Tab;
  return TABS.some((t) => t.id === h) ? h : 'listas';
};
const SQL_HINT = 'Rode no Supabase o SQL da lista de e-mail (supabase/migrations/20261129000000_email_contacts.sql).';

/** Seção "Lista de e-mail" dentro de Páginas upsell (abas Listas, Envio e Resultados). */
export function EmailListSection() {
  const [tab, setTabState] = useState<Tab>(readTab);
  const setTab = (t: Tab) => {
    setTabState(t);
    window.history.replaceState(null, '', `#email-${t}`);
  };
  return (
    <>
      <p className="mb-4 text-sm text-zinc-500">Sua lista de e-mail: subir o CSV, enviar o e-mail (produto que a pessoa comprou + Clube) e ver quem abriu, clicou e comprou.</p>
      <nav className="-mx-4 mb-5 overflow-x-auto px-4 sm:mx-0 sm:px-0" aria-label="Lista de e-mail">
        <div className="inline-flex min-w-full gap-1 rounded-2xl border border-zinc-200 bg-white p-1 sm:min-w-0">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={cn('flex shrink-0 items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition', tab === t.id ? 'bg-blue-600 text-white shadow-sm' : 'text-zinc-600 hover:bg-zinc-100')}
              aria-current={tab === t.id ? 'page' : undefined}
            >
              <t.icon className="h-4 w-4" /> {t.label}
            </button>
          ))}
        </div>
      </nav>
      {tab === 'listas' && <ListsTab />}
      {tab === 'envio' && <SendingTab />}
      {tab === 'resultados' && <ResultsTab />}
    </>
  );
}

// ------------------------------------------------------------------ Listas (CSV)
function ListsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const ref = useRef<HTMLInputElement>(null);
  const q = useQuery({ queryKey: ['email-list'], queryFn: () => adminApi.get<Lists>('/email-list') });
  const [preview, setPreview] = useState<(EmailPreview & { file: string }) | null>(null);
  const [listName, setListName] = useState('');
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const fail = (e: unknown) => toast.err(e instanceof ApiError ? e.message : 'Erro');
  const refresh = () => qc.invalidateQueries({ queryKey: ['email-list'] });
  const remove = useMutation({ mutationFn: (name: string) => adminApi.del(`/email-list/lists/${encodeURIComponent(name)}`), onSuccess: () => (toast.ok('Lista apagada (quem já recebeu fica no histórico)'), refresh()), onError: fail });
  const notReady = q.data && !q.data.ready ? SQL_HINT : null;

  async function pick(file: File) {
    if (file.size > 50 * 1024 * 1024) return toast.err('Arquivo acima de 50 MB');
    const p = previewEmailContacts(await file.text());
    if (!p.columns.found.includes('e-mail')) return toast.err('Não achei a coluna do e-mail no arquivo (email, e-mail, billing_email…).');
    setPreview({ ...p, file: file.name });
    setListName(file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, 80));
  }
  async function doImport() {
    if (!preview) return;
    const rows = preview.rows;
    const size = 300;
    let inserted = 0;
    let existing = 0;
    setProgress({ done: 0, total: rows.length });
    try {
      for (let i = 0; i < rows.length; i += size) {
        const r = await adminApi.post<{ inserted: number; existing: number }>('/email-list/import', { list_name: listName.trim() || 'Importados', rows: rows.slice(i, i + size) });
        inserted += r.inserted;
        existing += r.existing;
        setProgress({ done: Math.min(rows.length, i + size), total: rows.length });
      }
      toast.ok(`${inserted.toLocaleString('pt-BR')} e-mails importados${existing ? ` (${existing.toLocaleString('pt-BR')} já estavam na lista)` : ''}`);
      setPreview(null);
      refresh();
    } catch (e) {
      fail(e);
    } finally {
      setProgress(null);
      if (ref.current) ref.current.value = '';
    }
  }
  const d = q.data;
  return (
    <div className="space-y-4">
      {toast.node}
      {notReady && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800 ring-1 ring-amber-200">{notReady}</p>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Mini label="E-mails na lista" value={d?.total ?? 0} />
        <Mini label="Já receberam" value={d?.sent ?? 0} />
        <Mini label="Na espera" value={Math.max(0, (d?.total ?? 0) - (d?.sent ?? 0))} />
      </div>
      <Card
        title="Subir lista (CSV)"
        action={
          <>
            <input ref={ref} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => e.target.files?.[0] && void pick(e.target.files[0])} />
            <Button type="button" disabled={Boolean(notReady) || Boolean(progress)} onClick={() => ref.current?.click()}><FileUp className="h-4 w-4" /> Escolher CSV</Button>
          </>
        }
      >
        {preview ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Mini label="E-mails válidos" value={preview.rows.length} />
              <Mini label="E-mail inválido" value={preview.invalid} />
              <Mini label="Repetidos (juntados)" value={preview.duplicated} />
              <Mini label="Linhas" value={preview.total} />
            </div>
            {(preview.unpaid > 0 || preview.fixed > 0) && (
              <p className="text-xs text-zinc-600">
                {preview.unpaid > 0 && <>{preview.unpaid.toLocaleString('pt-BR')} pedido(s) cancelado(s), reembolsado(s) ou pendente(s) ficaram de fora. </>}
                {preview.fixed > 0 && <>{preview.fixed.toLocaleString('pt-BR')} e-mail(s) com erro de digitação no domínio foram corrigidos (ex.: gmal.com → gmail.com).</>}
              </p>
            )}
            <p className="text-xs text-zinc-500">
              Arquivo: <b>{preview.file}</b> · colunas reconhecidas: {preview.columns.found.join(', ')}
              {preview.columns.missing.length ? ` · sem: ${preview.columns.missing.join(', ')}` : ''}. O mesmo e-mail em várias linhas vira um contato só (fica a compra mais recente). Quem já está na lista não é duplicado.
            </p>
            <Field label="Nome da lista"><Input value={listName} onChange={(e) => setListName(e.target.value)} maxLength={80} placeholder="Ex.: WooCommerce 2024" /></Field>
            {progress && (
              <div>
                <p className="mb-1 text-xs font-medium text-zinc-600">Importando… {progress.done.toLocaleString('pt-BR')} de {progress.total.toLocaleString('pt-BR')}</p>
                <div className="h-2 overflow-hidden rounded-full bg-zinc-100"><div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }} /></div>
              </div>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" disabled={Boolean(progress)} onClick={() => setPreview(null)}>Cancelar</Button>
              <Button type="button" loading={Boolean(progress)} disabled={!preview.rows.length} onClick={() => void doImport()}>Importar {preview.rows.length.toLocaleString('pt-BR')} e-mails</Button>
            </div>
          </div>
        ) : (
          <p className="rounded-xl border border-dashed border-zinc-200 px-4 py-6 text-center text-sm text-zinc-500">
            Escolha o .csv (do WooCommerce ou de outro checkout). Só o <b>e-mail</b> é obrigatório; nome, produto, data da compra e telefone ajudam a personalizar. O arquivo é lido aqui no seu navegador e a prévia aparece antes de importar.
          </p>
        )}
      </Card>
      <Card title="Listas">
        {!d?.lists.length ? (
          <EmptyState icon={<ListChecks className="h-6 w-6" />} title="Nenhuma lista ainda" text="Suba o CSV para começar." />
        ) : (
          <ul className="space-y-3">
            {d.lists.map((l) => (
              <li key={l.name} className="rounded-xl border border-zinc-200 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium">{l.name}</span>
                  <span className="text-xs text-zinc-500">{l.total.toLocaleString('pt-BR')} e-mails</span>
                  <button type="button" className="text-xs font-semibold text-red-600 hover:underline" onClick={() => confirm(`Apagar a lista "${l.name}"? Quem ainda não recebeu sai da lista; o histórico de quem recebeu fica.`) && remove.mutate(l.name)}>Apagar</button>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-zinc-100"><div className="h-full rounded-full bg-emerald-500" style={{ width: `${Math.round((l.sent / Math.max(1, l.total)) * 100)}%` }} /></div>
                <p className="mt-1.5 text-xs text-zinc-500">{l.sent.toLocaleString('pt-BR')} receberam · {Math.max(0, l.total - l.sent).toLocaleString('pt-BR')} na espera</p>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
function Mini({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-xl border border-zinc-200 bg-white px-3 py-2">
      <p className="text-[11px] text-zinc-500">{label}</p>
      <p className="text-lg font-bold tabular-nums text-zinc-900">{value.toLocaleString('pt-BR')}</p>
    </div>
  );
}

// ------------------------------------------------------------------ Envio
function SendingTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['club-offer'], queryFn: () => adminApi.get<ClubData>('/club-offer') });
  const [im, setIm] = useState<Imported | null>(null);
  useEffect(() => {
    if (q.data && !im) setIm(q.data.config.imported);
  }, [q.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = useMutation({
    // linhas vazias da lista do Clube saem antes de salvar
    mutationFn: (v: Imported) => adminApi.put<Imported>('/email-list/sending', { ...v, productMap: v.productMap.filter((r) => r.from.trim().length >= 2 && r.to), clubItems: v.clubItems.map((t) => t.trim()).filter((t) => t.length >= 2) }),
    onSuccess: (r) => (toast.ok(r.enabled ? 'Envio salvo e ligado' : 'Envio salvo'), setIm(r), qc.invalidateQueries({ queryKey: ['club-offer'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  if (!q.data || !im) return <p className="text-sm text-zinc-500">Carregando…</p>;
  const dirty = JSON.stringify(im) !== JSON.stringify(q.data.config.imported);
  return (
    <div className="space-y-4">
      {toast.node}
      <SendingBox im={im} setIm={setIm} discount={q.data.config.discounts.email} stats={q.data.imported} />
      <LimitsBox />
      <FollowupBox f={im.followup} set={(x) => setIm({ ...im, followup: { ...im.followup, ...x } })} monthly={q.data.product?.monthly_cents ?? 0} stats={q.data.followup} />
      <div className="flex justify-end">
        <Button loading={save.isPending} disabled={!dirty} onClick={() => save.mutate(im)}>Salvar envio</Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Resultados (funil + UTMs do e-mail)
const CAMPAIGN: Record<string, string> = { importados: 'Produto que a pessoa comprou', recomendados: '“Separei esses pra você”', clube: 'Clube de Atividades' };
function ResultsTab() {
  const club = useQuery({ queryKey: ['club-offer'], queryFn: () => adminApi.get<ClubData>('/club-offer') });
  const rep = useQuery({ queryKey: ['email-list', 'report'], queryFn: () => adminApi.get<Report>('/email-list/report') });
  const st = club.data?.imported;
  const r = rep.data;
  const n = (v: number) => v.toLocaleString('pt-BR');
  return (
    <div className="space-y-4">
      <Card title="Funil do e-mail">{st?.funnel ? <Funnel f={st.funnel} sent={st.sent} /> : <p className="text-sm text-zinc-500">Carregando…</p>}</Card>
      <Card title="UTMs do e-mail">
        <p className="mb-3 text-sm text-zinc-600">
          Cada link do e-mail sai com <code className="rounded bg-zinc-100 px-1">utm_source=email</code> e uma campanha. Aqui você vê, por campanha, quantas pessoas clicaram, geraram Pix e pagaram. <b>Conversão</b> = pagos ÷ quem clicou.
        </p>
        {rep.isLoading ? (
          <p className="text-sm text-zinc-500">Carregando…</p>
        ) : !r?.rows.length ? (
          <EmptyState icon={<BarChart3 className="h-6 w-6" />} title="Ainda sem cliques" text="Os números aparecem quando os e-mails começarem a sair." />
        ) : (
          <div className="-mx-2 overflow-x-auto">
            <table className="w-full min-w-[620px] text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500">
                  <th className="px-2 py-2">Campanha (utm_campaign)</th>
                  <th className="px-2 py-2 text-right">Clicaram</th>
                  <th className="px-2 py-2 text-right">Pix gerados</th>
                  <th className="px-2 py-2 text-right">Pagos</th>
                  <th className="px-2 py-2 text-right">Faturamento</th>
                  <th className="px-2 py-2 text-right">Conversão</th>
                </tr>
              </thead>
              <tbody>
                {r.rows.map((x) => (
                  <tr key={`${x.medium}|${x.campaign}`} className="border-b border-zinc-100">
                    <td className="px-2 py-2">
                      <span className="font-medium text-zinc-900">{x.campaign}</span>
                      <span className="block text-xs text-zinc-500">{CAMPAIGN[x.campaign] ?? 'outro link de e-mail'} · utm_medium={x.medium}</span>
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">{n(x.clicked)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{n(x.orders)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{n(x.paid)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{brl(x.revenue_cents)}</td>
                    <td className="px-2 py-2 text-right font-semibold tabular-nums">{x.conversion.toLocaleString('pt-BR')}%</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-semibold text-zinc-900">
                  <td className="px-2 py-2">Total</td>
                  <td className="px-2 py-2 text-right tabular-nums">{n(r.total.clicked)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{n(r.total.orders)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{n(r.total.paid)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{brl(r.total.revenue_cents)}</td>
                  <td className="px-2 py-2 text-right tabular-nums">{r.total.conversion.toLocaleString('pt-BR')}%</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

/** Funil do e-mail: enviados → abriram → clicaram → Pix gerados → pagos (com a taxa de cada etapa). */
function Funnel({ f, sent }: { f: FunnelData; sent: number }) {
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

function SendingBox({ im, setIm, discount, stats }: { im: Imported; setIm: (v: Imported) => void; discount: number; stats: Stats }) {
  const toast = useToast();
  const [to, setTo] = useState('');
  const set = (p: Partial<Imported>) => setIm({ ...im, ...p });
  const test = useMutation({
    mutationFn: () => adminApi.post<{ ok: boolean; message: string }>('/club-offer/imported/test', { to: to.trim() }),
    onSuccess: (r) => (r.ok ? toast.ok(r.message) : toast.err(r.message)),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro'),
  });
  const pct = stats.contacts ? Math.min(100, Math.round((stats.sent / stats.contacts) * 100)) : 0;
  return (
    <div className="rounded-xl border border-orange-200 bg-orange-50/50 p-4">
      {toast.node}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold">E-mail para a sua lista</p>
          <p className="mt-1 text-xs text-zinc-600">Mostra o produto que a pessoa comprou (o botão leva direto ao checkout) e o Clube com o desconto do e-mail ({discount}%). Envio gradual para não cair no spam: das 7h às 23h, mais recentes primeiro, 1 vez por contato. Pausa sozinho se muitos e-mails falharem.</p>
        </div>
        <Switch checked={im.enabled} onChange={(v) => set({ enabled: v })} label={im.enabled ? 'Enviando' : 'Desligado'} />
      </div>
      {stats.paused_reason && <p className="mt-2 rounded-lg bg-amber-100 px-3 py-2 text-xs font-medium text-amber-800">{stats.paused_reason}</p>}
      {!stats.paused_reason && stats.status && <p className="mt-2 rounded-lg bg-white px-3 py-2 text-xs font-medium text-zinc-700 ring-1 ring-orange-200">{stats.status}</p>}
      <div className="mt-3">
        <div className="flex justify-between text-xs text-zinc-600"><span>{stats.sent.toLocaleString('pt-BR')} de {stats.contacts.toLocaleString('pt-BR')} da lista enviados</span><span>hoje: {stats.today} de {stats.quota}</span></div>
        <div className="mt-1 h-2 overflow-hidden rounded-full bg-white ring-1 ring-orange-200"><div className="h-full rounded-full bg-orange-500" style={{ width: `${pct}%` }} /></div>
      </div>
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
      <SimilarMap value={im.productMap} onChange={(productMap) => set({ productMap })} />
      <Field label="O que tem dentro do Clube (uma linha por item, como exemplos, sem número exato de materiais)" className="mt-3">
        <Textarea rows={6} value={im.clubItems.join('\n')} onChange={(e) => set({ clubItems: e.target.value.split('\n').map((t) => t.trimStart()).slice(0, 8) })} />
      </Field>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Input type="email" placeholder="seu e-mail para o teste" value={to} onChange={(e) => setTo(e.target.value)} />
        <Button variant="secondary" className="shrink-0" loading={test.isPending} disabled={!/@/.test(to)} onClick={() => test.mutate()}>Enviar teste</Button>
      </div>
      <p className="mt-1 text-[11px] text-zinc-500">O teste usa o contato mais recente como exemplo e vai só para o e-mail informado. Ligar o envio exige clicar em “Salvar envio”.</p>
    </div>
  );
}

/**
 * "Produto parecido": quem comprou um produto que não está mais na loja (ex.: Guia PND) vê outro no lugar
 * (ex.: Guia Pensadores-Pedagogia). O e-mail troca o "ganhou uma versão nova" por "separei um material que combina".
 */
function SimilarMap({ value, onChange }: { value: Rule[]; onChange: (v: Rule[]) => void }) {
  const q = useQuery({ queryKey: ['store', 'products'], queryFn: () => adminApi.get<{ products: { id: string; name: string; store_slug: string | null; store_visible: boolean; active: boolean; club: boolean; has_checkout: boolean }[] }>('/store/products') });
  // todos os produtos ativos com checkout (inclusive os que não estão na loja, ex.: Guia PND); os da loja são
  // guardados pelo endereço da loja, os de fora pelo id (o link do e-mail vai direto para o checkout)
  const opts = (q.data?.products ?? [])
    .filter((p) => p.active && !p.club && p.has_checkout)
    .map((p) => ({ value: p.store_visible && p.store_slug ? p.store_slug : p.id, name: p.store_visible && p.store_slug ? p.name : `${p.name} (fora da loja)` }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  const upd = (i: number, p: Partial<Rule>) => onChange(value.map((r, j) => (j === i ? { ...r, ...p } : r)));
  const pick = (val: string, onPick: (v: string) => void, placeholder: string) => (
    <Select value={val} onChange={(e) => onPick(e.target.value)}>
      <option value="">{placeholder}</option>
      {opts.map((p) => <option key={p.value} value={p.value}>{p.name}</option>)}
    </Select>
  );
  return (
    <div className="mt-3 rounded-xl border border-orange-200 bg-white p-3">
      <p className="text-sm font-semibold">Produto parecido</p>
      <p className="mt-0.5 text-xs text-zinc-500">Para quem comprou um produto que não está na loja. Os nomes parecidos (com ou sem “Premium”, acento ou hífen) já são reconhecidos sozinhos. Os “recomendados” trocam o “Separei esses pra você” desse grupo (vazio = automático).</p>
      <div className="mt-2 space-y-3">
        {value.map((r, i) => (
          <div key={i} className="space-y-2 rounded-lg bg-zinc-50 p-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input value={r.from} maxLength={120} placeholder="Nome comprado contém… (ex.: Guia PND)" onChange={(e) => upd(i, { from: e.target.value })} />
              <span className="hidden text-zinc-400 sm:inline">→</span>
              {pick(r.to, (to) => upd(i, { to }), 'Produto principal no e-mail')}
              <button type="button" className="shrink-0 text-xs font-semibold text-red-600 hover:underline" onClick={() => onChange(value.filter((_, j) => j !== i))}>Tirar</button>
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              {[0, 1, 2].map((k) => (
                <div key={k}>{pick(r.recs[k] ?? '', (v) => upd(i, { recs: [...r.recs.slice(0, k), v, ...r.recs.slice(k + 1)].filter(Boolean).slice(0, 3) }), `Recomendado ${k + 1} (opcional)`)}</div>
              ))}
            </div>
          </div>
        ))}
      </div>
      {value.length < 30 && <button type="button" className="mt-2 text-xs font-semibold text-blue-600 hover:underline" onClick={() => onChange([...value, { from: '', to: '', recs: [] }])}>+ Adicionar</button>}
    </div>
  );
}

/** Sequência da lista: 2º e-mail (condição melhor) e 3º (última chance) para quem recebeu o 1º e não comprou. */
function FollowupBox({ f, set, monthly, stats }: { f: Followup; set: (x: Partial<Followup>) => void; monthly: number; stats: Record<'2' | '3', { sent: number; clicked: number }> | null }) {
  const toast = useToast();
  const [to, setTo] = useState('');
  const test = useMutation({
    mutationFn: (step: 2 | 3) => adminApi.post<{ ok: boolean; message: string }>('/club-offer/imported/followup-test', { to: to.trim(), step }),
    onSuccess: (r) => (r.ok ? toast.ok(r.message) : toast.err(r.message)),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro'),
  });
  const first = monthly ? Math.max(100, Math.round((monthly * (100 - f.clubPercent)) / 100)) : 0;
  const styleSel = (v: Followup['style2'], on: (v: Followup['style2']) => void) => (
    <Select value={v} onChange={(e) => on(e.target.value as Followup['style2'])}>
      <option value="misto">Pessoal com foto</option>
      <option value="pessoal">Pessoal (só texto)</option>
      <option value="pincel">Pincel (foto, preço e botão)</option>
    </Select>
  );
  return (
    <div className="rounded-xl border border-violet-200 bg-violet-50/50 p-4">
      {toast.node}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-semibold">Sequência: 2º e 3º e-mail (para quem não comprou)</p>
          <p className="mt-1 text-xs text-zinc-600">Quem recebeu o 1º e-mail e não comprou recebe o Clube com um desconto maior: o 2º e-mail (condição melhor) e, depois, o 3º (última chance). O desconto vale só pelo link do e-mail. Para quando a pessoa compra, se descadastra ou já tem o Clube. Envio das 7h às 23h, dentro do “Máximo por dia”. Use {'{nome}'}, {'{produto}'} (o que comprou) e {'{oferta}'}.</p>
        </div>
        <Switch checked={f.enabled} onChange={(v) => set({ enabled: v })} label={f.enabled ? 'Ligada' : 'Desligada'} />
      </div>
      <div className="mt-3 grid grid-cols-3 gap-3">
        <Field label="Desconto (%)" hint={first ? `1º mês por ${brl(first)}` : undefined}><Input type="number" min={1} max={90} value={f.clubPercent} onChange={(e) => set({ clubPercent: Math.min(90, Math.max(1, Number(e.target.value) || 1)) })} /></Field>
        <Field label="2º e-mail após (dias)"><Input type="number" min={1} max={60} value={f.days2} onChange={(e) => set({ days2: Math.max(1, Number(e.target.value) || 1) })} /></Field>
        <Field label="3º e-mail após (dias)"><Input type="number" min={2} max={90} value={f.days3} onChange={(e) => set({ days3: Math.max(f.days2 + 1, Number(e.target.value) || 2) })} /></Field>
      </div>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {([2, 3] as const).map((n) => (
          <div key={n} className="rounded-xl border border-violet-200 bg-white p-3">
            <p className="font-semibold">{n === 2 ? '2º e-mail: condição melhor' : '3º e-mail: última chance'}</p>
            {stats && <p className="text-xs font-medium text-zinc-600">{stats[String(n) as '2' | '3'].sent} enviados · {stats[String(n) as '2' | '3'].clicked} clicaram</p>}
            <Field label="Estilo" className="mt-2">{styleSel(n === 2 ? f.style2 : f.style3, (v) => set(n === 2 ? { style2: v } : { style3: v }))}</Field>
            <Field label="Assunto" className="mt-2"><Input value={n === 2 ? f.subject2 : f.subject3} maxLength={140} onChange={(e) => set(n === 2 ? { subject2: e.target.value } : { subject3: e.target.value })} /></Field>
            <Field label="Texto" className="mt-2"><Textarea rows={5} value={n === 2 ? f.text2 : f.text3} maxLength={2000} onChange={(e) => set(n === 2 ? { text2: e.target.value } : { text3: e.target.value })} /></Field>
            <Button variant="secondary" className="mt-2" loading={test.isPending && test.variables === n} disabled={!/@/.test(to)} onClick={() => test.mutate(n)}>Testar o {n}º e-mail</Button>
          </div>
        ))}
      </div>
      <Field label="E-mail para os testes" className="mt-3 max-w-sm"><Input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="seu@email.com" /></Field>
      <p className="mt-1 text-[11px] text-zinc-500">Ligar ou mudar a sequência exige clicar em “Salvar envio”.</p>
    </div>
  );
}

/** Limite de e-mails de marketing por hora: abaixo do limite da Hostinger, sobra espaço para o e-mail de acesso. */
function LimitsBox() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['email-list', 'limits'], queryFn: () => adminApi.get<{ marketingPerHour: number }>('/email-list/limits') });
  const [v, setV] = useState<number | null>(null);
  const save = useMutation({
    mutationFn: (n: number) => adminApi.put('/email-list/limits', { marketingPerHour: n }),
    onSuccess: () => toast.ok('Limite por hora salvo'),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Erro'),
  });
  const cur = v ?? q.data?.marketingPerHour ?? 150;
  return (
    <div className="rounded-xl border border-zinc-200 bg-white p-4">
      {toast.node}
      <p className="font-semibold">Limite por hora (todos os e-mails de oferta)</p>
      <p className="mt-1 text-xs text-zinc-600">Lista, sequência, funil e oferta do Clube juntos. A Hostinger bloqueia por 1 hora quem passa do limite dela; ficando abaixo, o e-mail de acesso de quem compra nunca atrasa. Se o servidor recusar mesmo assim, as ofertas param 1 hora sozinhas e voltam depois.</p>
      <div className="mt-3 flex items-end gap-2">
        <Field label="E-mails de oferta por hora"><Input type="number" min={10} max={2000} value={cur} onChange={(e) => setV(Number(e.target.value))} className="w-32" /></Field>
        <Button variant="secondary" loading={save.isPending} onClick={() => save.mutate(Math.min(2000, Math.max(10, Math.round(cur) || 150)))}>Salvar</Button>
      </div>
    </div>
  );
}
