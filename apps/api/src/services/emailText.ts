/**
 * Textos dos e-mails no idioma do comprador (pt, en, es).
 * Compra brasileira (Pix) continua em português, com os mesmos textos de antes.
 * Compra internacional (Stripe) usa o idioma em que a pessoa comprou no checkout (orders.fx.lang)
 * e mostra os valores na moeda que ela pagou (US$ ou €).
 */
import { fractionDigits, LOCAL_CURRENCIES, localeFor } from './currency.js';

export type MailLang = 'pt' | 'en' | 'es';

/** Idioma do e-mail a partir do pedido: só a compra internacional (Stripe) sai em outro idioma. */
export function mailLangOf(order: { provider?: string | null; fx?: { lang?: string | null } | null }): MailLang {
  if (order.provider !== 'stripe') return 'pt';
  const l = order.fx?.lang;
  return l === 'es' ? 'es' : l === 'pt' ? 'pt' : 'en';
}

/** Valor na moeda do comprador: "US$3.64" (en), "3,64 US$" (es), "3,38 €" (es). */
export function foreignMoney(cents: number, currency: string, lang: MailLang) {
  const locale = lang === 'es' ? 'es-ES' : lang === 'pt' ? 'pt-BR' : 'en-US';
  const cur = currency.toUpperCase();
  try {
    const d = fractionDigits(currency.toLowerCase()); // peso mexicano/argentino… sem centavos
    const s = new Intl.NumberFormat(localeFor(currency.toLowerCase(), lang) ?? locale, { style: 'currency', currency: cur, minimumFractionDigits: d, maximumFractionDigits: d }).format(cents / 100);
    // en-US mostra só "$": deixa claro que é dólar americano
    if (cur === 'USD' && lang === 'en') return s.replace(/^\$/, 'US$');
    // "$" sozinho (peso mexicano, chileno…) parece dólar: "$9.440 CLP"
    return LOCAL_CURRENCIES[currency.toLowerCase()] && /(^|[^A-Za-z])\$/.test(s) ? `${s} ${cur}` : s;
  } catch {
    return `${(cents / 100).toFixed(2)} ${cur}`;
  }
}

/** Link de volta ao checkout, já no idioma e na moeda do comprador (recuperação da compra internacional). */
export function checkoutReturnUrl(base: string, slug: string, lang: MailLang, currency: string) {
  return `${base}/c/${encodeURIComponent(slug)}?lang=${lang}&moeda=${currency.toLowerCase()}&utm_source=recovery&utm_medium=email`;
}

