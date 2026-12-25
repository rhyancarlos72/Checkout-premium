import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, Clock, Gift, Copy, CopyCheck, ExternalLink, Lock, Mail, MessageCircle, QrCode, RefreshCw, Repeat, ShieldCheck } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { cn } from '@/components/ui';
import { checkoutPath } from '@/lib/links';
import { publicApi } from '@/lib/api';
import { brl, productCode } from '@/lib/format';
import { initMetaPixel, pixel, track } from '@/lib/tracking';
import { thumbProps } from '@/lib/img';
import { PixIcon, PixLogo } from './CheckoutView';
import { themeDefaults, themeStyle, usePrefersDark, type Theme } from './theme';
import { detectLang, dict, locales, moneyFormatter, type Cur, type Lang } from './i18n';
import { confirmBankStep } from './stripeElements';

interface PublicOrder {
  number: number;
  status: 'pending' | 'paid' | 'expired' | 'canceled' | 'refunded' | 'failed';
  total_cents: number;
  subtotal_cents: number;
  discount_cents: number;
  pix_code: string | null;
  payment_method?: 'pix' | 'card';
  /** cartão: página segura do gateway (enquanto pendente) */
  card_url?: string | null;
  pix_qr_image: string | null;
  expires_at: string | null;
  created_at: string;
  items: { kind: string; name: string; price_cents: number; image?: string | null }[];
  customer: { name: string; email: string; phone?: string | null } | null;
  content_ids?: string[];
  upsell?: UpsellOffer | null;
  is_upsell?: boolean;
  subscription?: { names: string[]; monthly_cents: number; auto: boolean; authorized: boolean; paid_until: string | null } | null;
  external_id?: string | null;
  checkout: { slug: string; name: string; theme: Theme; metaPixelId: string | null; international?: boolean } | null;
  /** pago pela Stripe: moeda e valores que o comprador viu no checkout (centavos daquela moeda) */
  intl?: { currency: Cur; lang: Lang | null; subtotal: number; discount: number; total: number; lines: Array<{ name: string; cents: number }> } | null;
  /** moeda e valor que a Stripe cobrou de fato (qualquer moeda); vale mais que a moeda escolhida no checkout */
  paid?: { currency: string; value: number } | null;
  purchase_event_id: string | null;
  content_category?: string | null;
  audio_id?: string | null;
  delivery: { name: string; url: string | null; note: string | null }[];
  store?: { name: string | null; document: string | null; supportEmail: string | null; supportWhatsapp?: string | null } | null;
}

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function Steps({ current, labels = ['Dados', 'Pagamento', 'Acesso'] }: { current: 1 | 2 | 3; labels?: string[] }) {
  const steps = labels;
  return (
    <ol className="mx-auto mb-6 flex max-w-sm items-center">
      {steps.map((s, i) => {
        const n = (i + 1) as 1 | 2 | 3;
        const done = n < current || current === 3;
        const active = n === current && current !== 3;
        return (
          <li key={s} className={cn('flex items-center', i < steps.length - 1 && 'flex-1')}>
            <div className="flex flex-col items-center gap-1.5">
              <span className={cn('flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold transition', done ? 'bg-brand text-brand-fg' : active ? 'animate-pulse-ring border-2 border-brand bg-ck-surface text-brand' : 'border-2 border-ck-border bg-ck-surface text-ck-muted')}>
                {done ? <Check className="h-4 w-4" strokeWidth={3} /> : n}
              </span>
              <span className={cn('text-[11px] font-semibold', done || active ? 'text-ck-text' : 'text-ck-muted')}>{s}</span>
            </div>
            {i < steps.length - 1 && <span className={cn('mx-2 mb-5 h-0.5 flex-1 rounded-full', n < current || current === 3 ? 'bg-brand' : 'bg-ck-border')} />}
          </li>
        );
      })}
    </ol>
  );
}

function Confetti() {
  const pieces = useMemo(
    () =>
      Array.from({ length: 42 }, (_, i) => ({
        left: Math.random() * 100,
        delay: Math.random() * 0.8,
        dur: 2.4 + Math.random() * 1.8,
        color: ['var(--brand)', '#fbbf24', '#34d399', '#60a5fa', '#f472b6'][i % 5],
        size: 6 + Math.random() * 6,
      })),
    [],
  );
  return (
    <div className="pointer-events-none fixed inset-0 z-50 overflow-hidden motion-reduce:hidden" aria-hidden>
      {pieces.map((p, i) => (
        <span key={i} className="absolute top-0 rounded-sm" style={{ left: `${p.left}%`, width: p.size, height: p.size * 0.5, background: p.color, animation: `ck-confetti ${p.dur}s ${p.delay}s ease-in forwards` }} />
      ))}
    </div>
  );
}

interface UpsellOffer {
  id: string;
  headline: string;
  title: string;
  description: string | null;
  image_url: string | null;
  price_cents: number;
  compare_at_cents: number | null;
  cta_text: string | null;
  pending_token: string | null;
  /** página de vendas upsell: depois de pagar, vai para /oferta/{page_slug} (no lugar do popup) */
  page_slug?: string | null;
  /** internacional: preço na moeda da compra e cobrança com 1 clique no mesmo cartão */
  intl?: { currency: Cur; lang: Lang | null; price: number; compare_at: number | null; one_click: boolean } | null;
}

