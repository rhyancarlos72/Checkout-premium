import { useQuery } from '@tanstack/react-query';
import { BarChart3 } from 'lucide-react';
import { useState } from 'react';
import { Card, Select } from '@/components/ui';
import { adminApi } from '@/lib/api';
import { brl } from '@/lib/format';

type Row = { source: string; medium: string; campaign: string; visitors: number; orders: number; paid: number; revenue_cents: number; conversion: number };
type Report = { days: number; rows: Row[]; total: Omit<Row, 'source' | 'medium' | 'campaign'> };

/**
 * Integrações → Origens das vendas (UTMs): de onde vieram as visitas e as vendas (e-mail, WhatsApp, anúncios…),
 * com a taxa de conversão (pagos ÷ visitantes). Os links do e-mail já saem com utm_source=email.
 */
export function UtmReportCard() {
  const [days, setDays] = useState(30);
  const q = useQuery({ queryKey: ['integrations', 'utm', days], queryFn: () => adminApi.get<Report>(`/integrations/utm?days=${days}`) });
  const r = q.data;
  const n = (v: number) => v.toLocaleString('pt-BR');
  return (
    <Card
      title="Origens das vendas (UTMs)"
      className="lg:col-span-2"
      action={
        <Select value={days} onChange={(e) => setDays(Number(e.target.value))} className="w-36" aria-label="Período">
          <option value={1}>Hoje (24 h)</option>
          <option value={7}>7 dias</option>
          <option value={30}>30 dias</option>
          <option value={90}>90 dias</option>
        </Select>
      }
    >
      <p className="mb-3 text-sm text-zinc-600">
        Quem visitou (checkout, loja ou página de oferta), gerou Pix e pagou, separado pela origem do link. <b>Conversão</b> = pagos ÷ visitantes. Visitas de antes desta atualização não tinham a origem gravada.
      </p>
      {q.isLoading ? (
        <p className="text-sm text-zinc-500">Carregando…</p>
      ) : !r?.rows.length ? (
        <p className="flex items-center gap-2 text-sm text-zinc-500"><BarChart3 className="h-4 w-4" /> Sem visitas no período.</p>
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500">
                <th className="px-2 py-2">Origem / meio / campanha</th>
                <th className="px-2 py-2 text-right">Visitantes</th>
                <th className="px-2 py-2 text-right">Pix gerados</th>
                <th className="px-2 py-2 text-right">Pagos</th>
                <th className="px-2 py-2 text-right">Faturamento</th>
                <th className="px-2 py-2 text-right">Conversão</th>
              </tr>
            </thead>
            <tbody>
              {r.rows.map((x) => (
                <tr key={`${x.source}|${x.medium}|${x.campaign}`} className="border-b border-zinc-100">
                  <td className="px-2 py-2">
                    <span className="font-medium text-zinc-900">{x.source}</span>
                    {(x.medium || x.campaign) && <span className="text-zinc-500"> · {[x.medium, x.campaign].filter(Boolean).join(' · ')}</span>}
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">{n(x.visitors)}</td>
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
                <td className="px-2 py-2 text-right tabular-nums">{n(r.total.visitors)}</td>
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
  );
}