// ------------------------------------------------------------------ e-mail de acesso (entrega)
export const DELIVERY_TEXT = {
  pt: {
    htmlLang: 'pt-BR',
    yourProduct: 'seu produto',
    preheader: (p: string) => `Pagamento confirmado! Seu acesso a ${p} está aqui. Guarde este e-mail.`,
    tagMain: 'Seu produto',
    tagExtra: 'Adicional',
    btnMain: 'Acessar meu produto',
    btnExtra: 'Acessar agora',
    opensIn: (h: string) => `Abre no ${h}. `,
    copyLink: 'Se o botão não abrir, copie o link:',
    soon: 'O acesso a este item será enviado em breve neste e-mail.',
    soonText: 'O acesso será enviado em breve.',
    access: 'Acessar',
    title: 'Acesso liberado',
    badge: 'Pagamento aprovado',
    h1: (first: string) => (first ? `${first}, seu acesso está liberado` : 'Seu acesso está liberado'),
    intro: 'Obrigado pela compra! Seu Pix foi confirmado e abaixo está tudo o que você adquiriu. Clique no botão para acessar.',
    introText: 'Pagamento aprovado! Obrigado pela compra. Seus acessos:',
    membersTag: 'Área de membros',
    membersTitle: 'Seus dados de acesso',
    site: 'Site',
    email: 'E-mail',
    password: 'Senha',
    samePassword: 'a mesma que você já usa',
    membersNote: 'Lá ficam todos os seus produtos em um só lugar. Guarde estes dados. Você pode trocar a senha dentro da área de membros. Esqueceu? Na tela de login, toque em “Esqueci minha senha”.',
    membersTextTitle: 'ÁREA DE MEMBROS',
    tipsTitle: 'Dicas para não perder seu acesso',
    tip1: 'Guarde este e-mail ou marque com estrela.',
    tip2: 'No Google Drive, entre com sua conta Google para baixar ou salvar uma cópia.',
    tip3Before: 'Você também pode reabrir seus acessos ',
    tip3Link: 'nesta página',
    accessPageText: 'Seus acessos também ficam nesta página:',
    order: 'Pedido',
    paidWith: (money: string) => `${money} no Pix`,
    help: 'Alguma dúvida ou dificuldade para acessar? É só responder este e-mail que a gente ajuda.',
    helpText: 'Dúvidas? É só responder este e-mail.',
    footer: (host: string) => `Você recebeu este e-mail porque fez uma compra em ${host}.`,
    subject: (first: string, p: string) => `${first ? `${first}, seu` : 'Seu'} acesso a ${p} chegou`,
    secureDownload: 'download seguro',
  },
  en: {
    htmlLang: 'en',
    yourProduct: 'your product',
    preheader: (p: string) => `Payment confirmed! Your access to ${p} is here. Keep this email.`,
    tagMain: 'Your product',
    tagExtra: 'Extra',
    btnMain: 'Access my product',
    btnExtra: 'Access now',
    opensIn: (h: string) => `Opens in ${h}. `,
    copyLink: 'If the button does not open, copy the link:',
    soon: 'Access to this item will be sent to this email shortly.',
    soonText: 'Access will be sent shortly.',
    access: 'Access',
    title: 'Access granted',
    badge: 'Payment approved',
    h1: (first: string) => (first ? `${first}, your access is ready` : 'Your access is ready'),
    intro: 'Thank you for your purchase! Your payment was confirmed and below is everything you bought. Click the button to access it.',
    introText: 'Payment approved! Thank you for your purchase. Your access:',
    membersTag: 'Members area',
    membersTitle: 'Your login details',
    site: 'Site',
    email: 'Email',
    password: 'Password',
    samePassword: 'the one you already use',
    membersNote: 'All your products are kept in one place there. Keep these details. You can change your password inside the members area. Forgot it? On the login screen, tap “Forgot my password”.',
    membersTextTitle: 'MEMBERS AREA',
    tipsTitle: 'Tips so you never lose your access',
    tip1: 'Keep this email or star it.',
    tip2: 'On Google Drive, sign in with your Google account to download or save a copy.',
    tip3Before: 'You can also reopen your access ',
    tip3Link: 'on this page',
    accessPageText: 'Your access is also on this page:',
    order: 'Order',
    paidWith: (money: string) => `${money} by card`,
    help: 'Any questions or trouble accessing? Just reply to this email and we will help.',
    helpText: 'Questions? Just reply to this email.',
    footer: (host: string) => `You received this email because you made a purchase at ${host}.`,
    subject: (first: string, p: string) => `${first ? `${first}, your` : 'Your'} access to ${p} is here`,
    secureDownload: 'secure download',
  },
  es: {
    htmlLang: 'es',
    yourProduct: 'tu producto',
    preheader: (p: string) => `¡Pago confirmado! Tu acceso a ${p} está aquí. Guarda este correo.`,
    tagMain: 'Tu producto',
    tagExtra: 'Adicional',
    btnMain: 'Acceder a mi producto',
    btnExtra: 'Acceder ahora',
    opensIn: (h: string) => `Se abre en ${h}. `,
    copyLink: 'Si el botón no abre, copia el enlace:',
    soon: 'El acceso a este artículo se enviará pronto a este correo.',
    soonText: 'El acceso se enviará pronto.',
    access: 'Acceder',
    title: 'Acceso liberado',
    badge: 'Pago aprobado',
    h1: (first: string) => (first ? `${first}, tu acceso está liberado` : 'Tu acceso está liberado'),
    intro: '¡Gracias por tu compra! Tu pago fue confirmado y abajo está todo lo que adquiriste. Haz clic en el botón para acceder.',
    introText: '¡Pago aprobado! Gracias por tu compra. Tus accesos:',
    membersTag: 'Área de miembros',
    membersTitle: 'Tus datos de acceso',
    site: 'Sitio',
    email: 'Correo',
    password: 'Contraseña',
    samePassword: 'la misma que ya usas',
    membersNote: 'Allí están todos tus productos en un solo lugar. Guarda estos datos. Puedes cambiar la contraseña dentro del área de miembros. ¿La olvidaste? En la pantalla de inicio de sesión, toca “Olvidé mi contraseña”.',
    membersTextTitle: 'ÁREA DE MIEMBROS',
    tipsTitle: 'Consejos para no perder tu acceso',
    tip1: 'Guarda este correo o márcalo con una estrella.',
    tip2: 'En Google Drive, inicia sesión con tu cuenta de Google para descargar o guardar una copia.',
    tip3Before: 'También puedes volver a abrir tus accesos ',
    tip3Link: 'en esta página',
    accessPageText: 'Tus accesos también están en esta página:',
    order: 'Pedido',
    paidWith: (money: string) => `${money} con tarjeta`,
    help: '¿Alguna duda o dificultad para acceder? Solo responde este correo y te ayudamos.',
    helpText: '¿Dudas? Solo responde este correo.',
    footer: (host: string) => `Recibiste este correo porque hiciste una compra en ${host}.`,
    subject: (first: string, p: string) => `${first ? `${first}, tu` : 'Tu'} acceso a ${p} llegó`,
    secureDownload: 'descarga segura',
  },
} satisfies Record<MailLang, unknown>;

