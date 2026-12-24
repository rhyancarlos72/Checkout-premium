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

/**
 * Upsell de 1 clique: o banco pediu confirmação (3DS) da cobrança no cartão guardado.
 * Abre a janela do banco por cima da página; devolve ok ou a mensagem da Stripe no idioma do comprador.
 */
export async function confirmBankStep(pk: string, clientSecret: string, lang: Lang): Promise<{ ok: true } | { error: string }> {
  try {
    const Stripe = await loadStripeJs();
    const stripe = Stripe(pk, { locale: stripeLocale(lang) });
    const { error, paymentIntent } = await stripe.handleNextAction({ clientSecret });
    if (error) return { error: error.message ?? '' };
    return paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing' ? { ok: true } : { error: '' };
  } catch {
    return { error: '' };
  }
}

/** Idioma dos campos da Stripe = idioma escolhido no checkout. */
const stripeLocale = (lang: Lang) => (lang === 'pt' ? 'pt-BR' : lang);

/**
 * Recusa do banco em que vale a dica "libere compras internacionais / tente outro cartão".
 * Fica de fora o que a pessoa resolve sozinha no próprio cartão (saldo, validade, código, número errado).
 */
const OWN_FIX = new Set(['insufficient_funds', 'expired_card', 'incorrect_cvc', 'invalid_cvc', 'incorrect_number', 'invalid_number', 'invalid_expiry_month', 'invalid_expiry_year', 'incorrect_zip', 'lost_card', 'stolen_card', 'pickup_card']);
export function bankDeclined(err: any) {
  if (!err || err.type !== 'card_error') return false;
  const code = String(err.decline_code || err.code || '');
  return (err.code === 'card_declined' || Boolean(err.decline_code)) && !OWN_FIX.has(code);
}

