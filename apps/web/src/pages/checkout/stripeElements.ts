/**
 * Checkout transparente da Stripe: os campos do cartão (Payment Element) aparecem dentro do nosso checkout.
 * O número do cartão é digitado em iframes da própria Stripe e vai direto para ela — nunca passa pelo servidor.
 * O script vem de js.stripe.com (exigência da Stripe) e só carrega quando o comprador escolhe esse pagamento.
 */
import { useEffect, useRef, useState } from 'react';
import { stripeUnits, type Cur, type Lang } from './i18n';

/* eslint-disable @typescript-eslint/no-explicit-any */
let loader: Promise<any> | null = null;

/** Carrega o Stripe.js uma vez só (falhou: tenta de novo na próxima vez). */
function loadStripeJs(): Promise<any> {
  if ((window as any).Stripe) return Promise.resolve((window as any).Stripe);
  loader ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://js.stripe.com/v3/';
    s.async = true;
    s.onload = () => ((window as any).Stripe ? resolve((window as any).Stripe) : reject(new Error('Stripe.js indisponível')));
    s.onerror = () => {
      loader = null;
      reject(new Error('Stripe.js indisponível'));
    };
    document.head.appendChild(s);
  });
  return loader;
}

/** Idioma dos campos da Stripe = idioma escolhido no checkout. */
const stripeLocale = (lang: Lang) => (lang === 'pt' ? 'pt-BR' : lang);

export interface StripeCardOptions {
  /** chave publicável (pk_…); sem ela o checkout usa a página da Stripe */
  pk: string | null | undefined;
  /** mostrar os campos agora (comprador escolheu o cartão internacional) */
  active: boolean;
  lang: Lang;
  /** valor e moeda mostrados no checkout (centavos da moeda) */
  amount: number;
  currency: Cur;
  /** cor principal do checkout (botões/realces da Stripe combinam com a página) */
  color?: string;
  dark?: boolean;
  /**
   * Apple Pay / Google Pay (botão de 1 toque): clicou no botão. Confira o formulário e chame ev.resolve()
   * para abrir a carteira (sem resolve, nada abre). Precisa responder em menos de 1 segundo.
   */
  onWalletClick?: (ev: any) => void;
  /** carteira autorizada pelo comprador: crie o pedido e chame pay(..., ev) */
  onWalletConfirm?: (ev: any) => void;
  /**
   * Os campos da Stripe não carregaram (ex.: a conta não aceita a moeda local). Devolva true depois de trocar
   * a moeda (para dólar): os campos são montados de novo; false = mostra o aviso de erro.
   */
  onLoadError?: () => boolean;
}

/**
 * Monta os campos da Stripe num <div ref={mountRef}> e expõe `pay()`:
 * 1) confere os campos; 2) cria o pedido (getSecret); 3) confirma o cartão na mesma tela (3D Secure abre por cima).
 */