// ------------------------------------------------------------------ recuperação da compra internacional (cartão)
/** Textos da recuperação de quem não concluiu o pagamento com cartão (en/es; pt fica para o caso raro). */
export const CARD_RECOVERY_TEXT = {
  pt: {
    htmlLang: 'pt-BR',
    yourProduct: 'seu produto',
    preheader: (p: string) => `Seu pedido de ${p} está guardado. Leva menos de 1 minuto para concluir.`,
    hi: (first: string) => `Oi${first ? `, ${first}` : ''}! Tudo bem?`,
    declinedTip: '💳 Se o seu cartão foi recusado: muitos cartões de débito não aceitam compras internacionais ou têm limite baixo. Tente um cartão de crédito, Apple Pay / Google Pay ou outro cartão.',
    notDone: (p: string) => `Vi que você começou a compra de <b>${p}</b>, mas o pagamento não chegou a ser concluído. Pode ter sido o cartão ou a conexão. Acontece!`,
    keep: (price: string) => `Seu pedido continua disponível, no mesmo valor: <b>${price}</b>. O link abre o checkout direto:`,
    link: 'concluir minha compra agora',
    instant: ['Acesso na hora', 'assim que o pagamento é aprovado, o acesso chega neste e-mail.'],
    guarantee: (d: number) => [`Garantia de ${d} dias`, 'se não gostar, devolvemos 100% do valor.'],
    help: 'Se teve alguma dificuldade, é só responder este e-mail que eu te ajudo.',
    bye: 'Um abraço,',
    ignore: 'Se você já pagou, pode ignorar esta mensagem.',
    why: (host: string) => `Recebeu porque iniciou uma compra em ${host}.`,
    unsub: 'Não quero mais receber',
    textTitle: (first: string) => `${first ? `${first}, seu` : 'Seu'} pedido está guardado`,
    textPay: 'Concluir minha compra:',
    subject: (attempt: number, first: string, p: string) =>
      attempt === 3 ? `${first ? `${first}, seu` : 'Seu'} pedido de ${p} ainda está guardado` : attempt === 2 ? `${first ? `${first}, ainda` : 'Ainda'} dá tempo de garantir ${p}` : `${first ? `${first}, seu` : 'Seu'} pedido de ${p} ficou pendente`,
  },
  en: {
    htmlLang: 'en',
    yourProduct: 'your product',
    preheader: (p: string) => `Your order for ${p} is saved. It takes less than 1 minute to finish.`,
    hi: (first: string) => `Hi${first ? ` ${first}` : ''}! How are you?`,
    declinedTip: "💳 If your card was declined: many debit cards don't accept international purchases or have a low limit. Try a credit card, Apple Pay / Google Pay or another card.",
    notDone: (p: string) => `I noticed you started buying <b>${p}</b>, but the payment was not completed. It may have been the card or the connection. It happens!`,
    keep: (price: string) => `Your order is still available at the same price: <b>${price}</b>. This link opens the checkout directly:`,
    link: 'complete my purchase now',
    instant: ['Instant access', 'as soon as the payment is approved, your access arrives in this email.'],
    guarantee: (d: number) => [`${d}-day guarantee`, 'if you do not like it, we refund 100% of your money.'],
    help: 'If you had any trouble, just reply to this email and I will help you.',
    bye: 'Best regards,',
    ignore: 'If you have already paid, you can ignore this message.',
    why: (host: string) => `You received this because you started a purchase at ${host}.`,
    unsub: 'Unsubscribe',
    textTitle: (first: string) => `${first ? `${first}, your` : 'Your'} order is saved`,
    textPay: 'Complete my purchase:',
    subject: (attempt: number, first: string, p: string) =>
      attempt === 3 ? `${first ? `${first}, your` : 'Your'} order for ${p} is still saved` : attempt === 2 ? `${first ? `${first}, there` : 'There'} is still time to get ${p}` : `${first ? `${first}, your` : 'Your'} order for ${p} is pending`,
  },
  es: {
    htmlLang: 'es',
    yourProduct: 'tu producto',
    preheader: (p: string) => `Tu pedido de ${p} está guardado. Tardas menos de 1 minuto en completarlo.`,
    hi: (first: string) => `¡Hola${first ? `, ${first}` : ''}! ¿Qué tal?`,
    declinedTip: '💳 Si tu tarjeta fue rechazada: muchas tarjetas de débito no aceptan compras internacionales o tienen un límite bajo. Prueba con una tarjeta de crédito, Apple Pay / Google Pay u otra tarjeta.',
    notDone: (p: string) => `Vi que empezaste la compra de <b>${p}</b>, pero el pago no se completó. Pudo haber sido la tarjeta o la conexión. ¡Pasa!`,
    keep: (price: string) => `Tu pedido sigue disponible, al mismo precio: <b>${price}</b>. El enlace abre el checkout directamente:`,
    link: 'completar mi compra ahora',
    instant: ['Acceso inmediato', 'en cuanto se aprueba el pago, el acceso llega a este correo.'],
    guarantee: (d: number) => [`Garantía de ${d} días`, 'si no te gusta, te devolvemos el 100% del dinero.'],
    help: 'Si tuviste alguna dificultad, solo responde este correo y te ayudo.',
    bye: 'Un abrazo,',
    ignore: 'Si ya pagaste, puedes ignorar este mensaje.',
    why: (host: string) => `Lo recibiste porque iniciaste una compra en ${host}.`,
    unsub: 'No quiero recibir más',
    textTitle: (first: string) => `${first ? `${first}, tu` : 'Tu'} pedido está guardado`,
    textPay: 'Completar mi compra:',
    subject: (attempt: number, first: string, p: string) =>
      attempt === 3 ? `${first ? `${first}, tu` : 'Tu'} pedido de ${p} sigue guardado` : attempt === 2 ? `${first ? `${first}, todavía` : 'Todavía'} estás a tiempo de conseguir ${p}` : `${first ? `${first}, tu` : 'Tu'} pedido de ${p} quedó pendiente`,
  },
} satisfies Record<MailLang, unknown>;

/** Pedido internacional que teve o cartão recusado (gravado pelo webhook da Stripe). */
export const hadCardDecline = (order: { fx?: { decline?: unknown } | null }) => Boolean(order.fx?.decline);
