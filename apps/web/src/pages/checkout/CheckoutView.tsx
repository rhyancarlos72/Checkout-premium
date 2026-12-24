import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, BadgeCheck, Check, ChevronDown, Clock, CreditCard, Gift, Globe, Lock, Mail, Megaphone, Phone, Plus, Repeat, ShieldCheck, Star, Tag, User, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useForm, type UseFormRegisterReturn } from 'react-hook-form';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { cn } from '@/components/ui';
import { ApiError, publicApi } from '@/lib/api';
import { imageDims } from '@/lib/image';
import { brl, contrastText, digits, maskDocument, maskPhone, nationalPhone, productCode } from '@/lib/format';
import { DIAL_COUNTRIES, defaultDialCountry, fullPhone, splitPhone } from './phoneCountries';
import { thumbProps } from '@/lib/img';
import { collectTracking, ensureMetaCookies, initMetaPixel, pixel, sessionId, setPixelUser, track, visitorCountry, visitorExternalId } from '@/lib/tracking';
import { themeDefaults, themeStyle, usePrefersDark, type PublicCheckout } from './theme';
import { ExitOffer } from './ExitOffer';
import { useStripeCard } from './stripeElements';
import { CountryPicker, langOfCountry } from './CountryPicker';
import { availableCurrencies, currencyOfCountry, detectCurrency, detectLang, dict, locales, moneyFormatter, saveCur, saveLang, toForeign, type Cur, type Lang } from './i18n';
import { emptyCard, EfiCardFields, submitThreeDS, tokenizeEfiCard, validateCard, type EfiCardData } from './EfiCard';

function makeSchema(fields: PublicCheckout['fields'], card = false, intl = false, tr = dict.pt) {
  return z.object({
    name: z
      .string()
      .trim()
      .min(3, tr.errName)
      .refine((v) => v.split(/\s+/).length >= 2, tr.errSurname),
    email: z.string().trim().toLowerCase().email(tr.errEmail),
    // internacional (Stripe): telefone OPCIONAL com o país escolhido ao lado; se preencher, precisa ter pelo menos 6 dígitos
    phone:
      fields.phone && !intl
        ? z.string().refine((v) => digits(v).length >= 10, 'Informe o celular com DDD')
        : z.string().optional().refine((v) => !v || (digits(v).length >= 6 && digits(v).length <= 14), tr.errPhoneIntl),
    // CPF só é pedido no cartão e na assinatura mensal (exigência do gateway/Banco Central); no Pix comum o checkout continua igual
    document: card ? z.string().refine((v) => [11, 14].includes(digits(v ?? '').length), 'Informe seu CPF') : z.string().optional(),
  });
}
type FormValues = z.infer<ReturnType<typeof makeSchema>>;

// ------------------------------------------------------------------ peças

/** Logo oficial do Pix (marca do Banco Central), cor #32BCAD. */
export function PixIcon({ className, color = '#32BCAD' }: { className?: string; color?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} role="img" aria-label="Pix">
      <path
        fill={color}
        d="M5.283 18.36a3.505 3.505 0 0 0 2.493-1.032l3.6-3.6a.684.684 0 0 1 .946 0l3.613 3.613a3.504 3.504 0 0 0 2.493 1.032h.71l-4.56 4.56a3.647 3.647 0 0 1-5.156 0L4.85 18.36ZM18.428 5.627a3.505 3.505 0 0 0-2.493 1.032l-3.613 3.614a.67.67 0 0 1-.946 0l-3.6-3.6A3.505 3.505 0 0 0 5.283 5.64h-.434l4.573-4.572a3.646 3.646 0 0 1 5.156 0l4.559 4.559ZM1.068 9.422 3.79 6.699h1.492a2.483 2.483 0 0 1 1.744.722l3.6 3.6a1.73 1.73 0 0 0 2.443 0l3.614-3.613a2.482 2.482 0 0 1 1.744-.723h1.767l2.737 2.737a3.646 3.646 0 0 1 0 5.156l-2.736 2.736h-1.768a2.482 2.482 0 0 1-1.744-.722l-3.613-3.613a1.77 1.77 0 0 0-2.444 0l-3.6 3.6a2.483 2.483 0 0 1-1.744.722H3.791l-2.723-2.723a3.646 3.646 0 0 1 0-5.156"
      />
    </svg>
  );
}

/** Logo Pix + palavra "pix" (como nos apps dos bancos). */
export function PixLogo({ className }: { className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-bold lowercase tracking-tight text-[#32BCAD]', className)}>
      <PixIcon className="h-[1.15em] w-[1.15em]" /> pix
    </span>
  );
}

/** Roda `fn` depois do evento load, com o navegador ocioso (e `delay` ms). Devolve um cancelador. */
function afterLoadIdle(fn: () => void, delay: number) {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = setTimeout(() => {
      if (cancelled) return;
      const ric = (window as any).requestIdleCallback as ((cb: () => void, o?: { timeout: number }) => number) | undefined;
      ric ? ric(() => !cancelled && fn(), { timeout: 3000 }) : fn();
    }, delay);
  };
  if (document.readyState === 'complete') run();
  else window.addEventListener('load', run, { once: true });
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
    window.removeEventListener('load', run);
  };
}

const validHex = (v?: string | null) => !!v && /^#[0-9a-f]{6}$/i.test(v);

function Countdown({ minutes, text, preview, last = 'Últimas unidades com este preço' }: { minutes: number; text?: string; preview?: boolean; last?: string }) {
  const [left, setLeft] = useState(() => {
    if (preview) return minutes * 60;
    const key = `ck_timer_${location.pathname}`;
    try {
      const saved = Number(sessionStorage.getItem(key));
      if (saved > Date.now()) return Math.round((saved - Date.now()) / 1000);
      sessionStorage.setItem(key, String(Date.now() + minutes * 60000));
    } catch {
      /* armazenamento indisponível */
    }
    return minutes * 60;
  });
  useEffect(() => setLeft(minutes * 60), [minutes, preview]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setInterval(() => setLeft((l) => Math.max(0, l - 1)), 1000);
    return () => clearInterval(t);
  }, []);
  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');
  return (
    <span className="inline-flex items-center gap-2">
      <Clock className="h-4 w-4" />
      {left > 0 ? text || 'Oferta reservada por' : last}
      {left > 0 && (
        <span className="inline-flex gap-1 font-mono font-bold tabular-nums">
          <span className="rounded bg-black/20 px-1.5 py-0.5">{mm}</span>:<span className="rounded bg-black/20 px-1.5 py-0.5">{ss}</span>
        </span>
      )}
    </span>
  );
}

function Section({ step, title, children, aside }: { step?: number; title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="ck-card overflow-hidden">
      <header className="flex items-center justify-between gap-3 border-b border-ck-border bg-ck-surface-2 px-5 py-3.5 @lg:px-6">
        <h2 className="flex items-center gap-3 text-[13px] font-bold uppercase tracking-[.06em] text-ck-text">
          {step && <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand text-[12px] font-bold text-brand-fg shadow-sm shadow-brand/30">{step}</span>}
          {title}
        </h2>
        {aside}
      </header>
      <div className="p-5 @lg:p-6">{children}</div>
    </section>
  );
}

function CkField({
  label,
  required = true,
  error,
  hint,
  valid,
  reg,
  className,
  icon,
  ...input
}: { label: string; required?: boolean; error?: string; hint?: string; valid?: boolean; reg: UseFormRegisterReturn; className?: string; icon?: ReactNode } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className={cn('block', className)}>
      <span className="mb-2 block text-[14px] font-bold text-ck-text">
        {label} {required && <span className="text-red-500">*</span>}
      </span>
      <span className="relative block">
        <input className={cn('ck-input ck-input-plain peer', icon && 'ck-input-icon')} aria-invalid={error ? true : undefined} {...reg} {...input} />
        {icon && (
          <span aria-hidden className={cn('pointer-events-none absolute left-3.5 top-1/2 flex -translate-y-1/2 text-ck-muted transition-colors peer-focus:text-brand [&>svg]:h-[18px] [&>svg]:w-[18px]', error && 'text-red-500', valid && !error && 'text-emerald-600')}>
            {icon}
          </span>
        )}
        {valid && !error && (
          <span className="animate-pop absolute right-3.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full bg-emerald-500 text-white">
            <Check className="h-3 w-3" strokeWidth={3} />
          </span>
        )}
      </span>
      {error ? <span className="mt-1.5 block text-xs font-medium text-red-500">{error}</span> : hint ? <span className="mt-1.5 block text-xs text-ck-muted">{hint}</span> : null}
    </label>
  );
}

// ------------------------------------------------------------------ view

/**
 * Checkout completo. Usa container queries (@container) — o layout responde à
 * largura do próprio checkout, então funciona igual no celular, no desktop e
 * na pré-visualização do painel.
 */
/** Selo da assinatura mensal no order bump (Pix Automático). No cartão fica indisponível. */
function SubNote({ card }: { card: boolean }) {
  return (
    <span className={cn('mt-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-bold leading-tight', card ? 'bg-ck-surface-2 text-ck-muted' : 'bg-brand/10 text-brand')}>
      <Repeat className="h-3 w-3 shrink-0" /> {card ? 'Assinatura: disponível só no Pix' : 'Assinatura mensal · cancele quando quiser'}
    </span>
  );
}

