/**
 * Textos do checkout em 3 idiomas (só para produtos marcados como "internacional").
 * O idioma vem do navegador do comprador: português (Brasil/Portugal), espanhol ou inglês (padrão para os demais).
 * Nome, descrição e imagens do produto continuam como foram escritos no painel.
 */
export type Lang = 'pt' | 'en' | 'es';

/** Lê/grava a escolha do comprador no navegador (sem acesso ao armazenamento: segue sem lembrar). */
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* navegação anônima/bloqueada */
    }
  },
};
const urlParam = (k: string) => {
  try {
    return new URLSearchParams(location.search).get(k);
  } catch {
    return null;
  }
};
/** Idiomas preferidos do navegador, em minúsculas (ex.: ['es-mx', 'es', 'en']). */
const browserLangs = () => {
  try {
    return (navigator.languages?.length ? navigator.languages : [navigator.language]).map((l) => String(l || '').toLowerCase());
  } catch {
    return [] as string[];
  }
};

/** Idioma do comprador: `?lang=en|es|pt` na URL > escolha salva no seletor > idioma do navegador. */
export function detectLang(): Lang {
  const isLang = (v: unknown): v is Lang => v === 'pt' || v === 'en' || v === 'es';
  const forced = urlParam('lang');
  if (isLang(forced)) return forced;
  const saved = store.get('ck_lang');
  if (isLang(saved)) return saved;
  for (const l of browserLangs()) {
    if (l.startsWith('pt')) return 'pt';
    if (l.startsWith('es')) return 'es';
    if (l.startsWith('en')) return 'en';
  }
  return 'en';
}
export const saveLang = (l: Lang) => store.set('ck_lang', l);
export const saveCur = (c: Cur) => store.set('ck_cur', c);

export const locales: Record<Lang, string> = { pt: 'pt-BR', en: 'en-US', es: 'es-ES' };
export const langOptions: Array<{ id: Lang; flag: string; label: string }> = [
  { id: 'pt', flag: '🇧🇷', label: 'Português' },
  { id: 'en', flag: '🇺🇸', label: 'English' },
  { id: 'es', flag: '🇪🇸', label: 'Español' },
];

// ------------------------------------------------------------------ moeda do comprador

/** 'brl' | 'usd' | 'eur' | moeda local (mxn, ars…) */
export type Cur = string;
/**
 * Moedas locais (o comprador paga na moeda do país dele). Valores sempre em centavos (1/100), até no peso chileno.
 * step = arredondamento para cima em centavos (preço "redondo"). IGUAL ao servidor (apps/api/src/services/currency.ts).
 */