export interface StripeCardOptions {
  /** chave publicável (pk_…); sem ela o checkout usa a página da Stripe */
  pk: string | null | undefined;
  /** mostrar os campos agora (comprador escolheu o cartão internacional) */
  active: boolean;
  /** guardar o cartão na Stripe para o upsell de 1 clique (o servidor cria a cobrança igual) */
  saveCard?: boolean;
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
  /**
   * Estatística de onde a pessoa trava (campos apareceram, começou a digitar, completou, clicou em pagar, erro).
   * Nunca leva dado do cartão: só a etapa e o código do erro da Stripe.
   */
  onEvent?: (type: 'card_view' | 'card_started' | 'card_complete' | 'pay_click' | 'pay_error' | 'wallet_click' | 'wallet_view' | 'card_load_error', data?: Record<string, unknown>) => void;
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
  // código do último erro da Stripe ao confirmar (ex.: processing_error). Depois de uma falha, o campo do cartão
  // pode continuar "marcado" com esse erro e recusar a nova tentativa na hora, sem nem chegar à Stripe.
  const lastConfirmCode = useRef<string | null>(null);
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
          // mesmo valor do servidor (setup_future_usage): senão a Stripe recusa a confirmação
          ...(o.saveCard ? { setupFutureUsage: 'on_session' } : {}),
          appearance: { theme: o.dark ? 'night' : 'stripe', variables: { colorPrimary: o.color || '#059669', borderRadius: '10px' } },
        });
        // nome e e-mail já vêm do nosso formulário: a Stripe não pede de novo.
        // Apple Pay / Google Pay ficam no botão de 1 toque acima (não repetem aqui dentro).
        const pe = elements.create('payment', { layout: 'tabs', fields: { billingDetails: { email: 'never', name: 'never' } }, wallets: { applePay: 'never', googlePay: 'never' } });
        const ev = (type: Parameters<NonNullable<StripeCardOptions['onEvent']>>[0], data?: Record<string, unknown>) => {
          try {
            cb.current.onEvent?.(type, data);
          } catch {
            /* estatística nunca atrapalha o pagamento */
          }
        };
        let started = false;
        let completed = false;
        pe.on('ready', () => {
          if (dead) return;
          setState('ready');
          mountWallet(); // cartão pronto: só agora carrega o botão Apple Pay / Google Pay
          // ms = tempo desde que a página abriu até o cartão ficar pronto; net = tipo de internet (4g, 3g…)
          ev('card_view', { currency: o.currency, ms: Math.round(performance.now()), net: (navigator as any).connection?.effectiveType ?? null });
        });
        pe.on('change', (e: any) => {
          lastConfirmCode.current = null; // mexeu no cartão: o erro anterior não vale mais
          if (!started && e && !e.empty) (started = true), ev('card_started', { method: e.value?.type ?? null });
          if (!completed && e?.complete) (completed = true), ev('card_complete', { method: e.value?.type ?? null });
        });
        pe.on('loaderror', (e: any) => {
          if (dead) return;
          ev('card_load_error', { currency: o.currency, code: e?.error?.code ?? e?.error?.type ?? null });
          if (cb.current.onLoadError?.()) setMountKey((k) => k + 1); // trocou a moeda: tenta de novo
          else setState('error');
        });
        pe.mount(mountRef.current);
        /**
         * Botão Apple Pay / Google Pay: a Stripe só mostra se o aparelho tiver a carteira com cartão.
         * Monta DEPOIS do cartão: ele baixa vários arquivos (Google, Apple, antifraude) que, em internet lenta,
         * disputavam a conexão com os campos do cartão e atrasavam o cartão aparecer.
         */
        let walletOn = false;
        function mountWallet() {
          if (walletOn || dead || !walletRef.current) return;
          walletOn = true;
          const ec = elements.create('expressCheckout', {
            buttonType: { applePay: 'buy', googlePay: 'buy' },
            buttonHeight: 48,
            paymentMethods: { applePay: 'auto', googlePay: 'auto', link: 'never', paypal: 'never', amazonPay: 'never', klarna: 'never' },
          });
          ec.on('ready', (r: any) => {
            if (dead) return;
            const m = r?.availablePaymentMethods ?? {};
            const list = Object.keys(m).filter((k) => m[k]);
            setWallets(list);
            // estatística: o botão Apple Pay / Google Pay apareceu para esta pessoa? (vazio = não tem carteira)
            ev('wallet_view', { wallets: list, ms: Math.round(performance.now()) });
          });
          ec.on('click', (x: any) => {
            ev('wallet_click', { wallet: x?.expressPaymentType ?? null });
            return cb.current.onWalletClick ? cb.current.onWalletClick(x) : x.resolve();
          });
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
  }, [enabled, o.pk, o.lang, o.saveCard, mountKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.current?.elements?.update({ amount: Math.max(1, stripeUnits(o.currency, o.amount)), currency: o.currency });
  }, [o.amount, o.currency, state]);

  /**
   * Paga: devolve { ok: true } (aprovado ou em análise) ou { error } com a mensagem da Stripe já no idioma do comprador.
   * getSecret cria (ou reaproveita) o pedido e devolve o segredo da cobrança.
   */
  async function pay(getSecret: () => Promise<{ clientSecret: string; returnUrl: string; currency?: string; amount?: number }>, billing: { name: string; email: string }, walletEvent?: any): Promise<{ ok: true } | { error: string; declined?: boolean; debit?: boolean; kind?: 'temporary' | 'reenter' }> {
    const a = api.current;
    if (!a) return { error: '' };
    // estatística: só a etapa e os códigos da Stripe (nada do cartão)
    const fail = (stage: string, err?: any) => {
      try {
        const card = err?.payment_method?.card;
        cb.current.onEvent?.('pay_error', { stage, code: err?.code ?? null, decline_code: err?.decline_code ?? null, type: err?.type ?? null, wallet: Boolean(walletEvent), funding: card?.funding ?? null, card_country: card?.country ?? null, brand: card?.brand ?? null });
      } catch {
        /* nunca atrapalha o pagamento */
      }
    };
    try {
      cb.current.onEvent?.('pay_click', { wallet: Boolean(walletEvent), currency: o.currency });
    } catch {
      /* idem */
    }
    const { error: fieldsError } = await a.elements.submit(); // campos incompletos/errados: nada é criado
    // erro que sobrou da tentativa anterior (mesmo código do banco), não um campo errado: tenta de novo na Stripe
    const stale = Boolean(fieldsError && !walletEvent && lastConfirmCode.current && fieldsError.code === lastConfirmCode.current);
    if (fieldsError && !stale) {
      fail('fields', fieldsError);
      walletEvent?.paymentFailed?.({ reason: 'fail' });
      return { error: fieldsError.message ?? '' };
    }
    let secret: { clientSecret: string; returnUrl: string; currency?: string; amount?: number };
    try {
      secret = await getSecret();
    } catch (e) {
      fail('order');
      walletEvent?.paymentFailed?.({ reason: 'fail' }); // fecha a janela da Apple Pay / Google Pay
      throw e;
    }
    const { clientSecret, returnUrl } = secret;
    // o servidor trocou a moeda (Stripe recusou a moeda local → dólar): os campos passam a cobrar igual ao pedido
    if (secret.currency && secret.amount && (secret.currency !== o.currency || secret.amount !== o.amount)) {
      a.elements.update({ currency: secret.currency, amount: Math.max(1, stripeUnits(secret.currency, secret.amount)) });
      const { error: again } = await a.elements.submit();
      if (again) return fail('fields', again), { error: again.message ?? '' };
    }
    const { error, paymentIntent } = await a.stripe.confirmPayment({
      elements: a.elements,
      clientSecret,
      confirmParams: { return_url: returnUrl, payment_method_data: { billing_details: { name: billing.name, email: billing.email } } },
      redirect: 'if_required', // cartão aprovado volta aqui mesmo (sem sair da página)
    });
    if (error) {
      fail('confirm', error);
      if (stale && error.type !== 'card_error') {
        // a Stripe não aceitou repetir sem conferir os campos: limpa o cartão para a pessoa digitar de novo
        lastConfirmCode.current = null;
        try {
          a.elements.getElement('payment')?.clear();
        } catch {
          /* sem o campo: segue só com a mensagem */
        }
        return { error: error.message ?? '', kind: 'reenter' };
      }
      lastConfirmCode.current = error.type === 'card_error' ? (error.code ?? null) : null;
      // falha passageira entre a Stripe e o banco (nada foi cobrado): basta tocar em pagar de novo
      if (error.code === 'processing_error' || error.decline_code === 'processing_error' || error.decline_code === 'try_again_later') return { error: error.message ?? '', kind: 'temporary' };
      // débito/pré-pago ou saldo insuficiente: dica específica (crédito, Apple/Google Pay ou outro cartão)
      const funding = (error as any).payment_method?.card?.funding;
      const debit = funding === 'debit' || funding === 'prepaid' || error.decline_code === 'insufficient_funds';
      return { error: error.message ?? '', declined: bankDeclined(error) || debit, debit };
    }
    lastConfirmCode.current = null;
    if (!(paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing' || paymentIntent?.status === 'requires_capture')) fail('confirm', { code: paymentIntent?.status ?? null });
    return paymentIntent?.status === 'succeeded' || paymentIntent?.status === 'processing' || paymentIntent?.status === 'requires_capture' ? { ok: true } : { error: '' };
  }

  /** "Usar outro cartão": limpa o campo do cartão para digitar outro. */
  function clearCard() {
    lastConfirmCode.current = null;
    try {
      api.current?.elements?.getElement('payment')?.clear();
    } catch {
      /* sem o campo: nada a limpar */
    }
  }

  return { mountRef, walletRef, wallets, state, enabled, pay, clearCard };
}
