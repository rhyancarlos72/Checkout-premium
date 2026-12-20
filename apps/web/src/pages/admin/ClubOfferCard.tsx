import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gift } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Card, cn, Field, Input, Select, Switch, useToast } from '@/components/ui';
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
  /** promoção do e-mail: 1º mês por preço exato (centavos); null = usa o % */
  emailFirstCents?: number | null;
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
    // o envio para a lista de e-mail é salvo na Páginas upsell → Lista de e-mail: aqui vai só a oferta (sem "imported")
    mutationFn: ({ imported: _i, ...v }: Cfg) => adminApi.put('/club-offer', v),
    onSuccess: () => (toast.ok('Oferta do Clube salva'), qc.invalidateQueries({ queryKey: ['club-offer'] })),
    onError: (e) => toast.err(e instanceof ApiError ? e.message : 'Não foi possível salvar'),
  });
  const d = q.data;
  if (!d || !c) return null;
  const monthly = d.product?.monthly_cents ?? 0;
  const price = (pct: number) => Math.max(100, Math.round((monthly * (100 - pct)) / 100));
  const dirty = JSON.stringify({ ...c, imported: null }) !== JSON.stringify({ ...d.config, imported: null });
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
                <Field label="Ou 1º mês por (R$)">
                  <Input type="number" min={1} step={0.01} className="w-24" placeholder="4,97" value={c.emailFirstCents ? c.emailFirstCents / 100 : ''} onChange={(e) => setC({ ...c, emailFirstCents: e.target.value ? Math.max(100, Math.round(Number(e.target.value) * 100) || 100) : null })} />
                </Field>
              )}
              {ch === 'email' && (
                <Field label="Enviar após (h)">
                  <Input type="number" min={1} max={168} className="w-20" value={c.emailDelayHours} onChange={(e) => setC({ ...c, emailDelayHours: Math.min(168, Math.max(1, Number(e.target.value) || 1)) })} />
                </Field>
              )}
              <p className={cn('mb-2 w-28 text-right text-sm', c.discounts[ch] ? 'font-semibold text-emerald-700' : 'text-zinc-500')}>{brl(ch === 'email' && c.emailFirstCents ? c.emailFirstCents : price(c.discounts[ch]))}<span className="block text-[11px] font-normal text-zinc-500">no 1º mês</span></p>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-xs text-zinc-500">O e-mail para a sua lista (CSV) fica em <b>Lista de e-mail</b>, no topo desta página.</p>

      <div className="mt-4 flex justify-end">
        <Button loading={save.isPending} disabled={!dirty} onClick={() => save.mutate(c)}>Salvar oferta</Button>
      </div>
    </Card>
  );
}