/** Textos do popup de upsell (internacional: no idioma do comprador). */
const UP = {
  pt: { badge: 'Liberado só para quem acabou de comprar', headline: 'Espere! Seu pedido pode ficar ainda melhor', sub: 'Seu pagamento foi aprovado. Esta condição aparece uma única vez e some quando você fechar esta tela.', from: 'De', to: 'por', yes: (p: string) => `Sim, quero por ${p}`, busy: 'Processando…', sameCard: 'Cobrado no mesmo cartão: sem digitar nada de novo.', no: 'Não, obrigado. Prefiro perder esta oferta e ir para o meu acesso', bankFail: 'O banco não confirmou a cobrança. Nada foi cobrado.' },
  es: { badge: 'Solo para quien acaba de comprar', headline: '¡Espera! Llévate también esto', sub: 'Tu pago fue aprobado. Esta oferta aparece una sola vez y desaparece al cerrar esta pantalla.', from: 'De', to: 'por', yes: (p: string) => `Sí, lo quiero por ${p}`, busy: 'Procesando…', sameCard: 'Se cobrará en la misma tarjeta, sin escribir nada de nuevo.', no: 'No, gracias. Prefiero perder esta oferta e ir a mi acceso', bankFail: 'Tu banco no confirmó el cobro. No se te cobró nada.' },
  en: { badge: 'Only for customers who just purchased', headline: 'Wait! Add this to your order', sub: 'Your payment was approved. This offer shows only once and disappears when you close this screen.', from: 'From', to: 'for', yes: (p: string) => `Yes, I want it for ${p}`, busy: 'Processing…', sameCard: 'Charged to the same card, no need to type anything again.', no: 'No, thanks. I prefer to skip this offer and go to my access', bankFail: 'Your bank did not confirm the charge. You were not charged.' },
} satisfies Record<Lang, Record<string, unknown>>;

/** Popup de upsell pós-compra: aparece quando o Pix é aprovado; aceitar gera um Pix só do adicional. */
function UpsellPopup({ offer, busy, error, onAccept, onDecline, lang = 'pt' }: { offer: UpsellOffer; busy: boolean; error: string | null; onAccept: () => void; onDecline: () => void; lang?: Lang }) {
  // internacional: preço na moeda da compra; senão em reais (Pix)
  const ix = offer.intl ?? null;
  const t = UP[ix ? lang : 'pt'];
  const money = ix ? moneyFormatter(lang, ix.currency) : brl;
  const price = ix ? ix.price : offer.price_cents;
  const compare = ix ? ix.compare_at : offer.compare_at_cents;
  const off = compare && compare > price ? Math.round((1 - price / compare) * 100) : 0;
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => void (document.body.style.overflow = prev);
  }, []);
  // fica dentro do Shell (sem portal) para herdar as cores do tema do checkout
  return (
    <div className="fixed inset-0 z-[90] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="Oferta especial">
      <div className="animate-pop w-full max-w-md overflow-hidden rounded-t-[28px] bg-ck-surface text-ck-text shadow-2xl sm:rounded-[28px]">
        <div className="relative bg-gradient-to-br from-brand to-brand/70 px-6 pb-14 pt-6 text-center text-brand-fg">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/20 px-3 py-1 text-[11px] font-extrabold uppercase tracking-widest"><Gift className="h-3.5 w-3.5" /> {t.badge}</span>
          <h2 className="mt-3 font-display text-[22px] font-extrabold leading-tight">{offer.headline || t.headline}</h2>
          <p className="mt-1 text-sm opacity-90">{t.sub}</p>
        </div>
        <div className="-mt-10 px-5">
          <div className="relative rounded-2xl border border-ck-border bg-ck-surface p-4 shadow-xl">
            {off > 0 && <span className="absolute -top-3 right-4 rounded-full bg-red-500 px-2.5 py-1 text-xs font-extrabold text-white shadow">-{off}%</span>}
            <div className="flex items-center gap-4">
              {offer.image_url ? (
                <div className="flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-ck-border bg-[#fff] p-1"><img {...thumbProps(offer.image_url, 96)} alt="" className="h-full w-full object-contain" /></div>
              ) : (
                <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-xl bg-brand/10 text-brand"><Gift className="h-10 w-10" /></div>
              )}
              <div className="min-w-0">
                <p className="font-display text-[17px] font-bold leading-snug">{offer.title}</p>
                {off > 0 && <p className="mt-1 text-sm text-ck-muted">{t.from} <span className="line-through">{money(compare!)}</span> {t.to}</p>}
                <p className="font-display text-[28px] font-extrabold leading-none tracking-tight text-brand tabular-nums">{money(price)}</p>
              </div>
            </div>
            {offer.description && <p className="mt-3 text-sm leading-relaxed text-ck-muted">{offer.description}</p>}
          </div>
        </div>
        <div className="space-y-2 p-5 pt-4">
          <button type="button" disabled={busy} onClick={onAccept} className="ck-cta flex h-14 w-full items-center justify-center gap-2 text-[16px] font-extrabold disabled:opacity-70">
            {busy ? <RefreshCw className="h-5 w-5 animate-spin" /> : <Check className="h-5 w-5" strokeWidth={3} />}
            {ix ? (busy ? t.busy : t.yes(money(price))) : busy ? 'Gerando seu Pix…' : offer.pending_token ? 'Continuar para o Pix do adicional' : offer.cta_text || `Sim, quero aproveitar por ${brl(offer.price_cents)}`}
          </button>
          <p className="flex items-center justify-center gap-1.5 text-center text-xs text-ck-muted">{ix ? <><Lock className="h-3 w-3" /> {t.sameCard}</> : 'Um toque gera o Pix: sem formulário, sem cadastro, pagamento único.'}</p>
          {error && <p className="text-center text-sm text-red-500">{error}</p>}
          <button type="button" onClick={onDecline} disabled={busy} className="w-full py-2.5 text-sm font-medium text-ck-muted underline-offset-2 hover:underline">
            {t.no}
          </button>
        </div>
      </div>
    </div>
  );
}

