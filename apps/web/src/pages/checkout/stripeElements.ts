/**
 * Checkout transparente da Stripe: os campos do cartão (Payment Element) aparecem dentro do nosso checkout.
 * O número do cartão é digitado em iframes da própria Stripe e vai direto para ela — nunca passa pelo servidor.
 * O script vem de js.stripe.com (exigência da Stripe) e só carrega quando o comprador escolhe esse pagamento.
 */
import { useEffect, useRef, useState } from 'react';
import type { Cur, Lang } from './i18n';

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
}

/**
 * Monta os campos da Stripe num <div ref={mountRef}> e expõe `pay()`:
 * 1) confere os campos; 2) cria o pedido (getSecret); 3) confirma o cartão na mesma tela (3D Secure abre por cima).
 */
export function useStripeCard(o: StripeCardOptions) {
  const mountRef = useRef<HTMLDivElement>(null);
  const api = useRef<{ stripe: any; elements: any } | null>(null);
  const [state, setState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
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
          amount: Math.max(1, o.amount),
          currency: o.currency,
          locale: stripeLocale(o.lang),
          appearance: { theme: o.dark ? 'night' : 'stripe', variables: { colorPrimary: o.color || '#059669', borderRadius: '10px' } },
        });
        // nome e e-mail já vêm do nosso formulário: a Stripe não pede de novo
        const pe = elements.create('payment', { layout: 'tabs', fields: { billingDetails: { email: 'never', name: 'never' } } });
        pe.on('ready', () => !dead && setState('ready'));
        pe.mount(mountRef.current);
        api.current = { stripe, elements };
      })
      .catch(() => !dead && setState('error'));
    return () => {
      dead = true;
      try {
        api.current?.elements?.getElement('payment')?.destroy();
      } catch {
        /* já desmontado */
      }
      api.current = null;
    };
    // idioma novo = campos recriados no idioma; valor/moeda só atualizam (efeito abaixo)
  }, [enabled, o.pk, o.lang]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.current?.elements?.update({ amount: Math.max(1, o.amount), currency: o.currency });
  }, [o.amount, o.currency, state]);

  /**
   * Paga: devolve { ok: true } (aprovado ou em análise) ou { error } com a mensagem da Stripe já no idioma do comprador.
   * getSecret cria (ou reaproveita) o pedido e devolve o segredo da cobrança.
   */
  async function pay(getSecret: () => Promise<{ clientSecret: string; returnUrl: string }>, billing: { name: string; email: string }): Promise<{ ok: true } | { error: string }> {
    const a = api.current;
    if (!a) return { error: '' };
    const { error: fieldsError } = await a.elements.submit(); // campos incompletos/errados: nada é criado
    if (fieldsError) return { error: fieldsError.message ?? '' };
    const { clientSecret, returnUrl } = await getSecret();
    const { error, paymentIntent } = await a.stripe.confirmPayment({
      elements: a.elements,
      clientSecret,
      confirmParams: { return_url: returnUrl, payment_method_data: { billing_details: { name: billing.name, email: billing.email } } },
      redirect: 'if_required', // cartão aprovado volta aqui mesmo (sem sair da página)
    });
    if (error) return { error: error.message ?? '' };
    return paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing' || paymentIntent?.status === 'requires_capture' ? { ok: true } : { error: '' };
  }

  return { mountRef, state, enabled, pay };
}