export function useStripeCard(o: StripeCardOptions) {
  const mountRef = useRef<HTMLDivElement>(null);
  /** onde aparece o botão Apple Pay / Google Pay (só se o aparelho tiver uma carteira com cartão) */
  const walletRef = useRef<HTMLDivElement>(null);
  const api = useRef<{ stripe: any; elements: any } | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  /** carteiras disponíveis neste aparelho (ex.: ['applePay']); vazio = botão escondido */
  const [wallets, setWallets] = useState<string[]>([]);
  // muda = campos montados de novo (depois de trocar para dólar quando a moeda local não carregou)
  const [mountKey, setMountKey] = useState(0);
  // as funções do checkout mudam a cada tela; o botão usa sempre a versão mais nova
  const cb = useRef(o);
  cb.current = o;
  const enabled = Boolean(o.pk && o.active);

  useEffect(() => {
    if (!enabled || !mountRef.current) return;
    let dead = false;
    setState('loading');
    loadStripeJs()
      .then((Stripe) => {
        if (dead || !mountRef.current) return;
        const stripe = Stripe(o.pk, { locale: stripeLocale(o.lang) });
        const elements = stripe.elements({
          mode: 'payment',
          amount: Math.max(1, stripeUnits(o.currency, o.amount)), // peso chileno/guarani: sem centavos
          currency: o.currency,
          locale: stripeLocale(o.lang),
          appearance: { theme: o.dark ? 'night' : 'stripe', variables: { colorPrimary: o.color || '#059669', borderRadius: '10px' } },
        });
        // nome e e-mail já vêm do nosso formulário: a Stripe não pede de novo.
        // Apple Pay / Google Pay ficam no botão de 1 toque acima (não repetem aqui dentro).
        const pe = elements.create('payment', { layout: 'tabs', fields: { billingDetails: { email: 'never', name: 'never' } }, wallets: { applePay: 'never', googlePay: 'never' } });
        pe.on('ready', () => !dead && setState('ready'));
        pe.on('loaderror', () => {
          if (dead) return;
          if (cb.current.onLoadError?.()) setMountKey((k) => k + 1); // trocou a moeda: tenta de novo
          else setState('error');
        });
        pe.mount(mountRef.current);
        // botão Apple Pay / Google Pay: a Stripe só mostra se o aparelho tiver a carteira com cartão
        if (walletRef.current) {
          const ec = elements.create('expressCheckout', {
            buttonType: { applePay: 'buy', googlePay: 'buy' },
            buttonHeight: 48,
            paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', paypal: 'never', amazonPay: 'never', klarna: 'never' },
          });
          ec.on('ready', (ev: any) => {
            if (dead) return;
            const m = ev?.availablePaymentMethods ?? {};
            setWallets(Object.keys(m).filter((k) => m[k]));
          });
          ec.on('click', (ev: any) => (cb.current.onWalletClick ? cb.current.onWalletClick(ev) : ev.resolve()));
          ec.on('confirm', (ev: any) => cb.current.onWalletConfirm?.(ev));
          ec.mount(walletRef.current);
        }
        api.current = { stripe, elements };
      })
      .catch(() => !dead && setState('error'));
    return () => {
      dead = true;
      try {
        api.current?.elements?.getElement('payment')?.destroy();
        api.current?.elements?.getElement('expressCheckout')?.destroy();
      } catch {
        /* já desmontado */
      }
      api.current = null;
      setWallets([]);
    };
    // idioma novo = campos recriados no idioma; valor/moeda só atualizam (efeito abaixo)
  }, [enabled, o.pk, o.lang, mountKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.current?.elements?.update({ amount: Math.max(1, stripeUnits(o.currency, o.amount)), currency: o.currency });
  }, [o.amount, o.currency, state]);

  /**
   * Paga: devolve { ok: true } (aprovado ou em análise) ou { error } com a mensagem da Stripe já no idioma do comprador.
   * getSecret cria (ou reaproveita) o pedido e devolve o segredo da cobrança.
   */
  async function pay(getSecret: () => Promise<{ clientSecret: string; returnUrl: string; currency?: string; amount?: number }>, billing: { name: string; email: string }, walletEvent?: any): Promise<{ ok: true } | { error: string }> {
    const a = api.current;
    if (!a) return { error: '' };
    const { error: fieldsError } = await a.elements.submit(); // campos incompletos/errados: nada é criado
    if (fieldsError) {
      walletEvent?.paymentFailed?.({ reason: 'fail' });
      return { error: fieldsError.message ?? '' };
    }
    let secret: { clientSecret: string; returnUrl: string; currency?: string; amount?: number };
    try {
      secret = await getSecret();
    } catch (e) {
      walletEvent?.paymentFailed?.({ reason: 'fail' }); // fecha a janela da Apple Pay / Google Pay
      throw e;
    }
    const { clientSecret, returnUrl } = secret;
    // o servidor trocou a moeda (Stripe recusou a moeda local → dólar): os campos passam a cobrar igual ao pedido
    if (secret.currency && secret.amount && (secret.currency !== o.currency || secret.amount !== o.amount)) {
      a.elements.update({ currency: secret.currency, amount: Math.max(1, stripeUnits(secret.currency, secret.amount)) });
      const { error: again } = await a.elements.submit();
      if (again) return { error: again.message ?? '' };
    }
    const { error, paymentIntent } = await a.stripe.confirmPayment({
      elements: a.elements,
      clientSecret,
      confirmParams: { return_url: returnUrl, payment_method_data: { billing_details: { name: billing.name, email: billing.email } } },
      redirect: 'if_required', // cartão aprovado volta aqui mesmo (sem sair da página)
    });
    if (error) return { error: error.message ?? '' };
    return paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing' || paymentIntent?.status === 'requires_capture' ? { ok: true } : { error: '' };
  }

  return { mountRef, walletRef, wallets, state, enabled, pay };
}