function Shell({ theme, children, lang = 'pt' }: { theme: Theme; children: ReactNode; lang?: Lang }) {
  const t = { ...themeDefaults, ...theme };
  const prefersDark = usePrefersDark();
  return (
    <div style={themeStyle(t, prefersDark)} className="min-h-screen bg-ck-bg font-checkout text-ck-text antialiased">
      <header className="border-b border-ck-border bg-ck-surface/80 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-2xl items-center justify-between px-4">
          {t.logoUrl ? <img src={t.logoUrl} alt="" className="h-8 w-auto max-w-[150px] object-contain" /> : lang === 'pt' ? <PixLogo className="text-base" /> : <span className="text-sm font-semibold">{dict[lang].secureCheckout}</span>}
          <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-600"><Lock className="h-3.5 w-3.5" /> {lang === 'pt' ? 'Ambiente seguro' : dict[lang].secureEnv}</span>
        </div>
      </header>
      <main className="mx-auto max-w-2xl px-4 py-6 sm:py-10">{children}</main>
    </div>
  );
}

/** Pedido embutido no HTML pelo servidor (só para o mesmo token; lido uma vez). */
function embeddedOrder(token: string | undefined): PublicOrder | undefined {
  try {
    const el = document.getElementById('ck-order');
    if (!el?.textContent || !token) return undefined;
    const v = JSON.parse(el.textContent) as { token: string; data: PublicOrder };
    return v.token === token ? v.data : undefined;
  } catch {
    return undefined;
  }
}

/** Instruções do produto com os links clicáveis. */
const NoteText = ({ text }: { text: string }) => (
  <>
    {text.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)])/).map((part, i) =>
      i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="font-semibold text-brand underline">{part}</a> : part,
    )}
  </>
);