export const LOCAL_CURRENCIES: Record<string, { step: number; countries: string[] }> = {
  mxn: { step: 100, countries: ['MX'] },
  ars: { step: 10_000, countries: ['AR'] },
  cop: { step: 10_000, countries: ['CO'] },
  clp: { step: 1_000, countries: ['CL'] },
  pen: { step: 10, countries: ['PE'] },
  uyu: { step: 100, countries: ['UY'] },
  pyg: { step: 100_000, countries: ['PY'] },
  bob: { step: 100, countries: ['BO'] },
  crc: { step: 1_000, countries: ['CR'] },
  gtq: { step: 100, countries: ['GT'] },
  dop: { step: 100, countries: ['DO'] },
  hnl: { step: 100, countries: ['HN'] },
  nio: { step: 100, countries: ['NI'] },
  gbp: { step: 1, countries: ['GB'] },
  cad: { step: 1, countries: ['CA'] },
  aud: { step: 1, countries: ['AU'] },
};
const ZERO_DECIMAL = new Set(['clp', 'pyg']);
/** Centavos → unidade da Stripe (peso chileno/guarani sem centavos). */
export const stripeUnits = (cur: string, cents: number) => (ZERO_DECIMAL.has(cur) ? Math.round(cents / 100) : Math.round(cents));
const fractionDigits = (cur: string) => ((LOCAL_CURRENCIES[cur]?.step ?? 1) >= 100 ? 0 : 2);
/** Em espanhol, a moeda local aparece como no país ("$165" no México); em inglês, "MX$165". */
const localeFor = (cur: string, lang: Lang) => {
  const c = LOCAL_CURRENCIES[cur]?.countries[0];
  return c && lang === 'es' && !['GB', 'CA', 'AU'].includes(c) ? `es-${c}` : null;
};
/** Opção do seletor de moeda: "US$ USD", "MX$ MXN", "€ EUR"… */
export function curLabel(cur: Cur): string {
  const code = cur.toUpperCase();
  if (cur === 'usd') return 'US$ USD';
  if (cur === 'brl') return 'R$ BRL';
  try {
    const sym = new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? code;
    return sym === code ? code : `${sym} ${code}`;
  } catch {
    return code;
  }
}
/** Países da zona do euro (código do país no idioma do navegador, ex.: es-ES → ES). */
const EUROZONE = new Set(['AT', 'BE', 'HR', 'CY', 'EE', 'FI', 'FR', 'DE', 'GR', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PT', 'SK', 'SI', 'ES', 'AD', 'MC', 'SM', 'VA', 'ME', 'XK']);

/** Cotação e margem vindas do servidor (mesmos números que ele usa para cobrar). */
export interface Fx {
  rates: Record<string, number | null | undefined>;
  margin: number;
}
export type FixedPrices = { usd?: number | null; eur?: number | null } | null | undefined;

/** Preço na moeda escolhida (centavos dela): preço fixo, ou reais ÷ cotação × (1 + margem). Igual ao servidor (services/currency.ts). */
export function toForeign(brlCents: number, cur: Cur, fx: Fx, fixed?: number | null): number | null {
  if (cur === 'brl') return brlCents;
  if (fixed && fixed > 0) return fixed;
  const rate = Number(fx.rates[cur]);
  if (!(rate > 0)) return null;
  const step = LOCAL_CURRENCIES[cur]?.step ?? 1;
  return Math.ceil((brlCents / rate) * (1 + (fx.margin || 0) / 100) / step - 1e-9) * step;
}

/** Moedas que dá para mostrar: dólar/euro (cotação ou preço fixo), moedas locais com cotação e o real. */
export function availableCurrencies(fx: Fx, main: FixedPrices): Cur[] {
  const out: Cur[] = [];
  for (const c of ['usd', 'eur'] as const) if (Number(fx.rates[c]) > 0 || Number(main?.[c]) > 0) out.push(c);
  for (const c of Object.keys(LOCAL_CURRENCIES)) if (Number(fx.rates[c]) > 0) out.push(c);
  return [...out, 'brl'];
}

/** Moeda própria do país (zona do euro = €; Argentina = peso argentino…); sem moeda própria = null. */
export function currencyOfCountry(c?: string | null): Cur | null {
  const k = String(c ?? '').toUpperCase();
  if (!k) return null;
  if (EUROZONE.has(k)) return 'eur';
  return Object.keys(LOCAL_CURRENCIES).find((x) => LOCAL_CURRENCIES[x].countries.includes(k)) ?? null;
}

/**
 * Moeda inicial: `?moeda=` na URL > escolha salva > padrão do produto > moeda do país pelo IP (México = peso mexicano…)
 * > país do navegador (zona do euro = €, moeda local, resto = US$).
 */
export function detectCurrency(def: Cur | 'auto', available: Cur[], ipCountry?: string | null): Cur {
  const ok = (v: unknown): v is Cur => typeof v === 'string' && (available as string[]).includes(v);
  const forced = urlParam('moeda') ?? urlParam('currency');
  if (ok(forced)) return forced;
  const saved = store.get('ck_cur');
  if (ok(saved)) return saved;
  if (def !== 'auto' && ok(def)) return def;
  const byCountry = currencyOfCountry;
  const ip = byCountry(ipCountry);
  if (ip && ok(ip)) return ip;
  const region = browserLangs().map((l) => l.split('-')[1]?.toUpperCase()).find(Boolean);
  const auto: Cur = (ipCountry ? null : byCountry(region)) ?? 'usd'; // país do IP sem moeda própria (ex.: Equador) = dólar
  return ok(auto) ? auto : ok('usd') ? 'usd' : available.find((c) => c !== 'brl') ?? 'brl';
}

/** Formata centavos JÁ na moeda indicada (R$, US$ ou €), no jeito de escrever do idioma. */
export function moneyFormatter(lang: Lang, cur: Cur) {
  const d = fractionDigits(cur);
  const nf = new Intl.NumberFormat(cur === 'brl' ? 'pt-BR' : localeFor(cur, lang) ?? locales[lang], { style: 'currency', currency: cur.toUpperCase(), minimumFractionDigits: d, maximumFractionDigits: d });
  // "$" sozinho (peso mexicano, chileno, argentino…) parece dólar: acrescenta o código → "$9.440 CLP"
  const tag = LOCAL_CURRENCIES[cur] ? ` ${cur.toUpperCase()}` : '';
  return (cents: number) => {
    const s = nf.format(cents / 100);
    return tag && /(^|[^A-Za-z])\$/.test(s) ? s + tag : s;
  };
}

const pt = {
  secureCheckout: 'Checkout seguro',
  securePayment: 'Pagamento seguro',
  offerReserved: 'Oferta reservada por',
  lastUnits: 'Últimas unidades com este preço',
  digitalAccess: 'Acesso digital imediato',
  perMonth: '/mês',
  by: 'por',
  from: 'De',
  showSummary: 'Ver resumo do pedido',
  hideSummary: 'Ocultar resumo do pedido',
  orderSummary: 'Resumo do pedido',
  personalData: 'Dados pessoais',
  fullName: 'Nome completo',
  fullNamePh: 'Seu nome completo',
  email: 'E-mail',
  emailPh: 'Seu melhor e-mail',
  emailHint: 'Você receberá o acesso neste e-mail',
  phoneIntl: 'Celular (WhatsApp)',
  phoneOptional: 'opcional',
  phoneCountry: 'País do telefone',
  payment: 'Pagamento',
  secureEnv: 'Ambiente seguro',
  intlCard: 'Cartão',
  intlNote: 'Você paga numa página segura da Stripe, com cartão de qualquer país, Apple Pay ou Google Pay.',
  intlNoteConvert: 'O valor é convertido para a moeda do seu cartão.',
  intlNoteEmbedded: 'Pagamento processado com segurança pela Stripe. Os dados do cartão não ficam salvos aqui.',
  cardLoading: 'Carregando pagamento seguro…',
  orPayCard: 'ou pague com cartão',
  cardLoadError: 'Não foi possível carregar o pagamento. Atualize a página.',
  language: 'Idioma',
  currency: 'Moeda',
  country: 'País',
  searchCountry: 'Pesquisar país',
  noCountry: 'Nenhum país encontrado',
  addCoupon: 'Adicionar cupom de desconto',
  couponPh: 'CÓDIGO',
  apply: 'Aplicar',
  couponApplied: (c: string) => `${c} aplicado`,
  removeCoupon: 'Remover cupom',
  couponInvalid: 'Cupom inválido',
  subtotal: 'Subtotal',
  discount: 'Desconto',
  total: 'Total',
  payByCard: 'no cartão',
  bumpsTitle: 'Aproveite e leve junto com desconto',
  bumpsFlash: 'Oferta relâmpago: só nesta página',
  bumpAdded: 'Adicionado! Você garantiu esta oferta',
  bumpYes: (p: string) => `Sim! Quero levar junto por só ${p}`,
  bumpAddedShort: 'Oferta adicionada',
  bumpYesShort: 'Sim, quero adicionar também',
  extras: (n: number) => `${n} ${n === 1 ? 'adicional' : 'adicionais'}`,
  buy: 'Finalizar compra',
  processing: 'Processando pagamento…',
  secureNote: 'Ambiente seguro. Seus dados não são compartilhados.',
  guaranteeNote: 'Garantia de {d} dias: se não gostar, devolvemos seu dinheiro.',
  sealSsl: ['Site seguro', 'SSL 256 bits'],
  sealCard: ['Pagamento', 'pela Stripe'],
  sealData: ['Dados', 'protegidos'],
  footerProtected: 'Compra protegida · dados criptografados · pagamento seguro pela Stripe',
  support: 'Suporte',
  errName: 'Informe seu nome completo',
  errSurname: 'Informe nome e sobrenome',
  errEmail: 'Digite um e-mail válido',
  errPhoneIntl: 'Número incompleto',
  errPay: 'Não foi possível iniciar o pagamento. Tente novamente.',
  payTemporary: 'Houve uma falha passageira entre o seu banco e o pagamento. Nada foi cobrado: toque em “Finalizar compra” de novo.',
  payReenter: 'Digite os dados do cartão de novo e toque em “Finalizar compra”. Nada foi cobrado.',
  declineTip: 'Alguns bancos bloqueiam compras internacionais. Libere no app do seu banco ou tente outro cartão (cartão de crédito costuma funcionar melhor).',
  debitTip: 'Muitos cartões de débito não aceitam compras internacionais ou têm limite baixo. Tente um cartão de crédito, Apple Pay / Google Pay ou outro cartão.',
  useOtherCard: 'Usar outro cartão',
  previewOnly: 'Pré-visualização: o pagamento funciona no link publicado.',
  // página do pedido
  steps: ['Dados', 'Pagamento', 'Acesso'],
  orderId: 'Pedido ID',
  notFound: 'Pedido não encontrado.',
  approved: 'Pagamento aprovado!',
  thanks: (name: string) => `Obrigado${name ? `, ${name}` : ''}! Enviamos os dados de acesso para`,
  accessByEmail: 'O acesso será enviado por e-mail.',
  enterMembers: 'Entrar na área de membros',
  accessNow: 'Acessar agora',
  checkSpam: 'Não recebeu? Confira o spam ou a aba promoções.',
  waitingCard: 'Aguardando pagamento no cartão',
  amountDue: 'Valor a pagar',
  paymentTo: 'Pagamento para',
  payCard: 'Pagar com cartão',
  confirming: 'Confirmando o pagamento com o seu banco…',
  cardSecure: 'Página segura do pagamento, com verificação do seu banco. Esta tela atualiza sozinha quando o pagamento for aprovado.',
  notApproved: 'Pagamento não aprovado',
  notApprovedText: 'O banco não aprovou o cartão. Tente outro cartão.',
  unavailable: 'Pedido indisponível',
  unavailableText: 'Não foi possível concluir este pedido.',
  backToCheckout: 'Voltar ao checkout',
  tryAgain: 'O link de pagamento expirou? Volte ao checkout e tente de novo.',
};
type Dict = typeof pt;

const en: Dict = {
  secureCheckout: 'Secure checkout',
  securePayment: 'Secure payment',
  offerReserved: 'Offer reserved for',
  lastUnits: 'Last units at this price',
  digitalAccess: 'Instant digital access',
  perMonth: '/month',
  by: 'by',
  from: 'From',
  showSummary: 'Show order summary',
  hideSummary: 'Hide order summary',
  orderSummary: 'Order summary',
  personalData: 'Your details',
  fullName: 'Full name',
  fullNamePh: 'Your full name',
  email: 'Email',
  emailPh: 'Your best email',
  emailHint: 'Your access will be sent to this email',
  phoneIntl: 'Mobile phone',
  phoneOptional: 'optional',
  phoneCountry: 'Phone country',
  payment: 'Payment',
  secureEnv: 'Secure',
  intlCard: 'Card',
  intlNote: 'You pay on a secure Stripe page, with a card from any country, Apple Pay or Google Pay.',
  intlNoteConvert: 'The amount is converted to your card currency.',
  intlNoteEmbedded: 'Payment securely processed by Stripe. Your card details are not stored here.',
  cardLoading: 'Loading secure payment…',
  orPayCard: 'or pay with card',
  cardLoadError: 'Could not load the payment form. Please refresh the page.',
  language: 'Language',
  currency: 'Currency',
  country: 'Country',
  searchCountry: 'Search country',
  noCountry: 'No country found',
  addCoupon: 'Add a discount code',
  couponPh: 'CODE',
  apply: 'Apply',
  couponApplied: (c) => `${c} applied`,
  removeCoupon: 'Remove code',
  couponInvalid: 'Invalid code',
  subtotal: 'Subtotal',
  discount: 'Discount',
  total: 'Total',
  payByCard: 'by card',
  bumpsTitle: 'Add this to your order with a discount',
  bumpsFlash: 'Flash offer: only on this page',
  bumpAdded: 'Added! You got this offer',
  bumpYes: (p) => `Yes! Add it to my order for just ${p}`,
  bumpAddedShort: 'Offer added',
  bumpYesShort: 'Yes, add this too',
  extras: (n) => `${n} add-on${n === 1 ? '' : 's'}`,
  buy: 'Complete purchase',
  processing: 'Processing payment…',
  secureNote: 'Secure checkout. Your data is never shared.',
  guaranteeNote: '{d}-day money-back guarantee: not happy? Get a full refund.',
  sealSsl: ['Secure site', '256-bit SSL'],
  sealCard: ['Payment', 'by Stripe'],
  sealData: ['Data', 'protected'],
  footerProtected: 'Protected purchase · encrypted data · secure payment by Stripe',
  support: 'Support',
  errName: 'Enter your full name',
  errSurname: 'Enter your first and last name',
  errEmail: 'Enter a valid email',
  errPhoneIntl: 'Incomplete number',
  errPay: 'We could not start the payment. Please try again.',
  payTemporary: 'There was a temporary problem between your bank and the payment. You were not charged: tap “Complete purchase” again.',
  payReenter: 'Please enter your card details again and tap “Complete purchase”. You were not charged.',
  declineTip: 'Some banks block international purchases. Enable them in your bank app or try another card (credit cards usually work best).',
  debitTip: 'Many debit cards don\'t accept international purchases or have a low limit. Try a credit card, Apple Pay / Google Pay or another card.',
  useOtherCard: 'Use another card',
  previewOnly: 'Preview: payment works on the published link.',
  steps: ['Details', 'Payment', 'Access'],
  orderId: 'Order ID',
  notFound: 'Order not found.',
  approved: 'Payment approved!',
  thanks: (name) => `Thank you${name ? `, ${name}` : ''}! We sent your access details to`,
  accessByEmail: 'Your access will be sent by email.',
  enterMembers: 'Go to the members area',
  accessNow: 'Access now',
  checkSpam: "Didn't get it? Check your spam or promotions folder.",
  waitingCard: 'Waiting for card payment',
  amountDue: 'Amount due',
  paymentTo: 'Payment to',
  payCard: 'Pay by card',
  confirming: 'Confirming your payment…',
  cardSecure: 'Secure payment page. This screen updates by itself once the payment is approved.',
  notApproved: 'Payment not approved',
  notApprovedText: 'Your bank did not approve the card. Please try another card.',
  unavailable: 'Order unavailable',
  unavailableText: 'We could not complete this order.',
  backToCheckout: 'Back to checkout',
  tryAgain: 'Payment link expired? Go back to the checkout and try again.',
};

const es: Dict = {
  secureCheckout: 'Pago seguro',
  securePayment: 'Pago seguro',
  offerReserved: 'Oferta reservada por',
  lastUnits: 'Últimas unidades a este precio',
  digitalAccess: 'Acceso digital inmediato',
  perMonth: '/mes',
  by: 'por',
  from: 'Antes',
  showSummary: 'Ver resumen del pedido',
  hideSummary: 'Ocultar resumen del pedido',
  orderSummary: 'Resumen del pedido',
  personalData: 'Tus datos',
  fullName: 'Nombre completo',
  fullNamePh: 'Tu nombre completo',
  email: 'Correo electrónico',
  emailPh: 'Tu mejor correo',
  emailHint: 'Recibirás el acceso en este correo',
  phoneIntl: 'Teléfono móvil',
  phoneOptional: 'opcional',
  phoneCountry: 'País del teléfono',
  payment: 'Pago',
  secureEnv: 'Entorno seguro',
  intlCard: 'Tarjeta',
  intlNote: 'Pagas en una página segura de Stripe, con tarjeta de cualquier país, Apple Pay o Google Pay.',
  intlNoteConvert: 'El importe se convierte a la moneda de tu tarjeta.',
  intlNoteEmbedded: 'Pago procesado de forma segura por Stripe. Los datos de tu tarjeta no se guardan aquí.',
  cardLoading: 'Cargando pago seguro…',
  orPayCard: 'o paga con tarjeta',
  cardLoadError: 'No se pudo cargar el pago. Actualiza la página.',
  language: 'Idioma',
  currency: 'Moneda',
  country: 'País',
  searchCountry: 'Buscar país',
  noCountry: 'No encontramos ese país',
  addCoupon: 'Añadir cupón de descuento',
  couponPh: 'CÓDIGO',
  apply: 'Aplicar',
  couponApplied: (c) => `${c} aplicado`,
  removeCoupon: 'Quitar cupón',
  couponInvalid: 'Cupón inválido',
  subtotal: 'Subtotal',
  discount: 'Descuento',
  total: 'Total',
  payByCard: 'con tarjeta',
  bumpsTitle: 'Aprovecha y llévalo con descuento',
  bumpsFlash: 'Oferta relámpago: solo en esta página',
  bumpAdded: '¡Añadido! Aseguraste esta oferta',
  bumpYes: (p) => `¡Sí! Quiero añadirlo por solo ${p}`,
  bumpAddedShort: 'Oferta añadida',
  bumpYesShort: 'Sí, quiero añadirlo también',
  extras: (n) => `${n} adicional${n === 1 ? '' : 'es'}`,
  buy: 'Finalizar compra',
  processing: 'Procesando el pago…',
  secureNote: 'Entorno seguro. Tus datos no se comparten.',
  guaranteeNote: 'Garantía de {d} días: si no te gusta, te devolvemos tu dinero.',
  sealSsl: ['Sitio seguro', 'SSL 256 bits'],
  sealCard: ['Pago', 'con Stripe'],
  sealData: ['Datos', 'protegidos'],
  footerProtected: 'Compra protegida · datos cifrados · pago seguro con Stripe',
  support: 'Soporte',
  errName: 'Escribe tu nombre completo',
  errSurname: 'Escribe nombre y apellido',
  errEmail: 'Escribe un correo válido',
  errPhoneIntl: 'Número incompleto',
  errPay: 'No pudimos iniciar el pago. Inténtalo de nuevo.',
  payTemporary: 'Hubo una falla temporal entre tu banco y el pago. No se te cobró nada: toca «Finalizar compra» de nuevo.',
  payReenter: 'Ingresa de nuevo los datos de tu tarjeta y toca «Finalizar compra». No se te cobró nada.',
  declineTip: 'Algunos bancos bloquean las compras internacionales. Habilítalas en la app de tu banco o prueba con otra tarjeta (de crédito funciona mejor).',
  debitTip: 'Muchas tarjetas de débito no aceptan compras internacionales o tienen un límite bajo. Prueba con una tarjeta de crédito, Apple Pay / Google Pay u otra tarjeta.',
  useOtherCard: 'Usar otra tarjeta',
  previewOnly: 'Vista previa: el pago funciona en el enlace publicado.',
  steps: ['Datos', 'Pago', 'Acceso'],
  orderId: 'Pedido ID',
  notFound: 'Pedido no encontrado.',
  approved: '¡Pago aprobado!',
  thanks: (name) => `¡Gracias${name ? `, ${name}` : ''}! Enviamos los datos de acceso a`,
  accessByEmail: 'El acceso se enviará por correo.',
  enterMembers: 'Entrar al área de miembros',
  accessNow: 'Acceder ahora',
  checkSpam: '¿No lo recibiste? Revisa la carpeta de spam o promociones.',
  waitingCard: 'Esperando el pago con tarjeta',
  amountDue: 'Importe a pagar',
  paymentTo: 'Pago a',
  payCard: 'Pagar con tarjeta',
  confirming: 'Confirmando tu pago…',
  cardSecure: 'Página de pago segura. Esta pantalla se actualiza sola cuando se apruebe el pago.',
  notApproved: 'Pago no aprobado',
  notApprovedText: 'Tu banco no aprobó la tarjeta. Prueba con otra tarjeta.',
  unavailable: 'Pedido no disponible',
  unavailableText: 'No pudimos completar este pedido.',
  backToCheckout: 'Volver al checkout',
  tryAgain: '¿Expiró el enlace de pago? Vuelve al checkout e inténtalo de nuevo.',
};

export const dict: Record<Lang, Dict> = { pt, en, es };