export function CheckoutView({ checkout, preview = false }: { checkout: PublicCheckout; preview?: boolean }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  // baixa a tela do Pix só DEPOIS que a página terminou de carregar (fora do caminho crítico):
  // quando a pessoa começa a preencher, ou com o navegador ocioso alguns segundos após o load
  useEffect(() => {
    if (preview) return;
    let done = false;
    const prefetch = () => {
      if (done) return;
      done = true;
      void import('./PaymentPage');
    };
    const onIntent = () => prefetch();
    document.addEventListener('focusin', onIntent, { once: true });
    document.addEventListener('pointerdown', onIntent, { once: true });
    const t = afterLoadIdle(prefetch, 5000);
    return () => (document.removeEventListener('focusin', onIntent), document.removeEventListener('pointerdown', onIntent), t());
  }, [preview]);
  const [params] = useSearchParams();
  const t = { ...themeDefaults, ...checkout.theme };
  const prefersDark = usePrefersDark();
  const [bumps, setBumps] = useState<string[]>([]);
  const [couponInput, setCouponInput] = useState('');
  const [coupon, setCoupon] = useState<{ code: string; discount: number } | null>(null);
  const [couponMsg, setCouponMsg] = useState<string | null>(null);
  const [couponOpen, setCouponOpen] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  // cartão da Efí fora do ar/lento: mostra o botão "Pagar com Pix" junto com o aviso
  const [pixFallback, setPixFallback] = useState(false);
  const [otherCard, setOtherCard] = useState(false); // cartão recusado: botão para limpar e digitar outro
  const payPixNow = useRef(false);
  const [ctaVisible, setCtaVisible] = useState(true);
  const ctaRef = useRef<HTMLButtonElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const [footerVisible, setFooterVisible] = useState(false);
  const startedRef = useRef(false);
  const eventIds = useMemo(() => ({ ic: `ic_${crypto.randomUUID()}`, api: `api_${crypto.randomUUID()}`, purchase: `purchase_${crypto.randomUUID()}` }), []);

  const cardOption = checkout.payment?.card ?? null;
  const stripeOption = checkout.payment?.stripe ?? null;
  // produto internacional (com a Stripe ligada): checkout no idioma e na moeda do comprador, com seletores no topo
  const intlOn = Boolean(checkout.international && stripeOption);
  const [lang, setLangState] = useState<Lang>(() => (intlOn ? detectLang() : 'pt'));
  const foreign = lang !== 'pt'; // português = fluxo brasileiro (Pix, cartão, R$); inglês/espanhol = só Stripe
  const tr = dict[lang];
  const fx = useMemo(() => ({ rates: stripeOption?.rates ?? {}, margin: stripeOption?.margin ?? 0 }), [stripeOption]);
  const currencies = useMemo<Cur[]>(() => (stripeOption ? availableCurrencies(fx, stripeOption.prices) : ['brl']), [stripeOption, fx]);
  const [curChoice, setCurChoice] = useState<Cur>(() => (stripeOption ? detectCurrency(stripeOption.default, currencies, visitorCountry()) : 'brl'));
  const cur: Cur = foreign ? curChoice : 'brl';
  // telefone do estrangeiro: país do código de discagem (começa pelo país do IP)
  const [dialIso, setDialIso] = useState(() => defaultDialCountry(visitorCountry(), lang, curChoice));
  // número que vai para o pedido/Pixel: estrangeiro = completo com "+país"; Brasil = DDD + número (como sempre)
  const phoneOut = (p?: string | null) => (foreign ? fullPhone(dialIso, p) : p ? nationalPhone(p) : '');
  // número gravado de compra anterior: "+34…" vira país + número; brasileiro segue com a máscara
  const fillPhone = (p: string | null | undefined) => {
    const sp = splitPhone(p ?? '', dialIso);
    if (sp) {
      setDialIso(sp.iso);
      return sp.local;
    }
    return maskPhone(p ?? '');
  };
  const money = useMemo(() => (foreign ? moneyFormatter(lang, cur) : brl), [foreign, lang, cur]);
  // preço na moeda mostrada: preço fixo do produto/bump ou conversão pela cotação (o servidor faz a mesma conta)
  const fixedKey = cur === 'usd' || cur === 'eur' ? cur : null;
  const px = (brlCents: number, fixed?: number | null) => (foreign ? (toForeign(brlCents, cur, fx, fixed) ?? brlCents) : brlCents);
  const mainShown = px(checkout.price_cents, fixedKey ? stripeOption?.prices?.[fixedKey] : null);
  const bumpShown = (b: { price_cents: number; prices?: { usd?: number | null; eur?: number | null } }) => px(b.price_cents, fixedKey ? b.prices?.[fixedKey] : null);
  // preço único (como a Hotmart): a margem de conversão já vem embutida no preço de cada produto, sem linha de taxa
  const mainList = mainShown;
  const bumpList = bumpShown;
  // preço "De" riscado: mantém a mesma porcentagem de desconto na outra moeda
  const cmpShown = (brlCompare: number, brlPrice: number, shownPrice: number) => (foreign && brlPrice > 0 ? Math.round((brlCompare * shownPrice) / brlPrice) : brlCompare);
  // order bump no idioma do comprador (traduzido no painel); sem tradução, o texto em português
  const bumpTitle = (b: { title: string; i18n?: Partial<Record<'es' | 'en', { title?: string; description?: string }>> | null }) => (lang !== 'pt' && b.i18n?.[lang]?.title) || b.title;
  const bumpDesc = (b: { description: string | null; i18n?: Partial<Record<'es' | 'en', { title?: string; description?: string }>> | null }) => (lang !== 'pt' && b.i18n?.[lang]?.description) || b.description;
  const visibleBumps = foreign ? checkout.bumps.filter((b) => !b.recurring) : checkout.bumps; // assinatura mensal é só no Pix
  // 'stripe' = cartão internacional (dólar, euro…) na página segura da Stripe
  const [method, setMethod] = useState<'pix' | 'card' | 'stripe'>(foreign ? 'stripe' : 'pix');
  /** Troca de idioma no seletor: muda a página na hora, lembra a escolha e deixa no link (recarregar mantém). */
  const changeLang = (l: Lang) => {
    setLangState(l);
    saveLang(l);
    setMethod(l === 'pt' ? 'pix' : 'stripe');
    if (l !== 'pt') setBumps((bs) => bs.filter((id) => !checkout.bumps.find((b) => b.id === id)?.recurring));
    setServerError(null);
    setCouponMsg(null);
    try {
      const u = new URL(location.href);
      u.searchParams.set('lang', l);
      history.replaceState(history.state, '', u.toString());
    } catch {
      /* sem acesso à URL: segue só com a escolha salva */
    }
  };
  const curTouched = useRef(false); // trocou a moeda no seletor nesta visita: o país do telefone não mexe mais nela
  const changeCur = (c: Cur) => {
    curTouched.current = true;
    setCurChoice(c);
    saveCur(c);
    try {
      const u = new URL(location.href);
      u.searchParams.set('moeda', c);
      history.replaceState(history.state, '', u.toString());
    } catch {
      /* idem */
    }
  };
  /** País escolhido no seletor: idioma (Brasil = Pix em português), moeda do país (sem moeda própria = dólar) e código do telefone. */
  const changeCountry = (iso: string) => {
    const l = langOfCountry(iso);
    setDialIso(iso);
    if (l !== lang) changeLang(l);
    if (l === 'pt') return;
    const c = currencyOfCountry(iso);
    const target: Cur | null = c && currencies.includes(c) ? c : currencies.includes('usd') ? 'usd' : null;
    if (target) changeCur(target);
  };
  const byCard = method !== 'pix'; // cartão (nacional ou internacional): assinatura mensal só no Pix
  // cartão Efí (checkout transparente): os dados ficam só no navegador e viram um token na Efí
  const efiCard = method === 'card' && cardOption?.provider === 'efi' && cardOption.efi ? cardOption.efi : null;
  const [cardData, setCardData] = useState<EfiCardData>(emptyCard);
  const [cardErrors, setCardErrors] = useState<Partial<Record<keyof EfiCardData, string>>>({});
  const [tokenizing, setTokenizing] = useState(false);
  const cardTokenRef = useRef<{ payment_token: string; tds_identifier: string; installments: number } | null>(null);
  // assinatura mensal (Pix Automático) marcada: pede CPF e só aceita Pix
  // Clube: o produto principal é a mensalidade; com Pix Automático pede CPF (autorização no banco)
  const club = checkout.club ?? null;
  const subOn = Boolean(club?.auto) || checkout.bumps.some((b) => b.recurring && bumps.includes(b.id));
  const schema = useMemo(() => makeSchema(checkout.fields, method === 'card' || subOn, method === 'stripe', tr), [checkout.fields, method, subOn, tr]);
  const { register, handleSubmit, setValue, formState, watch, reset, getFieldState, trigger, getValues } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: 'onTouched',
    defaultValues: { name: '', email: '', phone: '' },
  });

  useEffect(() => {
    if (preview) return;
    document.title = `${checkout.product.name} · ${tr.securePayment}`;
    ensureMetaCookies(); // registra fbclid/fbp já na chegada (horário do clique)
    initMetaPixel(checkout.tracking.metaPixelId, { externalId: visitorExternalId() });
    afterLoadIdle(() => track(checkout.slug, 'page_view'), 0); // estatística fora do caminho crítico
    const recover = params.get('recover');
    if (recover && /^[a-f0-9]{48}$/.test(recover)) {
      publicApi
        .get<{ customer: { name: string; email: string; phone: string | null } | null }>(`/orders/${recover}`)
        .then((o) => o.customer && reset({ name: o.customer.name, email: o.customer.email, phone: fillPhone(o.customer.phone) }))
        .catch(() => {});
    }
    // veio do e-mail da lista (?ct=código assinado): já abre com nome, e-mail e WhatsApp do contato
    const ct = params.get('ct');
    if (!recover && ct && ct.length <= 120) {
      publicApi
        .get<{ customer: { name: string; email: string; phone: string } | null }>(`/checkouts/${checkout.slug}/prefill?ct=${encodeURIComponent(ct)}`)
        .then((o) => o.customer && reset({ name: o.customer.name, email: o.customer.email, phone: fillPhone(o.customer.phone) }))
        .catch(() => {});
    }
  }, [checkout.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  // idioma da página (leitores de tela e tradutor do navegador)
  useEffect(() => {
    if (!preview && intlOn) document.documentElement.lang = locales[lang];
  }, [lang, intlOn, preview]);

  // Barra fixa no celular aparece só quando o botão principal sai da tela
  useEffect(() => {
    const el = ctaRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(([e]) => setCtaVisible(e.isIntersecting), { threshold: 0.2 });
    io.observe(el);
    const fo = footerRef.current ? new IntersectionObserver(([e]) => setFooterVisible(e.isIntersecting)) : null;
    if (fo && footerRef.current) fo.observe(footerRef.current);
    return () => (io.disconnect(), fo?.disconnect());
  }, []);

  const values = watch();
  const contentIds = checkout.product.number ? [productCode(checkout.product.number)] : [];
  // InitiateCheckout sai quando o e-mail já é válido: vai com e-mail/nome/telefone (correspondência alta).
  // Se a pessoa finalizar sem passar por aqui, dispara no envio.
  const fireInitiate = () => {
    if (preview || startedRef.current) return;
    startedRef.current = true;
    setPixelUser(checkout.tracking.metaPixelId, { email: values.email, phone: foreign ? phoneOut(values.phone) : values.phone, name: values.name, externalId: visitorExternalId() });
    track(checkout.slug, 'initiate_checkout');
    // compra internacional: valor e moeda que o comprador vê (US$/€), iguais aos enviados à PayTracking
    const intlPx = foreign && cur !== 'brl';
    pixel('InitiateCheckout', { value: (intlPx ? mainShown : checkout.price_cents) / 100, currency: intlPx ? cur.toUpperCase() : 'BRL', content_name: checkout.product.name, content_type: 'product', content_ids: contentIds, num_items: 1 }, eventIds.ic);
  };
  useEffect(() => {
    if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(values.email ?? '')) fireInitiate();
  }, [values.email]); // eslint-disable-line react-hooks/exhaustive-deps
  // checkout internacional: guarda nome + e-mail desta visita. No cartão o pedido só nasce no clique em "Pagar";
  // quem sair antes recebe 1 lembrete por e-mail (no idioma e na moeda dele) 1 hora depois.
  const leadRef = useRef(''); // último enviado
  const leadPending = useRef(''); // esperando a pessoa parar de digitar
  const leadUrl = `/api/public/checkouts/${encodeURIComponent(checkout.slug)}/lead`;
  const sendLead = (beacon = false) => {
    const body = leadPending.current;
    leadPending.current = '';
    if (!body || body === leadRef.current) return;
    leadRef.current = body;
    // saindo da página: beacon (o navegador entrega mesmo com a aba fechando)
    if (beacon && navigator.sendBeacon?.(leadUrl, new Blob([body], { type: 'application/json' }))) return;
    fetch(leadUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
  };
  useEffect(() => {
    if (preview || !foreign || cur === 'brl' || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(values.email ?? '')) return;
    leadPending.current = JSON.stringify({ session_id: sessionId(), name: (values.name ?? '').trim().slice(0, 80), email: values.email.trim(), lang, currency: cur });
    const t = setTimeout(() => sendLead(), 1000);
    return () => clearTimeout(t);
  }, [values.email, values.name, cur, lang, foreign, preview]); // eslint-disable-line react-hooks/exhaustive-deps
  // fechou a aba, trocou de app ou foi para a página do pedido antes do envio: manda na hora
  useEffect(() => {
    const flush = () => document.visibilityState === 'hidden' && sendLead(true);
    const leave = () => sendLead(true);
    document.addEventListener('visibilitychange', flush);
    window.addEventListener('pagehide', leave);
    return () => (document.removeEventListener('visibilitychange', flush), window.removeEventListener('pagehide', leave), sendLead(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const selectedBumps = checkout.bumps.filter((b) => bumps.includes(b.id));
  const subtotal = checkout.price_cents + selectedBumps.reduce((s, b) => s + b.price_cents, 0);
  const discount = coupon ? Math.min(coupon.discount, subtotal - 1) : 0;
  const total = subtotal - discount;
  // os mesmos totais na moeda mostrada (desconto do cupom = mesma porcentagem)
  const subtotalShown = mainShown + selectedBumps.reduce((s, b) => s + bumpShown(b), 0);
  const discountShown = foreign ? (discount > 0 ? Math.min(subtotalShown - 1, Math.round((subtotalShown * discount) / subtotal)) : 0) : discount;
  const totalShown = subtotalShown - discountShown;
  // Stripe transparente: campos do cartão da Stripe dentro do checkout (com a chave publicável salva)
  const stripeCard = useStripeCard({
    pk: stripeOption?.pk,
    active: method === 'stripe',
    saveCard: Boolean(stripeOption?.saveCard),
    lang,
    amount: totalShown,
    currency: cur,
    color: t.primaryColor,
    dark: t.mode === 'dark' || (t.mode === 'auto' && prefersDark),
    // Apple Pay / Google Pay: confere nome e e-mail antes de abrir a carteira (o pedido precisa deles)
    onWalletClick: (ev) => {
      setServerError(null);
      if (preview) return setServerError(tr.previewOnly);
      void trigger().then((ok) => {
        if (!ok) return document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
        ev.resolve();
      });
    },
    // carteira autorizada: mesmo caminho do cartão digitado (cria o pedido e confirma na Stripe)
    onWalletConfirm: (ev) => {
      fireInitiate();
      void payWithStripe(getValues(), ev);
    },
    // onde a pessoa trava no cartão (painel: funil do checkout); nunca vai dado do cartão
    onEvent: (type, data) => !preview && track(checkout.slug, type, data ?? {}),
    // campos da Stripe não carregaram numa moeda local (conta sem essa moeda): passa para dólar e monta de novo
    onLoadError: () => {
      if (cur === 'usd' || cur === 'eur' || cur === 'brl' || !currencies.includes('usd')) return false;
      changeCur('usd');
      return true;
    },
  });
  // pedido já criado para este cartão (cartão recusado → tenta outro sem gerar pedido novo, se nada mudou)
  const stripeOrderRef = useRef<{ key: string; token: string; clientSecret: string; order: unknown } | null>(null);
  const monthlyTotal = (club ? club.monthly_cents : 0) + selectedBumps.filter((b) => b.recurring).reduce((n, b) => n + (b.monthly_cents ?? b.price_cents), 0);

  const quote = useMutation({
    mutationFn: (p: { code: string; bump_ids: string[] }) =>
      publicApi.post<{ discount_cents: number; coupon: { code: string } | null; coupon_error: string | null }>(`/checkouts/${checkout.slug}/quote`, { bump_ids: p.bump_ids, coupon_code: p.code }),
  });

  async function applyCoupon(code = couponInput, bumpIds = bumps) {
    const c = code.trim().toUpperCase();
    if (!c) return false;
    setCouponMsg(null);
    if (preview) return (setCouponMsg('Cupons funcionam no checkout publicado.'), false);
    try {
      const r = await quote.mutateAsync({ code: c, bump_ids: bumpIds });
      if (r.coupon) {
        setCoupon({ code: r.coupon.code, discount: r.discount_cents });
        track(checkout.slug, 'coupon_applied', { code: r.coupon.code });
        return true;
      }
      setCoupon(null);
      setCouponMsg(foreign ? tr.couponInvalid : (r.coupon_error ?? 'Cupom inválido'));
    } catch (e) {
      setCouponMsg(foreign ? tr.couponInvalid : e instanceof ApiError ? e.message : 'Não foi possível validar o cupom');
    }
    return false;
  }

  function toggleBump(id: string) {
    const on = bumps.includes(id);
    if (!on && byCard && checkout.bumps.find((b) => b.id === id)?.recurring) return; // assinatura: só no Pix
    const next = on ? bumps.filter((b) => b !== id) : [...bumps, id];
    setBumps(next);
    if (!preview) track(checkout.slug, on ? 'remove_bump' : 'add_bump', { bump_id: id });
    if (coupon) applyCoupon(coupon.code, next);
  }

  const orderBody = (v: FormValues) => ({
    checkout_slug: checkout.slug,
    customer: { name: v.name, email: v.email, phone: phoneOut(v.phone) || null, document: method === 'card' || subOn ? digits(v.document ?? '') : null },
    payment_method: method,
    // Stripe: moeda e idioma escolhidos (o servidor recalcula o valor); embedded = cartão digitado aqui mesmo
    ...(method === 'stripe' ? { currency: cur, lang, ...(stripeCard.enabled ? { embedded: true, ...(stripeOption?.saveCard ? { save_card: true } : {}) } : {}) } : {}),
    ...(efiCard && cardTokenRef.current ? { card: cardTokenRef.current } : {}),
    bump_ids: bumps,
    coupon_code: coupon?.code ?? null,
    tracking: { ...collectTracking(), initiate_checkout_event_id: eventIds.ic, add_payment_info_event_id: eventIds.api, purchase_event_id: eventIds.purchase },
  });
  const submit = useMutation({
    mutationFn: (v: FormValues) => publicApi.post<{ token: string; order?: unknown }>('/orders', orderBody(v)),
    onSuccess: (r) => {
      // a resposta já traz o Pix (QR + copia e cola): a próxima tela abre sem nova consulta
      if (r.order) {
        qc.setQueryData(['order', r.token], r.order);
        const o = r.order as { customer?: { name: string; email: string; phone: string | null }; external_id?: string | null };
        setPixelUser(checkout.tracking.metaPixelId, { email: o.customer?.email, phone: o.customer?.phone, name: o.customer?.name, externalId: o.external_id });
      }
      // Pix gerado = AddPaymentInfo (mesmo event_id enviado ao servidor → a Meta deduplica)
      // valor = total cobrado (com cupom), o mesmo que o servidor envia
      const charged = (r.order as { total_cents?: number } | undefined)?.total_cents ?? total;
      const intlPx = method === 'stripe' && cur !== 'brl';
      pixel('AddPaymentInfo', { value: (intlPx ? totalShown : charged) / 100, currency: intlPx ? cur.toUpperCase() : 'BRL', content_type: 'product', content_ids: contentIds, payment_type: byCard ? 'credit_card' : 'pix' }, eventIds.api);
      navigate(`/pedido/${r.token}`);
      // cartão: segue para a página segura do gateway (o "voltar" do navegador cai na página do pedido)
      const cardUrl = (r.order as { card_url?: string | null } | undefined)?.card_url;
      if (cardUrl) window.location.assign(cardUrl);
      // cartão Efí: o banco pediu verificação (3DS) → tela do banco; ele volta para a página do pedido
      const challenge = (r.order as { tds_challenge?: { action_url: string; creq: string; threeDSSessionData: string } | null } | undefined)?.tds_challenge;
      if (challenge) submitThreeDS(challenge);
    },
    onError: (e) => {
      setPixFallback(!foreign && e instanceof ApiError && e.code === 'card_unavailable');
      setServerError(foreign ? tr.errPay : e instanceof ApiError ? e.message : byCard ? 'Não foi possível concluir o pagamento com cartão. Tente de novo ou pague com Pix.' : 'Não foi possível gerar o Pix. Tente novamente.');
    },
  });

  const onSubmit = handleSubmit(
    async (v) => {
      setServerError(null);
      setPixFallback(false);
      if (preview) return setServerError(tr.previewOnly);
      if (efiCard) {
        const ce = validateCard(cardData);
        setCardErrors(ce);
        if (Object.keys(ce).length) return;
        setTokenizing(true);
        try {
          // número/CVV vão direto do navegador para a Efí; ao servidor só chega o token
          cardTokenRef.current = { ...(await tokenizeEfiCard(cardData, v.document ?? '', total, efiCard)), installments: cardData.installments };
        } catch (e) {
          setTokenizing(false);
          return setServerError((e as Error).message);
        }
        setTokenizing(false);
      }
      fireInitiate();
      if (method === 'stripe' && stripeCard.enabled) return payWithStripe(v);
      submit.mutate(v);
    },
    () => document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
  );

  /** Stripe transparente: confere o cartão, cria o pedido e confirma na mesma tela; aprovado → página do pedido. */
  async function payWithStripe(v: FormValues, walletEvent?: unknown) {
    setTokenizing(true);
    setOtherCard(false);
    try {
      const key = JSON.stringify([v.name, v.email, bumps, coupon?.code ?? null, cur, lang, totalShown]);
      const r = await stripeCard.pay(async () => {
        if (stripeOrderRef.current?.key !== key) {
          const res = await publicApi.post<{ token: string; order?: { stripe_client_secret?: string | null } & Record<string, unknown> }>('/orders', orderBody(v));
          const secret = res.order?.stripe_client_secret;
          if (!secret) throw new Error(tr.errPay);
          stripeOrderRef.current = { key, token: res.token, clientSecret: secret, order: res.order };
        }
        const cur0 = stripeOrderRef.current!;
        // moeda/valor do pedido (se a Stripe recusou a moeda local, o servidor já refez em dólar)
        const oi = (cur0.order as { intl?: { currency?: string; total?: number } } | undefined)?.intl;
        return { clientSecret: cur0.clientSecret, returnUrl: `${location.origin}/pedido/${cur0.token}`, currency: oi?.currency, amount: oi?.total };
      }, { name: v.name, email: v.email }, walletEvent);
      // mensagem da Stripe no idioma do comprador; banco recusou: + dica de liberar compra internacional / outro cartão
      if ('error' in r) {
        if (r.kind === 'temporary') return setServerError(tr.payTemporary); // falha passageira: pagar de novo resolve
        if (r.kind === 'reenter') return setServerError(tr.payReenter); // campo do cartão limpo: digitar de novo
        setOtherCard(Boolean(r.declined)); // recusa do banco: mostra o botão "Usar outro cartão"
        return setServerError(r.declined ? `${r.error || tr.errPay} ${r.debit ? tr.debitTip : tr.declineTip}` : r.error || tr.errPay);
      }
      const done = stripeOrderRef.current!;
      const order = { ...(done.order as Record<string, unknown>), stripe_client_secret: null };
      qc.setQueryData(['order', done.token], order);
      const o = order as { customer?: { name: string; email: string; phone: string | null }; external_id?: string | null; total_cents?: number };
      setPixelUser(checkout.tracking.metaPixelId, { email: o.customer?.email, phone: o.customer?.phone, name: o.customer?.name, externalId: o.external_id });
      const paidIntl = (done.order as { intl?: { currency?: string; total?: number } } | undefined)?.intl; // moeda real do pedido (pode ter virado dólar)
      pixel('AddPaymentInfo', { value: (paidIntl?.total && paidIntl.currency !== 'brl' ? paidIntl.total : cur !== 'brl' ? totalShown : (o.total_cents ?? total)) / 100, currency: paidIntl?.currency && paidIntl.currency !== 'brl' ? paidIntl.currency.toUpperCase() : cur !== 'brl' ? cur.toUpperCase() : 'BRL', content_type: 'product', content_ids: contentIds, payment_type: 'credit_card' }, eventIds.api);
      navigate(`/pedido/${done.token}`);
    } catch (e) {
      setServerError(foreign ? tr.errPay : e instanceof ApiError ? e.message : (e as Error).message || tr.errPay);
    } finally {
      setTokenizing(false);
    }
  }

  const err = formState.errors;
  const isValid = (name: keyof FormValues) => {
    const s = getFieldState(name, formState);
    return s.isTouched && !s.invalid && Boolean(values[name]);
  };
  const banner = t.bannerUrl || t.mockupUrl;
  const compareAt = t.compareAtCents ?? 0;
  const productImage = checkout.product.image_url || t.mockupUrl;
  const busy = submit.isPending || tokenizing;
  // "Pagar com Pix agora": depois que a forma de pagamento virou Pix, gera o Pix com os dados já preenchidos
  useEffect(() => {
    if (!payPixNow.current || method !== 'pix') return;
    payPixNow.current = false;
    document.querySelector<HTMLFormElement>('#ck-form')?.requestSubmit();
  }, [method]);
  const showSticky = !ctaVisible && !footerVisible;

  // ---------- blocos reutilizados (desktop lateral / mobile empilhado)
  const summaryLines = (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        {productImage ? (
          <img {...thumbProps(productImage, 56)} alt="" width={56} height={56} decoding="async" className="h-14 w-14 shrink-0 rounded-[calc(var(--ck-r)*.6)] object-cover ring-1 ring-ck-border" />
        ) : (
          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-[calc(var(--ck-r)*.6)] bg-brand/10 text-brand"><Gift className="h-6 w-6" /></div>
        )}
        <div className="min-w-0 flex-1">
          <p className="font-medium leading-snug">{checkout.product.name}</p>
          <p className="mt-0.5 text-xs text-ck-muted">{checkout.product.number ? `ID: ${productCode(checkout.product.number)} · ` : ''}{tr.digitalAccess}</p>
        </div>
        <p className="shrink-0 font-semibold tabular-nums">{money(mainList)}{club && <span className="text-xs font-medium text-ck-muted">{tr.perMonth}</span>}</p>
      </div>
      {selectedBumps.map((b) => (
        <div key={b.id} className="animate-fade-in flex items-center justify-between gap-3 text-sm">
          <span className="flex min-w-0 items-center gap-2 text-ck-muted">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand/15 text-brand"><Zap className="h-3 w-3" /></span>
            <span className="truncate text-ck-text">{bumpTitle(b)}</span>
          </span>
          <span className="shrink-0 tabular-nums">{money(bumpList(b))}</span>
        </div>
      ))}
    </div>
  );

  const couponBlock = (
    <div className="border-t border-dashed border-ck-border pt-4">
      {coupon ? (
        <div className="flex items-center justify-between rounded-[calc(var(--ck-r)*.6)] bg-emerald-500/10 px-3 py-2.5 text-sm">
          <span className="flex items-center gap-2 font-medium text-emerald-600"><Tag className="h-4 w-4" /> {/^SAIDA-/.test(coupon.code) ? `Desconto de ${checkout.exit_offer?.percent ?? ''}% aplicado` : tr.couponApplied(coupon.code)}</span>
          <button type="button" className="rounded p-1 text-emerald-700 hover:bg-emerald-500/10" aria-label={tr.removeCoupon} onClick={() => (setCoupon(null), setCouponInput(''))}><X className="h-4 w-4" /></button>
        </div>
      ) : !couponOpen ? (
        <button type="button" onClick={() => setCouponOpen(true)} className="flex items-center gap-2 text-sm font-medium text-brand hover:underline">
          <Tag className="h-4 w-4" /> {tr.addCoupon}
        </button>
      ) : (
        <div>
          <div className="flex gap-2">
            <input
              value={couponInput}
              onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), applyCoupon())}
              placeholder={tr.couponPh}
              autoCapitalize="characters"
              className="ck-input h-11 font-medium uppercase tracking-wider"
              style={{ paddingLeft: 14, paddingRight: 14, height: 44 }}
            />
            <button type="button" onClick={() => applyCoupon()} disabled={quote.isPending} className="h-11 shrink-0 rounded-[calc(var(--ck-r)*.75)] border-[1.5px] border-ck-border px-4 text-sm font-semibold transition hover:bg-ck-surface-2 disabled:opacity-60">
              {quote.isPending ? '...' : tr.apply}
            </button>
          </div>
          {couponMsg && <p className="mt-1.5 text-xs font-medium text-red-500">{couponMsg}</p>}
        </div>
      )}
    </div>
  );

  const totals = (
    <div className="space-y-2 border-t border-ck-border pt-4 text-sm">
      <div className="flex justify-between text-ck-muted"><span>{tr.subtotal}</span><span className="tabular-nums">{money(subtotalShown)}</span></div>
      {discount > 0 && <div className="flex justify-between font-medium text-emerald-600"><span>{tr.discount}</span><span className="tabular-nums">−{money(discountShown)}</span></div>}
      <div className="flex items-end justify-between pt-1">
        <span className="font-semibold">{tr.total}</span>
        <span className="text-right">
          <span className="block font-display text-[28px] font-bold leading-none tracking-tight tabular-nums">{money(totalShown)}</span>
          <span className="mt-1 flex items-center justify-end gap-1 text-xs text-ck-muted">{foreign ? tr.payByCard : <>à vista no <PixIcon className="h-3 w-3" /> Pix</>}</span>
        </span>
      </div>
      {monthlyTotal > 0 && (
        <p className="flex items-center justify-end gap-1.5 text-right text-xs font-medium text-ck-muted">
          <Repeat className="h-3.5 w-3.5 text-brand" /> depois {money(monthlyTotal)}/mês no Pix Automático
        </p>
      )}
    </div>
  );

  const testimonials = (t.testimonials?.length ?? 0) > 0 && (
    <div className="space-y-3">
      {t.testimonials!.filter((x) => x.text).map((tm, i) => (
        <figure key={i} className="ck-card p-5 text-sm">
          <div className="mb-2 flex gap-0.5 text-amber-400">{[0, 1, 2, 3, 4].map((s) => <Star key={s} className="h-4 w-4 fill-current" />)}</div>
          <blockquote className="leading-relaxed">“{tm.text}”</blockquote>
          <figcaption className="mt-3 flex items-center gap-2.5 text-[13px] font-semibold">
            {tm.avatarUrl ? <img {...thumbProps(tm.avatarUrl, 32)} alt="" className="h-8 w-8 rounded-full object-cover" loading="lazy" /> : <span className="flex h-8 w-8 items-center justify-center rounded-full bg-brand/15 text-xs font-bold text-brand">{tm.name?.[0] ?? '★'}</span>}
            {tm.name}
            <BadgeCheck className="h-4 w-4 text-sky-500" />
          </figcaption>
        </figure>
      ))}
    </div>
  );

  const seals = t.showSeals && (
    <div className="grid grid-cols-3 gap-2 text-center text-[11px] font-medium leading-tight text-ck-muted">
      <div className="flex flex-col items-center gap-1.5 rounded-[calc(var(--ck-r)*.6)] border border-ck-border px-2 py-3"><Lock className="h-4 w-4 text-emerald-500" /> {tr.sealSsl[0]}<br />{tr.sealSsl[1]}</div>
      <div className="flex flex-col items-center gap-1.5 rounded-[calc(var(--ck-r)*.6)] border border-ck-border px-2 py-3">{foreign ? <><CreditCard className="h-4 w-4 text-brand" /> {tr.sealCard[0]}<br />{tr.sealCard[1]}</> : <><PixIcon className="h-4 w-4" /> Pix aprovado<br />na hora</>}</div>
      <div className="flex flex-col items-center gap-1.5 rounded-[calc(var(--ck-r)*.6)] border border-ck-border px-2 py-3"><ShieldCheck className="h-4 w-4 text-sky-500" /> {tr.sealData[0]}<br />{tr.sealData[1]}</div>
    </div>
  );

  return (
    <div style={themeStyle(t, prefersDark)} className={cn('@container relative bg-ck-bg font-checkout text-ck-text antialiased [overflow:clip]', preview ? 'min-h-full' : 'min-h-screen')}>
      {/* cupom de saída: só no checkout publicado, quando a pessoa tenta sair */}
      {!preview && !foreign && checkout.exit_offer && (
        <ExitOffer offer={checkout.exit_offer} slug={checkout.slug} disabled={Boolean(coupon) || submit.isPending || submit.isSuccess} onApply={(code) => applyCoupon(code)} />
      )}
      {/* Barra de anúncio / cronômetro */}
      {(t.showTimer || t.announcement) && (
        <div className={cn(!validHex(t.timerBgColor) && 'bg-brand text-brand-fg')} style={validHex(t.timerBgColor) ? { background: t.timerBgColor!, color: validHex(t.timerTextColor) ? t.timerTextColor! : contrastText(t.timerBgColor!) } : validHex(t.timerTextColor) ? { color: t.timerTextColor! } : undefined}>
          <div className="mx-auto flex min-h-10 max-w-[1120px] flex-wrap items-center justify-center gap-x-6 gap-y-1 px-4 py-2 text-center text-[13px] font-medium">
            {t.announcement && <span className="inline-flex items-center gap-2"><Megaphone className="h-4 w-4" /> {t.announcement}</span>}
            {t.showTimer && <Countdown minutes={t.timerMinutes} text={foreign ? tr.offerReserved : t.timerText} last={tr.lastUnits} preview={preview} />}
          </div>
        </div>
      )}

      {/* Cabeçalho */}
      <header className="relative z-30 border-b border-ck-border bg-ck-surface/80 backdrop-blur-md">{/* z-30: a lista de países abre por cima do banner e do resumo */}
        <div className="mx-auto flex h-16 max-w-[1120px] items-center justify-between gap-4 px-4">
          {t.logoUrl ? (
            <img src={t.logoUrl} alt="" className="h-8 w-auto max-w-[150px] object-contain" />
          ) : (
            <span className="flex items-center gap-2 text-sm font-semibold"><span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600"><Lock className="h-4 w-4" /></span> <span className={cn(intlOn && 'hidden sm:inline')}>{tr.secureCheckout}</span></span>
          )}
          <span className={cn('flex items-center text-xs font-medium text-ck-muted', intlOn ? 'min-w-0 gap-1.5' : 'shrink-0 gap-2')}>
            {intlOn ? (
              // produto internacional: um seletor de país (como na Hotmart) troca idioma, moeda e telefone juntos
              <CountryPicker
                value={foreign ? dialIso : 'BR'}
                pageLocale={locales[lang]}
                label={tr.country}
                searchLabel={tr.searchCountry}
                emptyLabel={tr.noCountry}
                suffix={foreign ? cur.toUpperCase() : undefined}
                onChange={changeCountry}
              />
            ) : foreign ? (
              <span className="flex items-center gap-1 font-semibold text-ck-text"><CreditCard className="h-4 w-4" /> {tr.intlCard}</span>
            ) : (
              <>
                <span className="hidden @sm:inline">Pagamento via</span> <PixLogo className="text-sm" />
                {cardOption && <><span className="hidden @sm:inline">ou</span><span className="flex items-center gap-1 font-semibold text-ck-text"><CreditCard className="h-4 w-4" /> Cartão</span></>}
              </>
            )}
          </span>
        </div>
      </header>

      {/* Resumo recolhível (celular) */}
      <div className="border-b border-ck-border bg-ck-surface @4xl:hidden">
        <button type="button" onClick={() => setSummaryOpen(!summaryOpen)} className="mx-auto flex w-full max-w-[1120px] items-center justify-between px-4 py-3.5 text-sm" aria-expanded={summaryOpen}>
          <span className="flex items-center gap-2 font-medium text-brand">
            <CreditCard className="h-4 w-4" /> {summaryOpen ? tr.hideSummary : tr.showSummary}
            <ChevronDown className={cn('h-4 w-4 transition', summaryOpen && 'rotate-180')} />
          </span>
          <span className="text-base font-bold tabular-nums">{money(totalShown)}</span>
        </button>
        {summaryOpen && (
          <div className="animate-fade-in mx-auto max-w-[1120px] space-y-4 px-4 pb-5">
            {summaryLines}
            {couponBlock}
            {totals}
          </div>
        )}
      </div>

      <main className="mx-auto grid max-w-[1120px] gap-5 px-4 pb-10 pt-5 @4xl:grid-cols-[minmax(0,1fr)_380px] @4xl:gap-8 @4xl:pt-10 @5xl:grid-cols-[minmax(0,1fr)_400px]">
        <form id="ck-form" noValidate onSubmit={onSubmit} className="min-w-0 space-y-5">
          {/* Banner no topo (celular) */}
          {banner && <img src={banner} {...imageDims(banner)} alt={checkout.product.name} className="h-auto w-full rounded-ck object-cover shadow-sm @4xl:hidden" fetchPriority="high" decoding="async" />}

          {/* Produto — compacto: imagem à esquerda, nome e preço ao lado */}
          <section className="ck-card overflow-hidden">
            <div className="flex items-center gap-4 p-4 @lg:gap-5 @lg:p-5">
              {productImage ? (
                <div className="flex h-[84px] w-[84px] shrink-0 items-center justify-center overflow-hidden rounded-[calc(var(--ck-r)*.6)] border border-ck-border bg-[#fff] p-1 @lg:h-24 @lg:w-24">
                  <img {...thumbProps(productImage, 96)} alt={checkout.product.name} width={96} height={96} decoding="async" className="h-full w-full object-contain" />
                </div>
              ) : (
                <div className="flex h-[84px] w-[84px] shrink-0 items-center justify-center rounded-[calc(var(--ck-r)*.6)] bg-gradient-to-br from-brand to-brand/60 text-brand-fg @lg:h-24 @lg:w-24"><Gift className="h-8 w-8" /></div>
              )}
              <div className="min-w-0 flex-1">
                <h1 className="font-display text-[19px] font-bold leading-snug tracking-tight @lg:text-[24px]">{t.headline || checkout.product.name}</h1>
                {t.producerName && (
                  <p className="mt-0.5 flex items-center gap-1 text-[12px] text-ck-muted">{tr.by} <span className="font-semibold text-ck-text">{t.producerName}</span> <BadgeCheck className="h-3.5 w-3.5 text-sky-500" /></p>
                )}
                {compareAt > checkout.price_cents && (
                  <p className="mt-1.5 flex items-center gap-2 text-[12px] text-ck-muted">
                    {tr.from} <span className="line-through">{money(cmpShown(compareAt, checkout.price_cents, mainList))}</span>
                    <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-bold text-emerald-600">-{Math.round((1 - checkout.price_cents / compareAt) * 100)}%</span>
                  </p>
                )}
                <p className={cn('flex flex-wrap items-baseline gap-x-2', compareAt > checkout.price_cents ? 'mt-0.5' : 'mt-1.5')}>
                  <span className="font-display text-[24px] font-extrabold leading-tight tracking-tight text-brand tabular-nums @lg:text-[28px]">{money(mainList)}</span>
                  <span className="text-[13px] text-ck-muted">{club ? <><b className="text-brand">/mês</b> no Pix{club.auto ? ' Automático' : ''}</> : foreign ? tr.payByCard : 'à vista no Pix'}</span>
                </p>
                {club && (
                  <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px] font-semibold text-ck-muted">
                    <Repeat className="h-3.5 w-3.5 text-brand" />
                    {club.plan && <span className="rounded-md bg-brand/10 px-1.5 py-0.5 text-brand">Plano {club.plan}</span>}
                    Assinatura mensal · cancele quando quiser
                  </p>
                )}
              </div>
            </div>
            {(t.subheadline || checkout.product.description) && (
              <p className="border-t border-ck-border px-4 py-3 text-[13px] leading-relaxed text-ck-muted @lg:px-5">{t.subheadline || checkout.product.description}</p>
            )}

            {(t.benefits?.filter(Boolean).length ?? 0) > 0 && (
              <div className="border-t border-ck-border bg-ck-surface-2/60 px-5 py-5 @lg:px-8">
                <ul className="mx-auto grid max-w-xl gap-2.5 @lg:grid-cols-2">
                  {t.benefits!.filter(Boolean).map((b, i) => (
                    <li key={i} className="flex items-start gap-2.5 text-left text-sm">
                      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand text-brand-fg"><Check className="h-3 w-3" strokeWidth={3.5} /></span>
                      <span className="leading-snug">{b}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <Section step={1} title={tr.personalData}>
            <div className="grid gap-4">
              <CkField label={tr.fullName} icon={<User strokeWidth={1.9} />} reg={register('name')} error={err.name?.message} valid={isValid('name')} autoComplete="name" placeholder={tr.fullNamePh} enterKeyHint="next" />
              <CkField label={tr.email} icon={<Mail strokeWidth={1.9} />} reg={register('email')} error={err.email?.message} valid={isValid('email')} type="email" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false} placeholder={tr.emailPh} hint={tr.emailHint} enterKeyHint="next" />
              {/* estrangeiro: telefone opcional com o país (código de discagem) ao lado */}
              {checkout.fields.phone && foreign && (
                <label className="block">
                  <span className="mb-2 block text-[14px] font-bold text-ck-text">
                    {tr.phoneIntl} <span className="font-normal text-ck-muted">({tr.phoneOptional})</span>
                  </span>
                  <span className="flex gap-2">
                    <select
                      aria-label={tr.phoneCountry}
                      data-testid="phone-dial"
                      value={dialIso}
                      onChange={(e) => {
                        setDialIso(e.target.value);
                        // escolheu Argentina no telefone e não mexeu na moeda: mostra em peso argentino
                        const c = currencyOfCountry(e.target.value);
                        if (!curTouched.current && c && currencies.includes(c)) setCurChoice(c);
                      }}
                      className="ck-input ck-input-plain !w-auto shrink-0 !pr-2"
                    >
                      {DIAL_COUNTRIES.map((c) => (
                        <option key={c.iso} value={c.iso}>
                          {c.flag} +{c.dial}
                        </option>
                      ))}
                    </select>
                    <input
                      {...register('phone')}
                      data-testid="phone-intl"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel-national"
                      placeholder="612 345 678"
                      aria-invalid={err.phone ? true : undefined}
                      className="ck-input ck-input-plain min-w-0 flex-1 !pr-4"
                    />
                  </span>
                  {err.phone?.message && <span className="mt-1.5 block text-xs font-medium text-red-500">{err.phone.message}</span>}
                </label>
              )}
              {checkout.fields.phone && !foreign && (
                <CkField
                  label="Celular (WhatsApp)"
                  icon={<Phone strokeWidth={1.9} />}
                  reg={{ ...register('phone'), onChange: async (e) => setValue('phone', maskPhone(e.target.value), { shouldValidate: formState.isSubmitted }) }}
                  error={err.phone?.message}
                  valid={isValid('phone')}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel-national"
                  placeholder="(00) 00000-0000"
                />
              )}
            </div>
          </Section>

          <Section step={2} title={tr.payment} aside={<span className="hidden items-center gap-1 text-xs text-ck-muted @sm:flex"><Lock className="h-3.5 w-3.5" /> {tr.secureEnv}</span>}>
            <div className="flex flex-wrap gap-3">
              {/* estrangeiro: Pix e cartão nacional (CPF) não servem; só a Stripe */}
              {!foreign && <button type="button" aria-pressed={method === 'pix'} onClick={() => setMethod('pix')} className={cn('flex h-[84px] w-[112px] flex-col items-center justify-center gap-2 rounded-[calc(var(--ck-r)*.8)] border-2', method === 'pix' ? 'border-brand bg-brand/[.07] shadow-[0_0_0_4px_color-mix(in_srgb,var(--brand)_10%,transparent)]' : 'border-ck-border bg-ck-surface')}>
                <PixIcon className="h-7 w-7" />
                <span className="text-[13px] font-bold text-ck-text">Pix</span>
              </button>}
              {cardOption && !foreign && (
                <button type="button" aria-pressed={method === 'card'} onClick={() => (setMethod('card'), setBumps((bs) => bs.filter((id) => !checkout.bumps.find((b) => b.id === id)?.recurring)))} className={cn('flex h-[84px] w-[112px] flex-col items-center justify-center gap-2 rounded-[calc(var(--ck-r)*.8)] border-2', method === 'card' ? 'border-brand bg-brand/[.07] shadow-[0_0_0_4px_color-mix(in_srgb,var(--brand)_10%,transparent)]' : 'border-ck-border bg-ck-surface')}>
                  <CreditCard className="h-7 w-7 text-ck-text" strokeWidth={1.7} />
                  <span className="text-[13px] font-bold text-ck-text">Cartão</span>
                </button>
              )}
              {stripeOption && (
                <button type="button" aria-pressed={method === 'stripe'} onClick={() => (setMethod('stripe'), setBumps((bs) => bs.filter((id) => !checkout.bumps.find((b) => b.id === id)?.recurring)))} className={cn('flex h-[84px] w-[112px] flex-col items-center justify-center gap-2 rounded-[calc(var(--ck-r)*.8)] border-2', method === 'stripe' ? 'border-brand bg-brand/[.07] shadow-[0_0_0_4px_color-mix(in_srgb,var(--brand)_10%,transparent)]' : 'border-ck-border bg-ck-surface')}>
                  <Globe className="h-7 w-7 text-ck-text" strokeWidth={1.7} />
                  <span className="text-[13px] font-bold leading-tight text-ck-text">{foreign ? tr.intlCard : 'Internacional'}</span>
                </button>
              )}
            </div>
            {method === 'stripe' && stripeOption && stripeCard.enabled && (
              // cartão digitado aqui mesmo, nos campos da Stripe (iframes seguros)
              <div className="mt-4">
                {stripeCard.state !== 'ready' && (
                  <p className="flex items-center gap-2 py-3 text-[13px] font-medium text-ck-muted">
                    {stripeCard.state === 'error' ? tr.cardLoadError : <><span className="h-4 w-4 animate-spin rounded-full border-2 border-brand border-t-transparent" /> {tr.cardLoading}</>}
                  </p>
                )}
                {/* Apple Pay / Google Pay: só aparece no aparelho que tem a carteira com cartão.
                    Fica escondido até a Stripe confirmar a carteira (senão mostra 2 quadros cinza "carregando"
                    que somem sozinhos no computador sem carteira e parecem checkout travado) */}
                <div ref={stripeCard.walletRef} data-testid="stripe-wallet" className={stripeCard.wallets.length ? 'mb-3' : 'invisible h-0 overflow-hidden'} />
                {stripeCard.wallets.length > 0 && (
                  <p className="mb-3 flex items-center gap-3 text-[12.5px] font-medium text-ck-muted">
                    <span className="h-px flex-1 bg-ck-border" />
                    {tr.orPayCard}
                    <span className="h-px flex-1 bg-ck-border" />
                  </p>
                )}
                <div ref={stripeCard.mountRef} data-testid="stripe-card" />
                <p className="mt-3 flex items-start gap-2 text-[12.5px] font-medium text-ck-muted">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                  {tr.intlNoteEmbedded}{cur === 'brl' ? ` ${tr.intlNoteConvert}` : ''}
                </p>
              </div>
            )}
            {method === 'stripe' && stripeOption && !stripeCard.enabled && (
              <p className="mt-4 flex items-start gap-2 text-[13px] font-medium text-ck-muted">
                <Lock className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                {tr.intlNote}{cur === 'brl' ? ` ${tr.intlNoteConvert}` : ''}
              </p>
            )}
            {method === 'card' && cardOption && (
              <div className="mt-4 space-y-3">
                <CkField
                  label="CPF do titular"
                  icon={<CreditCard strokeWidth={1.9} />}
                  reg={{ ...register('document'), onChange: async (e) => setValue('document', maskDocument(e.target.value), { shouldValidate: formState.isSubmitted }) }}
                  error={err.document?.message}
                  valid={isValid('document')}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="000.000.000-00"
                />
                {efiCard ? (
                  <>
                    <EfiCardFields value={cardData} onChange={setCardData} errors={cardErrors} totalCents={total} maxInstallments={cardOption.maxInstallments} cfg={efiCard} />
                    <p className="flex items-start gap-2 text-[13px] font-medium text-ck-muted">
                      <Lock className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                      Os dados do cartão são criptografados direto com o banco processador e não ficam salvos. Seu banco pode pedir uma confirmação.
                    </p>
                  </>
                ) : (
                  <p className="flex items-start gap-2 text-[13px] font-medium text-ck-muted">
                    <Lock className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                    {cardOption.maxInstallments > 1 ? `Em até ${cardOption.maxInstallments}x sem juros. ` : ''}Você digita o cartão numa página segura do pagamento, com verificação do seu banco.
                  </p>
                )}
              </div>
            )}
            {method === 'pix' && club && !club.auto && (
              <p className="mt-3 flex items-start gap-2 text-[13px] font-medium text-ck-muted"><Repeat className="mt-0.5 h-4 w-4 shrink-0 text-brand" /> Assinatura mensal: todo mês você recebe o link para renovar pelo Pix. Cancele quando quiser.</p>
            )}
            {method === 'pix' && subOn && (
              <div className="mt-4 space-y-2.5">
                <CkField
                  label="CPF (Pix Automático)"
                  icon={<User strokeWidth={1.9} />}
                  reg={{ ...register('document'), onChange: async (e) => setValue('document', maskDocument(e.target.value), { shouldValidate: formState.isSubmitted }) }}
                  error={err.document?.message}
                  valid={isValid('document')}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="000.000.000-00"
                />
                <p className="flex items-start gap-2 rounded-[calc(var(--ck-r)*.6)] bg-brand/[.06] px-3 py-2.5 text-[13px] font-medium leading-snug text-ck-text">
                  <Repeat className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
                  <span>Ao pagar, o app do seu banco também pede para autorizar o Pix Automático de <b>{money(monthlyTotal)}/mês</b>. É só confirmar; você cancela quando quiser no próprio app.</span>
                </p>
              </div>
            )}
            {/* celular: uma linha só (os passos completos já aparecem na página do Pix) */}
            {method === 'pix' && <>
            <p className="mt-3 flex items-center gap-2 text-[13px] font-medium text-ck-muted @4xl:hidden">
              <Zap className="h-4 w-4 shrink-0 text-brand" /> Pix gerado na hora · acesso liberado automaticamente
            </p>
            <ol className="mt-4 hidden rounded-[calc(var(--ck-r)*.8)] border border-ck-border bg-ck-surface-2 px-4 @4xl:block">
              {[
                [`Clique em “${t.buttonText || 'Finalizar compra'}”`, 'Geramos na hora o QR Code e o código Pix “copia e cola” do seu pedido.'],
                ['Pague no app do seu banco', 'Abra o app do banco, escolha Pix, escaneie o QR Code ou cole o código copiado.'],
                ['Acesso liberado automaticamente', 'A confirmação é em segundos e o produto chega no seu e-mail assim que o pagamento cair.'],
              ].map(([title, text], i) => (
                <li key={i} className={cn('flex gap-3 py-3.5', i > 0 && 'border-t border-dashed border-ck-border')}>
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand/15 text-[12px] font-bold text-brand">{i + 1}</span>
                  <div>
                    <p className="text-[14px] font-bold leading-snug">{title}</p>
                    <p className="mt-0.5 text-[13px] leading-relaxed text-ck-muted">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
            </>}
          </Section>

          {/* Order bumps: 1 aviso de urgência para a seção, o 1º em destaque e os demais compactos */}
          {visibleBumps.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-center gap-3 pt-1">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand/10 text-brand"><Gift className="h-5 w-5" /></span>
                <div className="min-w-0 flex-1">
                  <p className="font-display text-[16px] font-extrabold leading-tight tracking-tight @lg:text-[18px]">{tr.bumpsTitle}</p>
                  <p className="mt-0.5 flex items-center gap-1 text-[12px] font-bold text-[#8a5a00]"><Zap className="h-3.5 w-3.5 fill-current" /> {tr.bumpsFlash}</p>
                </div>
              </div>
              {visibleBumps.map((b, i) => {
                const on = bumps.includes(b.id);
                const off = b.compare_at_cents && b.compare_at_cents > b.price_cents ? Math.round((1 - b.price_cents / b.compare_at_cents) * 100) : 0;
                const thumb = (px: number, cls: string) =>
                  b.image_url ? (
                    <img {...thumbProps(b.image_url, px)} alt="" width={px} height={px} decoding="async" loading="lazy" className={cn('shrink-0 rounded-[calc(var(--ck-r)*.5)] object-cover shadow-sm ring-1 ring-ck-border', cls)} />
                  ) : (
                    <div className={cn('flex shrink-0 items-center justify-center rounded-[calc(var(--ck-r)*.5)] bg-[#fff1b8] text-[#7a5200]', cls)}><Gift className="h-1/2 w-1/2" /></div>
                  );
                if (i === 0)
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => toggleBump(b.id)}
                      aria-pressed={on}
                      className={cn(
                        'relative block w-full overflow-hidden rounded-ck border-2 border-dashed text-left transition-all duration-300',
                        on ? 'border-brand bg-brand/[.06] shadow-xl shadow-brand/15' : 'ck-bump-idle border-amber-300 bg-ck-surface',
                      )}
                    >
                      <div className="flex gap-3.5 p-3.5 @lg:p-4">
                        <div className="relative">
                          {thumb(88, 'h-[76px] w-[76px] @md:h-[88px] @md:w-[88px]')}
                          {off > 0 && <span className="absolute -left-1.5 -top-1.5 rounded-full bg-[#e11d48] px-1.5 py-0.5 text-[10.5px] font-extrabold leading-none text-[#fff] shadow">-{off}%</span>}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-[14.5px] font-bold leading-snug">{bumpTitle(b)}</p>
                          {bumpDesc(b) && <p className="mt-0.5 text-[12.5px] leading-snug text-ck-muted">{bumpDesc(b)}</p>}
                          <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2">
                            {b.compare_at_cents ? <span className="text-[12px] text-ck-muted line-through">{money(cmpShown(b.compare_at_cents, b.price_cents, bumpList(b)))}</span> : null}
                            <span className="text-[19px] font-extrabold leading-none tracking-tight text-brand">{money(bumpList(b))}</span>
                            {b.recurring && (b.monthly_cents ?? b.price_cents) === b.price_cents && <span className="text-[13px] font-bold text-brand">/mês</span>}
                          </div>
                          {b.recurring && (b.monthly_cents ?? b.price_cents) !== b.price_cents && <p className="mt-0.5 text-[12px] font-semibold text-brand">1º mês hoje, depois {money(b.monthly_cents!)}/mês</p>}
                          {b.recurring && <SubNote card={byCard} />}
                        </div>
                      </div>
                      <div className={cn('flex items-center gap-2.5 border-t-2 border-dashed px-3.5 py-2.5 text-[13px] font-bold transition-colors duration-300', on ? 'border-brand/30 bg-brand text-brand-fg' : 'border-amber-200 bg-[#fff9e0] text-[#5c3d00]')}>
                        {!on && <ArrowRight className="ck-nudge h-4 w-4 shrink-0" strokeWidth={3} />}
                        <span className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-md border-2 transition', on ? 'border-brand-fg bg-brand-fg text-brand' : 'border-[#c9a227] bg-[#fff]')}>
                          {on && <Check className="h-3.5 w-3.5" strokeWidth={3.5} />}
                        </span>
                        <span className="flex-1 leading-snug">{on ? (b.recurring ? 'Assinatura adicionada! Você garantiu esta oferta' : tr.bumpAdded) : b.recurring ? `Sim! Quero assinar por ${money(b.monthly_cents ?? b.price_cents)}/mês` : tr.bumpYes(money(bumpList(b)))}</span>
                      </div>
                    </button>
                  );
                // CTA largo com o quadrado de marcar: no celular ocupa a largura toda do cartão; no computador fica na linha do preço
                const cta = (cls: string) => (
                  <span
                    className={cn(
                      'min-h-11 items-center gap-2.5 rounded-[calc(var(--ck-r)*.6)] border-2 px-3 py-2 text-[14px] font-bold leading-tight transition-colors duration-200',
                      cls,
                      b.recurring && byCard ? 'border-ck-border text-ck-muted' : on ? 'border-brand bg-brand text-brand-fg' : 'border-brand bg-ck-surface text-brand group-hover:bg-brand/[.08]',
                    )}
                  >
                    <span className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-md border-2 transition', on ? 'border-brand-fg bg-brand-fg text-brand' : b.recurring && byCard ? 'border-ck-border bg-ck-surface' : 'border-brand bg-ck-surface')}>
                      {on && <Check className="h-3.5 w-3.5" strokeWidth={3.5} />}
                    </span>
                    <span className="flex-1 text-left">{b.recurring && byCard ? 'Disponível só no Pix' : on ? (b.recurring ? 'Assinatura adicionada' : tr.bumpAddedShort) : b.recurring ? 'Sim, quero assinar também' : tr.bumpYesShort}</span>
                    {!on && !(b.recurring && byCard) && <Plus className="h-4 w-4 shrink-0" strokeWidth={3} />}
                  </span>
                );
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => toggleBump(b.id)}
                    aria-pressed={on}
                    className={cn('group block w-full rounded-ck border-2 p-3 text-left transition-all duration-200', on ? 'border-brand bg-brand/[.06] shadow-md shadow-brand/10' : 'border-ck-border bg-ck-surface hover:border-amber-300')}
                  >
                    <span className="flex items-start gap-3">
                    {thumb(56, 'h-14 w-14 self-start')}
                    <span className="min-w-0 flex-1">
                      <span className="block text-[13.5px] font-bold leading-snug">{bumpTitle(b)}</span>
                      {bumpDesc(b) && <span className="mt-0.5 block text-[12px] leading-snug text-ck-muted">{bumpDesc(b)}</span>}
                      <span className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                        <span className="flex flex-wrap items-baseline gap-x-1.5">
                          {b.compare_at_cents ? <span className="text-[11.5px] text-ck-muted line-through">{money(cmpShown(b.compare_at_cents, b.price_cents, bumpList(b)))}</span> : null}
                          <span className="text-[15px] font-extrabold leading-none text-brand">+ {money(bumpList(b))}{b.recurring && (b.monthly_cents ?? b.price_cents) === b.price_cents && <span className="text-[12px] font-bold">/mês</span>}</span>
                          {off > 0 && <span className="rounded-full bg-[#ffe27a] px-1.5 py-0.5 text-[10.5px] font-extrabold leading-none text-[#6b4700]">-{off}%</span>}
                        </span>
                        {cta('hidden @lg:flex @lg:w-auto @lg:min-w-[250px]')}
                      </span>
                      {b.recurring && (b.monthly_cents ?? b.price_cents) !== b.price_cents && <span className="mt-0.5 block text-[11.5px] font-semibold text-brand">1º mês hoje, depois {money(b.monthly_cents!)}/mês</span>}
                      {b.recurring && <SubNote card={byCard} />}
                    </span>
                    </span>
                    {cta('mt-3 flex w-full @lg:hidden')}
                  </button>
                );
              })}
            </div>
          )}

          {/* Total + cupom junto ao botão (celular): os itens já estão no "Ver resumo do pedido" do topo */}
          <section className="ck-card space-y-4 p-5 @4xl:hidden">
            {selectedBumps.length > 0 && <p className="text-[13px] text-ck-muted">{checkout.product.name} + {tr.extras(selectedBumps.length)}</p>}
            <div className="[&>div:first-child]:border-t-0 [&>div:first-child]:pt-0">{couponBlock}</div>
            {totals}
          </section>

          {serverError && (
            <div className="animate-fade-in rounded-[calc(var(--ck-r)*.75)] border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm font-medium text-red-600">
              {serverError}
              {pixFallback && (
                <button
                  type="button"
                  disabled={busy}
                  // troca para Pix e já gera o Pix com os mesmos dados (o efeito abaixo envia o formulário)
                  onClick={() => {
                    setPixFallback(false);
                    setServerError(null);
                    if (method === 'pix') return document.querySelector<HTMLFormElement>('#ck-form')?.requestSubmit();
                    payPixNow.current = true;
                    setMethod('pix');
                  }}
                  className="ck-cta mt-3 flex h-12 w-full items-center justify-center gap-2 text-[15px] font-bold disabled:opacity-70"
                >
                  Pagar com Pix agora
                </button>
              )}
              {otherCard && byCard && (
                <button
                  type="button"
                  disabled={busy}
                  data-testid="other-card"
                  // limpa o campo do cartão e leva o cliente até ele
                  onClick={() => {
                    setOtherCard(false);
                    setServerError(null);
                    stripeCard.clearCard();
                    document.querySelector('[data-testid="stripe-card"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                  className="mt-3 flex h-11 w-full items-center justify-center rounded-[calc(var(--ck-r)*.75)] border border-red-500/40 bg-white text-[15px] font-bold text-red-600 disabled:opacity-70"
                >
                  {tr.useOtherCard}
                </button>
              )}
            </div>
          )}

          <div className="space-y-4">
            <button ref={ctaRef} type="submit" disabled={busy} className="ck-cta flex h-[60px] w-full items-center justify-center gap-2.5 text-[17px] font-bold disabled:opacity-70">
              {busy ? (
                <><span className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent" /> {byCard ? tr.processing : 'Gerando seu Pix…'}</>
              ) : (
                <><Lock className="h-[18px] w-[18px]" /> {(!foreign && t.buttonText) || tr.buy}</>
              )}
            </button>
            <p className="flex items-center justify-center gap-1.5 text-center text-xs text-ck-muted"><ShieldCheck className="h-3.5 w-3.5" /> {tr.secureNote}</p>
            {/* garantia (só no checkout internacional e quando marcada no painel) */}
            {foreign && Number(checkout.theme.guaranteeDays) > 0 && (
              <p data-testid="guarantee" className="flex items-center justify-center gap-1.5 rounded-ck border border-brand/25 bg-brand/[.06] px-3 py-2 text-center text-[13px] font-semibold text-ck-text">
                <BadgeCheck className="h-4 w-4 shrink-0 text-brand" /> {tr.guaranteeNote.replace('{d}', String(checkout.theme.guaranteeDays))}
              </p>
            )}
            {seals}
          </div>

          <div className="space-y-5 @4xl:hidden">
            {testimonials}
          </div>
        </form>

        {/* Coluna lateral (desktop) */}
        <aside className="hidden min-w-0 @4xl:block">
          <div className="sticky top-6 space-y-5">
            {banner && <img src={banner} {...imageDims(banner)} alt={checkout.product.name} className="h-auto w-full rounded-ck object-cover shadow-sm" fetchPriority="high" decoding="async" />}
            <section className="ck-card space-y-4 p-6">
              <h2 className="font-display text-[18px] font-semibold tracking-tight">{tr.orderSummary}</h2>
              {summaryLines}
              {couponBlock}
              {totals}
            </section>
            {testimonials}
          </div>
        </aside>
      </main>

      <footer ref={footerRef} className="border-t border-ck-border">
        <div className="mx-auto max-w-[1120px] space-y-2 px-4 py-8 text-center text-xs leading-relaxed text-ck-muted">
          <p className="mx-auto max-w-md text-center font-medium leading-relaxed">
            <ShieldCheck className="mr-1 inline h-3.5 w-3.5 align-[-2px] text-emerald-500" />{foreign ? tr.footerProtected : <>Compra protegida · dados criptografados · pagamento via <PixIcon className="mx-0.5 inline h-3 w-3 align-[-1px]" />Pix{cardOption ? ' ou cartão' : ''}</>}
          </p>
          {t.footerText && <p className="whitespace-pre-line">{t.footerText}</p>}
          {(t.producerName || checkout.store.document || checkout.store.supportEmail) && (
            <p>
              {[t.producerName && `© ${new Date().getFullYear()} ${t.producerName}`, checkout.store.document].filter(Boolean).join(' · ')}
              {checkout.store.supportEmail && <>{(t.producerName || checkout.store.document) && ' · '}{tr.support}: <a className="underline underline-offset-2" href={`mailto:${checkout.store.supportEmail}`}>{checkout.store.supportEmail}</a></>}
            </p>
          )}
        </div>
      </footer>

      {/* CTA fixo (celular) — aparece quando o botão principal sai da tela */}
      {t.stickyMobileCta && (
        // h-0: não ocupa espaço no fim da página (sem área vazia na rolagem)
        <div className="pointer-events-none sticky bottom-0 z-30 h-0 @4xl:hidden">
          <div className={cn('absolute inset-x-0 bottom-0 flex items-center gap-3 border-t border-ck-border bg-ck-surface/95 px-4 py-3 pb-[max(.75rem,env(safe-area-inset-bottom))] backdrop-blur-md transition-all duration-300', showSticky ? 'pointer-events-auto visible translate-y-0 opacity-100' : 'invisible translate-y-3 opacity-0')}>
            <div className="min-w-0">
              <p className="text-[11px] text-ck-muted">{tr.total}</p>
              <p className="text-lg font-bold leading-tight tabular-nums">{money(totalShown)}</p>
            </div>
            <button type="submit" form="ck-form" disabled={busy} className="ck-cta flex h-12 flex-1 items-center justify-center gap-2 text-[15px] font-bold disabled:opacity-70">
              <Lock className="h-4 w-4" /> {(!foreign && t.buttonText) || tr.buy}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