export default function PaymentPage() {
  const { token = '' } = useParams();
  // abre sempre no topo (QR Code e copia e cola à vista), mesmo vindo do fim da página do checkout
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [token]);
  const qc = useQueryClient();
  const now = useNow();
  const { data: order, isLoading, error } = useQuery({
    queryKey: ['order', token],
    // aberto pelo link: o pedido já vem no HTML (mostra o Pix na hora; as consultas seguem a cada 4 s)
    initialData: () => embeddedOrder(token),
    initialDataUpdatedAt: () => (embeddedOrder(token) ? Date.now() : undefined),
    // cartão pendente (ex.: voltou da verificação do banco): confere direto no gateway a cada consulta
    queryFn: () => {
      const prev = qc.getQueryData<PublicOrder>(['order', token]);
      return prev?.payment_method === 'card' && prev.status === 'pending' ? publicApi.post<PublicOrder>(`/orders/${token}/refresh`) : publicApi.get<PublicOrder>(`/orders/${token}`);
    },
    refetchInterval: (q) => (q.state.data?.status === 'pending' ? 4000 : false),
    refetchIntervalInBackground: true,
  });
  const refresh = useMutation({
    mutationFn: () => publicApi.post<PublicOrder>(`/orders/${token}/refresh`),
    onSuccess: (d) => qc.setQueryData(['order', token], d),
  });
  // Pix vencido (ou link antigo): gera/abre o Pix desta compra com um toque, sem preencher dados
  const navigate = useNavigate();
  const renew = useMutation({
    mutationFn: () => publicApi.post<{ token: string; renewed: boolean; order: PublicOrder }>(`/orders/${token}/renew`),
    onSuccess: (r) => {
      qc.setQueryData(['order', r.token], r.order);
      if (r.token !== token) navigate(`/pedido/${r.token}`, { replace: true });
    },
  });
  // voltou da página de vendas pelo "Não quero, obrigado" (?upsell=nao): mostra o acesso e não redireciona de novo
  const declinedByLink = useRef(new URLSearchParams(window.location.search).get('upsell') === 'nao');
  // veio do e-mail do funil (?oferta=upsell|downsell): mostra a oferta de novo, mesmo se fechou antes neste aparelho
  useState(() => {
    const of = new URLSearchParams(window.location.search).get('oferta');
    if (of !== 'upsell' && of !== 'downsell') return;
    try {
      localStorage.removeItem(of === 'upsell' ? `ck_upsell_${token}` : `ck_down_${token}`);
    } catch {
      /* ignore */
    }
  });
  // upsell e downsell têm "fechado" separado: recusar o upsell abre o downsell (se houver), recusar o downsell some
  // sequência de upsells (seq-0, seq-1, seq-2): cada oferta tem o próprio "fechado"
  const keyFor = (id?: string | null) => (id && id.startsWith('seq-') ? `ck_${id}_${token}` : id && id.startsWith('down-') ? `ck_down_${token}` : `ck_upsell_${token}`);
  const [closedKeys, setClosedKeys] = useState<Record<string, boolean>>({});
  const readClosed = (k: string) => {
    try {
      return localStorage.getItem(k) === '1';
    } catch {
      return false;
    }
  };
  const isClosed = (id?: string | null) => {
    const k = keyFor(id);
    return closedKeys[k] ?? ((!id?.startsWith('down-') && !id?.startsWith('seq-') && declinedByLink.current) || readClosed(k));
  };
  const upsellClosed = isClosed(order?.upsell?.id);
  const closeUpsell = () => {
    const k = keyFor(order?.upsell?.id);
    setClosedKeys((c) => ({ ...c, [k]: true }));
    try {
      localStorage.setItem(k, '1');
    } catch {
      /* ignore */
    }
  };
  const upsell = useMutation({
    mutationFn: async () => {
      const r = await publicApi.post<{ token: string; order: PublicOrder; status?: string; client_secret?: string; pk?: string | null }>(`/orders/${token}/upsell`);
      if (!r.client_secret) return r;
      // internacional: o banco pediu confirmação (3DS) da cobrança no mesmo cartão → janela do banco
      const l: Lang = order?.upsell?.intl?.lang ?? order?.intl?.lang ?? detectLang();
      const done = r.pk ? await confirmBankStep(r.pk, r.client_secret, l) : { error: '' };
      if ('error' in done) throw new Error(done.error || UP[l].bankFail);
      const fresh = await publicApi.post<PublicOrder>(`/orders/${r.token}/refresh`).catch(() => r.order); // confere na Stripe e libera o acesso
      return { token: r.token, order: fresh };
    },
    onSuccess: (r) => {
      closeUpsell();
      qc.setQueryData(['order', r.token], r.order);
      navigate(`/pedido/${r.token}`);
    },
  });
  useEffect(() => {
    if (!declinedByLink.current) return;
    try {
      localStorage.setItem(`ck_upsell_${token}`, '1');
    } catch {
      /* ignore */
    }
    publicApi
      .post(`/orders/${token}/upsell/decline`)
      .catch(() => {})
      .finally(() => qc.invalidateQueries({ queryKey: ['order', token] })); // recusou o upsell: pode vir o downsell
    window.history.replaceState(null, '', window.location.pathname); // tira o ?upsell=nao do endereço
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps
  // upsell por página de vendas: "pagamento aprovado" por ~2 s (o Pixel registra a compra) e vai para a oferta
  const offerSlug = order?.status === 'paid' && !upsellClosed ? (order.upsell?.page_slug ?? null) : null;
  useEffect(() => {
    if (!offerSlug) return;
    const t = window.setTimeout(() => window.location.replace(`/oferta/${offerSlug}?o=${token}`), 2200);
    return () => window.clearTimeout(t);
  }, [offerSlug, token]);
  const declineUpsell = () => {
    const offerId = order?.upsell?.id ?? null;
    closeUpsell();
    publicApi
      .post(`/orders/${token}/upsell/decline`, { offer_id: offerId })
      .catch(() => {})
      .finally(() => qc.invalidateQueries({ queryKey: ['order', token] })); // depois do upsell, o downsell (se houver)
  };
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false); // celular: QR recolhido (quase ninguém escaneia com o próprio celular)
  const firedRef = useRef(false);

  useEffect(() => {
    if (!order?.checkout) return;
    initMetaPixel(order.checkout.metaPixelId, { email: order.customer?.email, phone: order.customer?.phone, name: order.customer?.name, externalId: order.external_id });
    if (order.status === 'pending') track(order.checkout.slug, 'payment_page_view');
  }, [order?.checkout?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  // Purchase no Pixel (mesmo event_id enviado ao PayTracking → a Meta deduplica)
  useEffect(() => {
    if (order?.status !== 'paid' || firedRef.current) return;
    firedRef.current = true;
    try {
      const key = `ck_purchase_${token}`;
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, '1');
    } catch {
      /* ignore */
    }
    // compra internacional: valor e moeda que o comprador pagou (US$/€), os mesmos enviados à PayTracking
    const fxp = order.intl && order.intl.currency !== 'brl' && order.intl.total > 0 ? order.intl : null;
    const brlSum = order.items.reduce((n, i) => n + i.price_cents, 0) || 1;
    // o que a Stripe cobrou (mesma conta do servidor): pega qualquer moeda, inclusive a local do cliente
    const paid = order.paid && order.paid.value > 0 ? order.paid : null;
    const itemPrice = (cents: number) => (paid ? Math.round((cents / brlSum) * paid.value * 1000) / 1000 : (fxp ? Math.round((cents / brlSum) * fxp.total) : cents) / 100);
    pixel('Purchase', { value: paid ? paid.value : (fxp ? fxp.total : order.total_cents) / 100, currency: paid ? paid.currency : fxp ? fxp.currency.toUpperCase() : 'BRL', content_type: 'product', content_ids: order.content_ids ?? [], num_items: order.items.length, contents: order.items.map((i, idx) => ({ id: order.content_ids?.[idx] ?? i.name, quantity: 1, item_price: itemPrice(i.price_cents) })), ...(order.content_category ? { content_category: order.content_category, audio_id: order.audio_id ?? undefined } : {}) }, order.purchase_event_id ?? undefined);
  }, [order?.status, order?.total_cents, order?.purchase_event_id, token]);

  async function copy() {
    if (!order?.pix_code) return;
    try {
      await navigator.clipboard.writeText(order.pix_code);
    } catch {
      const ta = Object.assign(document.createElement('textarea'), { value: order.pix_code });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 6000);
    if (order.checkout) track(order.checkout.slug, 'pix_copied');
  }

  // Pix vencido, substituído ou que falhou (ex.: cliente veio do e-mail de recuperação horas depois):
  // gera o Pix novo sozinho ao abrir, sem a pessoa precisar tocar em "Gerar novo Pix". Só 1 vez por página.
  const autoRenewed = useRef(false);
  const needsNewPix =
    !!order &&
    order.payment_method !== 'card' &&
    (order.status === 'expired' || order.status === 'canceled' || order.status === 'failed' || (order.status === 'pending' && !!order.expires_at && new Date(order.expires_at).getTime() <= now));
  useEffect(() => {
    if (!needsNewPix || autoRenewed.current || renew.isPending) return;
    autoRenewed.current = true;
    renew.mutate();
  }, [needsNewPix]); // eslint-disable-line react-hooks/exhaustive-deps

  if (isLoading || (needsNewPix && renew.isPending))
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#f4f5f7] text-sm text-zinc-600">
        <span className="h-8 w-8 animate-spin rounded-full border-[3px] border-zinc-300 border-t-zinc-800" />
        {renew.isPending && 'Gerando seu Pix…'}
      </div>
    );
  if (error || !order) return <div className="flex min-h-screen items-center justify-center p-6 text-center text-zinc-600">Pedido não encontrado.</div>;

  const theme = order.checkout?.theme ?? {};
  const expiresAt = order.expires_at ? new Date(order.expires_at).getTime() : null;
  const createdAt = new Date(order.created_at).getTime();
  const left = expiresAt ? Math.max(0, Math.floor((expiresAt - now) / 1000)) : null;
  const totalWindow = expiresAt ? Math.max(1, (expiresAt - createdAt) / 1000) : 1;
  const expired = order.status === 'expired' || (order.status === 'pending' && left === 0);
  const firstName = order.customer?.name.split(' ')[0];
  // produto internacional: página no idioma do comprador; pago pela Stripe: valores na moeda cobrada
  // idioma: o escolhido no checkout (gravado no pedido) ou o do navegador
  const lang: Lang = order.checkout?.international ? (order.intl?.lang ?? detectLang()) : 'pt';
  const foreign = lang !== 'pt';
  const tr = dict[lang];
  const fx = order.intl ?? null;
  const money = fx ? moneyFormatter(lang, fx.currency) : brl;
  // valores na moeda do pedido (Stripe) ou em reais
  const lines = fx ? fx.lines : order.items.map((it) => ({ name: it.name, cents: it.price_cents }));
  const discountShown = fx ? fx.discount : order.discount_cents;
  const totalShown = fx ? fx.total : order.total_cents;
  if (foreign) document.documentElement.lang = locales[lang];

  const summary = (
    <section className="ck-card mt-5 p-5 text-sm">
      <div className="mb-3 flex items-center justify-between">
        <p className="font-semibold">{tr.orderId}: {productCode(order.number)}</p>
        <p className="text-xs text-ck-muted">{new Date(order.created_at).toLocaleString(locales[lang], { dateStyle: 'short', timeStyle: 'short' })}</p>
      </div>
      <div className="space-y-2">
        {lines.map((it, i) => (
          <div key={i} className="flex justify-between gap-3">
            <span className="text-ck-muted">{it.name}</span>
            <span className="shrink-0 tabular-nums">{money(it.cents)}</span>
          </div>
        ))}
        {discountShown > 0 && (
          <div className="flex justify-between font-medium text-emerald-600"><span>{tr.discount}</span><span className="tabular-nums">−{money(discountShown)}</span></div>
        )}
        <div className="flex justify-between border-t border-ck-border pt-2.5 text-base font-bold"><span>{tr.total}</span><span className="tabular-nums">{money(totalShown)}</span></div>
      </div>
    </section>
  );

  if (order.status === 'paid')
    return (
      <Shell theme={theme} lang={lang}>
        <Confetti />
        {offerSlug && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm">
            <div className="animate-pop w-full max-w-sm rounded-3xl bg-white p-7 text-center text-zinc-900 shadow-2xl">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-500 shadow-lg shadow-emerald-500/30"><Check className="h-8 w-8 text-white" strokeWidth={3} /></div>
              <h2 className="mt-4 text-xl font-bold">Pagamento aprovado!</h2>
              <p className="mt-1.5 text-sm text-zinc-600">Seu acesso já está garantido. Antes de entrar, liberamos um presente para você…</p>
              <span className="mx-auto mt-5 block h-6 w-6 animate-spin rounded-full border-[3px] border-zinc-200 border-t-emerald-500" />
            </div>
          </div>
        )}
        {order.upsell && !upsellClosed && !order.upsell.page_slug && (
          <UpsellPopup offer={order.upsell} lang={lang} busy={upsell.isPending} error={upsell.isError ? (upsell.error as Error).message : null} onAccept={() => upsell.mutate()} onDecline={declineUpsell} />
        )}
        <Steps current={3} labels={tr.steps} />
        <section className="ck-card overflow-hidden text-center">
          <div className="relative bg-gradient-to-b from-emerald-500/10 to-transparent px-6 pb-6 pt-10">
            <div className="animate-pop mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500 shadow-xl shadow-emerald-500/30">
              <Check className="h-10 w-10 text-white" strokeWidth={3} />
            </div>
            <h1 className="mt-5 text-[26px] font-bold tracking-tight">{tr.approved}</h1>
            <p className="mx-auto mt-2 max-w-md text-ck-muted">
              {tr.thanks(firstName ?? '')} <b className="text-ck-text [overflow-wrap:anywhere]">{order.customer?.email}</b>.
            </p>
            {order.subscription?.paid_until && (
              <p className="mx-auto mt-3 flex max-w-md items-center justify-center gap-1.5 text-[13px] font-medium text-ck-muted">
                <Repeat className="h-4 w-4 text-brand" />
                Assinatura ativa até {new Date(order.subscription.paid_until).toLocaleDateString('pt-BR')}
                {order.subscription.authorized ? ' · renova sozinha no Pix Automático' : ''}
              </p>
            )}
          </div>
          <div className="space-y-3 px-5 pb-6 text-left sm:px-8">
            {order.delivery.map((d, i) => (
              <div key={i} className="flex flex-col gap-3 rounded-[calc(var(--ck-r)*.8)] border border-ck-border bg-ck-surface-2 p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{d.name}</p>
                  {d.note && <p className="mt-1 whitespace-pre-line break-words text-sm text-ck-muted"><NoteText text={d.note} /></p>}
                  {!d.url && <p className="mt-1 text-sm text-ck-muted">{tr.accessByEmail}</p>}
                </div>
                {d.url && (
                  <a href={d.url} target="_blank" rel="noopener noreferrer" className="ck-cta inline-flex h-11 shrink-0 items-center justify-center gap-2 px-5 text-sm font-bold">
                    {d.url.includes('/membros/entrar') ? tr.enterMembers : tr.accessNow} <ExternalLink className="h-4 w-4" />
                  </a>
                )}
              </div>
            ))}
            <p className="flex items-center justify-center gap-1.5 pt-2 text-xs text-ck-muted"><Mail className="h-3.5 w-3.5" /> {tr.checkSpam}</p>
          </div>
        </section>
        {summary}
      </Shell>
    );

  if (expired)
    return (
      <Shell theme={theme}>
        <section className="ck-card p-8 text-center">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-500/10 text-amber-500"><Clock className="h-8 w-8" /></div>
          <h1 className="mt-4 text-xl font-bold">Este Pix expirou</h1>
          <p className="mt-2 text-ck-muted">Sem problemas: seu pedido continua salvo, com o mesmo valor. Gere um novo código em um toque, sem preencher nada.</p>
          <button type="button" disabled={renew.isPending} onClick={() => renew.mutate()} className="ck-cta mt-6 inline-flex h-12 items-center justify-center gap-2 px-8 font-bold disabled:opacity-70">
            {renew.isPending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />} {renew.isPending ? 'Gerando seu Pix…' : 'Gerar novo Pix'}
          </button>
          {renew.isError && <p className="mt-3 text-sm text-red-500">{renew.error instanceof Error ? renew.error.message : 'Não foi possível gerar agora. Tente de novo.'}</p>}
        </section>
        {summary}
      </Shell>
    );

  // Pix que falhou ao gerar (gateway fora do ar): o pedido continua salvo, gera de novo em um toque
  if (order.status === 'failed' && order.payment_method !== 'card')
    return (
      <Shell theme={theme}>
        <section className="ck-card p-8 text-center">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-brand/10 text-brand"><QrCode className="h-8 w-8" /></div>
          <h1 className="mt-4 text-xl font-bold">Seu pedido está salvo</h1>
          <p className="mt-2 text-ck-muted">Tivemos uma instabilidade ao gerar o seu Pix. Toque abaixo para gerar o código agora, com o mesmo valor e sem preencher nada.</p>
          <button type="button" disabled={renew.isPending} onClick={() => renew.mutate()} className="ck-cta mt-6 inline-flex h-12 items-center justify-center gap-2 px-8 font-bold disabled:opacity-70">
            {renew.isPending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />} {renew.isPending ? 'Gerando seu Pix…' : 'Gerar meu Pix'}
          </button>
          {renew.isError && <p className="mt-3 text-sm text-red-500">{renew.error instanceof Error ? renew.error.message : 'Não foi possível gerar agora. Tente de novo.'}</p>}
        </section>
        {summary}
      </Shell>
    );

  if (order.status !== 'pending')
    return (
      <Shell theme={theme} lang={lang}>
        <section className="ck-card p-8 text-center">
          <h1 className="text-xl font-bold">{order.status === 'canceled' ? 'Seu Pix foi atualizado' : order.payment_method === 'card' && order.status === 'failed' ? tr.notApproved : tr.unavailable}</h1>
          <p className="mt-2 text-ck-muted">{order.status === 'canceled' ? 'Este código foi substituído por um mais novo. Toque abaixo para abrir o Pix atual.' : order.payment_method === 'card' && order.status === 'failed' ? (foreign ? tr.notApprovedText : 'O banco não aprovou o cartão. Tente outro cartão ou pague com Pix.') : tr.unavailableText}</p>
          {order.status === 'canceled' && (
            <button type="button" disabled={renew.isPending} onClick={() => renew.mutate()} className="ck-cta mt-6 inline-flex h-12 items-center justify-center gap-2 px-8 font-bold disabled:opacity-70">
              {renew.isPending ? <RefreshCw className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />} Abrir meu Pix
            </button>
          )}
          {order.checkout && order.status !== 'canceled' && <Link to={checkoutPath(order.checkout.slug)} className="ck-cta mt-6 inline-flex h-12 items-center justify-center px-8 font-bold">{tr.backToCheckout}</Link>}
        </section>
      </Shell>
    );

  // Cronômetro visual de 15 min que reinicia sozinho; o Pix continua válido até a validade real (padrão 2 h)
  const CYCLE = 15 * 60;
  const elapsed = Math.max(0, Math.floor((now - createdAt) / 1000));
  const shown = left !== null ? Math.min(left, CYCLE - (elapsed % CYCLE)) : CYCLE;
  const mm = String(Math.floor(shown / 60)).padStart(2, '0');
  const ss = String(shown % 60).padStart(2, '0');
  const clock = `${mm}:${ss}`;
  const guarantee = (theme as any)?.guaranteeDays ?? 7;
  const storeName = order.store?.name;
  const pctLeft = Math.min(100, (shown / CYCLE) * 100);
  // o que a pessoa está comprando (foto + nome do principal e quantos adicionais)
  const mainItem = order.items.find((i) => i.kind === 'main') ?? order.items[0];
  const extras = order.items.length - 1;
  const wa = order.store?.supportWhatsapp ? `https://wa.me/${order.store.supportWhatsapp.length <= 11 ? '55' : ''}${order.store.supportWhatsapp}?text=${encodeURIComponent(`Olá! Estou com dúvida para pagar o Pix do pedido ${productCode(order.number)}.`)}` : null;

  // cartão pendente: o cliente paga na página segura do gateway; aqui a tela atualiza sozinha quando aprovar
  if (order.payment_method === 'card' && order.status === 'pending')
    return (
      <Shell theme={theme} lang={lang}>
        <Steps current={2} labels={tr.steps} />
        <section className="ck-card overflow-hidden text-center">
          <div className="p-6 sm:p-8">
            <span className="inline-flex items-center gap-2 rounded-full bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-600">
              <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-500 opacity-75" /><span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" /></span>
              {tr.waitingCard}
            </span>
            <p className="mt-3 text-sm text-ck-muted">{tr.amountDue}</p>
            <p className="text-[34px] font-bold leading-tight tracking-tight tabular-nums">{money(totalShown)}</p>
            {storeName && <p className="mt-1 text-xs text-ck-muted">{tr.paymentTo} <b className="text-ck-text">{storeName}</b>{order.store?.document ? ` · ${order.store.document}` : ''}</p>}
            {order.card_url ? (
              <a href={order.card_url} className="ck-cta mx-auto mt-6 flex h-[56px] max-w-sm items-center justify-center gap-2 text-[16px] font-bold">
                <Lock className="h-[18px] w-[18px]" /> {tr.payCard}
              </a>
            ) : (
              <p className="mt-6 flex items-center justify-center gap-2 text-sm font-medium text-ck-muted"><span className="h-4 w-4 animate-spin rounded-full border-2 border-brand border-t-transparent" /> {tr.confirming}</p>
            )}
            <p className="mx-auto mt-4 flex max-w-sm items-start justify-center gap-2 text-[13px] text-ck-muted">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" /> {tr.cardSecure}
            </p>
            {/* Stripe: o link de pagamento vence; voltar ao checkout gera um novo */}
            {order.intl && order.checkout && (
              <p className="mx-auto mt-3 max-w-sm text-[12px] text-ck-muted">
                {tr.tryAgain} <Link to={checkoutPath(order.checkout.slug)} className="font-semibold text-brand underline underline-offset-2">{tr.backToCheckout}</Link>
              </p>
            )}
          </div>
        </section>
        {summary}
      </Shell>
    );

  return (
    <Shell theme={theme}>
      <Steps current={2} />
      <section className="ck-card overflow-hidden">
        <div className="border-b border-ck-border p-5 text-center sm:p-7">
          <span className="inline-flex items-center gap-2 rounded-full bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-600">
            <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-500 opacity-75" /><span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" /></span>
            Aguardando pagamento
          </span>
          {mainItem && (
            <div className="mx-auto mt-4 flex max-w-sm items-center gap-3 rounded-[calc(var(--ck-r)*.7)] border border-ck-border bg-ck-surface-2 p-2.5 text-left">
              {mainItem.image ? (
                <img {...thumbProps(mainItem.image, 56)} alt="" className="h-12 w-12 shrink-0 rounded-lg bg-[#fff] object-contain" />
              ) : (
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand"><Gift className="h-5 w-5" /></span>
              )}
              <div className="min-w-0">
                <p className="text-[11px] font-medium uppercase tracking-wide text-ck-muted">Você está comprando</p>
                <p className="truncate text-sm font-semibold text-ck-text">{mainItem.name}</p>
                {extras > 0 && <p className="text-xs text-ck-muted">+ {extras} {extras === 1 ? 'item adicional' : 'itens adicionais'}</p>}
              </div>
            </div>
          )}
          <p className="mt-3 text-sm text-ck-muted">Valor a pagar</p>
          <p className="text-[34px] font-bold leading-tight tracking-tight tabular-nums">{brl(order.total_cents)}</p>
          {storeName && (
            <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-ck-muted">
              No app do banco, o recebedor aparece como <b className="text-ck-text">{storeName}</b>{order.store?.document ? ` (${order.store.document})` : ''}. É a nossa empresa, pode pagar tranquilo.
            </p>
          )}
          {order.subscription && (
            <p className="mx-auto mt-3 flex max-w-md items-start gap-2 rounded-[calc(var(--ck-r)*.6)] bg-brand/[.07] px-3 py-2.5 text-left text-[13px] leading-snug text-ck-text">
              <Repeat className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              <span>
                Inclui a assinatura de <b>{order.subscription.names.join(' + ')}</b>: {brl(order.subscription.monthly_cents)}/mês.{' '}
                {order.subscription.auto ? 'Ao pagar, o app do banco também pede para autorizar o Pix Automático. Confirme para renovar sozinho todo mês; cancele quando quiser no próprio app.' : 'Todo mês você recebe o link para renovar pelo Pix.'}
              </span>
            </p>
          )}
          {left !== null && (
            <div className="mx-auto mt-4 max-w-xs">
              <div className="flex items-center justify-between text-xs text-ck-muted">
                <span className="flex items-center gap-1"><Clock className="h-3.5 w-3.5" /> Pague em</span>
                <span className={cn('font-mono text-sm font-bold tabular-nums', shown < 120 ? 'text-red-500' : 'text-ck-text')}>{clock}</span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ck-surface-2">
                <div className={cn('h-full rounded-full transition-[width] duration-1000 ease-linear', shown < 120 ? 'bg-red-500' : 'bg-brand')} style={{ width: `${pctLeft}%` }} />
              </div>
            </div>
          )}
        </div>

        <div className="grid gap-6 p-5 sm:p-7 md:grid-cols-[1fr_auto] md:items-start">
          <div className="space-y-4">
            <div>
              <p className="mb-2 flex items-center gap-2 text-sm font-semibold"><PixIcon className="h-4 w-4" /> Pix Copia e Cola</p>
              {/* código Pix inteiro (sem "…"): passa confiança de que é um código de verdade */}
              <button type="button" onClick={copy} title="Copiar código Pix" className="w-full break-all rounded-[calc(var(--ck-r)*.7)] border border-dashed border-ck-border bg-ck-surface-2 p-3 text-left font-mono text-[12px] leading-relaxed text-ck-muted max-h-36 overflow-y-auto">{order.pix_code}</button>
            </div>
            <button onClick={copy} className={cn('ck-cta flex h-14 w-full items-center justify-center gap-2.5 text-base font-bold', copied && 'bg-emerald-600! text-white!')}>
              {copied ? <><CopyCheck className="h-5 w-5" /> Copiado! Agora abra o app do banco</> : <><Copy className="h-5 w-5" /> Copiar código Pix</>}
            </button>
            {copied && <p className="-mt-2 text-center text-xs font-medium text-emerald-600">No app, entre em Pix → “Pix Copia e Cola” e cole o código.</p>}
            {/* celular: botão do QR Code logo abaixo do "Copiar" (no computador o QR já fica aberto ao lado) */}
            {order.pix_qr_image && (
              <button type="button" onClick={() => setShowQr((v) => !v)} aria-expanded={showQr} className="flex h-12 w-full items-center justify-center gap-2 rounded-[calc(var(--ck-r)*.8)] border-2 border-brand bg-ck-surface text-[15px] font-bold text-brand transition active:scale-[.99] md:hidden">
                <QrCode className="h-5 w-5" /> {showQr ? 'Esconder QR Code' : 'Pagar por QR Code'} <ChevronDown className={cn('h-4 w-4 transition', showQr && 'rotate-180')} />
              </button>
            )}
            {order.pix_qr_image && showQr && (
              <div className="flex flex-col items-center md:hidden">
                <div className="rounded-2xl bg-white p-3 shadow-sm ring-1 ring-black/5"><img src={order.pix_qr_image} alt="QR Code Pix" className="h-52 w-52" /></div>
                <p className="mt-2 text-center text-xs text-ck-muted">Escaneie com a câmera do app do banco em outro aparelho</p>
              </div>
            )}
            {order.customer?.email && (
              <p className="flex items-start gap-2 text-[13px] text-ck-muted">
                <Mail className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                <span>O acesso chega em <b className="text-ck-text [overflow-wrap:anywhere]">{order.customer.email}</b>{order.customer.phone ? ' e no seu WhatsApp' : ''} assim que o Pix for confirmado.</span>
              </p>
            )}
            {/* passo a passo em 1 linha (antes eram 3 blocos): quem paga Pix já conhece o caminho */}
            {!copied && <p className="text-center text-xs text-ck-muted">No app do banco: <b className="text-ck-text">Pix → Pix Copia e Cola</b> → cole o código e confirme.</p>}
          </div>

          {order.pix_qr_image && (
            <div className="hidden flex-col items-center md:flex md:border-l md:border-ck-border md:pl-6">
              <p className="mb-3 flex items-center gap-2 text-sm font-semibold"><QrCode className="h-4 w-4 text-brand" /> Ou escaneie</p>
              <div className="relative rounded-2xl bg-white p-3 shadow-sm ring-1 ring-black/5">
                {(['left-0 top-0 border-l-[3px] border-t-[3px] rounded-tl-xl', 'right-0 top-0 border-r-[3px] border-t-[3px] rounded-tr-xl', 'left-0 bottom-0 border-l-[3px] border-b-[3px] rounded-bl-xl', 'right-0 bottom-0 border-r-[3px] border-b-[3px] rounded-br-xl'] as const).map((c) => (
                  <span key={c} className={cn('absolute h-6 w-6 border-brand', c)} />
                ))}
                <img src={order.pix_qr_image} alt="QR Code Pix" className="h-48 w-48 sm:h-52 sm:w-52" />
              </div>
              <p className="mt-2 text-center text-xs text-ck-muted">Use a câmera do app do banco</p>
            </div>
          )}
        </div>

        <div className="flex flex-col items-center gap-3 border-t border-ck-border bg-ck-surface-2 px-5 py-4 sm:flex-row sm:justify-between sm:px-7">
          <p className="flex items-center gap-2 text-xs text-ck-muted">
            <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" /></span>
            Verificando o pagamento automaticamente. Pode deixar esta página aberta.
          </p>
          <button onClick={() => refresh.mutate()} disabled={refresh.isPending} className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-ck-border bg-ck-surface px-4 py-2 text-sm font-semibold transition hover:border-brand hover:text-brand disabled:opacity-60">
            <RefreshCw className={cn('h-4 w-4', refresh.isPending && 'animate-spin')} /> Já paguei
          </button>
        </div>
        {wa && (
          <a href={wa} target="_blank" rel="noopener noreferrer" className="flex items-center justify-center gap-2 border-t border-ck-border px-5 py-3 text-sm text-ck-muted transition hover:text-brand">
            <MessageCircle className="h-4 w-4 text-emerald-600" /> Dúvida para pagar? <b className="text-ck-text">Fale com a gente no WhatsApp</b>
          </a>
        )}
      </section>

      {/* dúvidas recolhidas em 1 linha: só abre quem precisa (a página fica curta no celular) */}
      <details className="group/faq ck-card text-sm">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-4 font-semibold sm:px-6">
          Dúvidas para pagar?
          <ChevronDown className="h-4 w-4 text-ck-muted transition group-open/faq:rotate-180" />
        </summary>
        <div className="divide-y divide-ck-border border-t border-ck-border">
          {[
            ['É seguro pagar por Pix?', `Sim. O Pix é o sistema de pagamentos do Banco Central e o valor sai direto do app do seu banco. Antes de confirmar, o app mostra o nome de quem recebe${storeName ? ` (${storeName})` : ''} e o valor de ${brl(order.total_cents)}.`],
            ['Quanto tempo leva para liberar?', 'Normalmente segundos. Esta página atualiza sozinha e você também recebe o acesso no e-mail (confira o spam e a aba Promoções).'],
            ['Paguei e ainda não liberou. E agora?', 'Toque em “Já paguei” acima para conferir na hora. Se ainda assim não aparecer em alguns minutos, fale com a gente com o comprovante, que resolvemos.'],
            ['Posso pagar pelo computador?', 'Sim: abra o app do banco no celular e escaneie o QR Code desta página.'],
            ['E se eu não gostar?', guarantee > 0 ? `Você tem ${guarantee} dias de garantia: se não gostar, devolvemos 100% do valor.` : 'Fale com a gente pelo e-mail de suporte.'],
          ].map(([q, a]) => (
            <details key={q} className="group px-5 py-3 sm:px-6">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 font-medium">
                {q}
                <span className="text-lg leading-none text-ck-muted transition group-open:rotate-45">+</span>
              </summary>
              <p className="mt-2 text-[13px] leading-relaxed text-ck-muted">{a}</p>
            </details>
          ))}
          {/* e-mail "não responda" não serve de suporte: só mostra um contato de verdade */}
          {order.store?.supportEmail && !/^no-?reply@/i.test(order.store.supportEmail) && (
            <p className="flex flex-wrap items-center gap-1.5 px-5 py-3 text-xs text-ck-muted sm:px-6"><Mail className="h-3.5 w-3.5" /> Suporte: <a href={`mailto:${order.store.supportEmail}`} className="font-medium text-brand hover:underline">{order.store.supportEmail}</a></p>
          )}
        </div>
      </details>
    </Shell>
  );
}
