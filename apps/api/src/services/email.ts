import crypto from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env.js';
import { mailConfig } from './gateways.js';
import { escapeHtml, formatBRL, logger, supabase } from '../lib/core.js';
import { getSettings } from './settings.js';
import { CARD_RECOVERY_TEXT, DELIVERY_TEXT, checkoutReturnUrl, foreignMoney, hadCardDecline, mailLangOf, type MailLang } from './emailText.js';

// SMTP vem do painel (Integrações → E-mail) ou das variáveis; trocar no painel recria a conexão
// duas conexões separadas: e-mails importantes (entrega, recuperação, código) nunca esperam na fila do marketing
const transporters: Record<'priority' | 'marketing', { t: Transporter; key: string } | null> = { priority: null, marketing: null };
function getTransporter(kind: 'priority' | 'marketing' = 'priority') {
  const m = mailConfig();
  if (!m.configured) return null;
  let transporter = transporters[kind];
  if (!transporter || transporter.key !== m.key) {
    transporter = transporters[kind] = {
      key: m.key,
      t: nodemailer.createTransport({
        host: m.host,
        port: m.port,
        secure: m.secure,
        auth: { user: m.user, pass: m.pass },
        // conexão reaproveitada (antes abria uma nova a cada e-mail: mais lento e conta no limite da Hostinger)
        pool: true,
        maxConnections: kind === 'marketing' ? 1 : 2,
        maxMessages: 100,
        // sem isto o padrão é esperar até 2 min para conectar e 10 min sem resposta (o botão "Recuperar" ficava rodando)
        connectionTimeout: 15_000,
        greetingTimeout: 10_000,
        socketTimeout: 30_000,
      }),
    };
  }
  return transporter.t;
}
export const emailConfigured = () => mailConfig().configured;

function layout(title: string, inner: string, accent = '#0f766e') {
  return `<!doctype html><html lang="pt-BR"><body style="margin:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
  <table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb">
  <tr><td style="background:${accent};height:6px"></td></tr>
  <tr><td style="padding:32px 28px">
    <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3">${escapeHtml(title)}</h1>
    ${inner}
  </td></tr>
  <tr><td style="padding:16px 28px;background:#f9fafb;color:#6b7280;font-size:12px">Você recebeu este e-mail porque fez um pedido em ${escapeHtml(new URL(env.PUBLIC_URL).host)}.</td></tr>
  </table></td></tr></table></body></html>`;
}

/** Instruções do produto no e-mail: escapa o texto, deixa os links clicáveis e respeita as quebras de linha. */
export const noteHtml = (note: string, color: string) =>
  note
    .split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)])/)
    .map((part, i) => (i % 2 ? `<a href="${escapeHtml(part)}" target="_blank" style="color:${color};font-weight:600;word-break:break-word">${escapeHtml(part)}</a>` : escapeHtml(part).replace(/\r?\n/g, '<br>')))
    .join('');

const button = (href: string, label: string, color = '#16a34a') =>
  `<a href="${escapeHtml(href)}" style="display:inline-block;background:${color};color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:10px;font-size:15px">${escapeHtml(label)}</a>`;

type SendExtras = { text?: string; replyTo?: string; fromName?: string; headers?: Record<string, string> };

// ------------------------------------------------------------------ limite do servidor de e-mail (Hostinger)
/**
 * A Hostinger limita quantos e-mails saem por hora ("451 4.7.1 Ratelimit … exceeded"). Quando isso acontece, os
 * e-mails de MARKETING (lista, sequência, funil, oferta do Clube) param por 1 hora, para sobrar espaço para o que
 * importa: o e-mail de acesso de quem comprou, a recuperação do Pix e o código de login.
 */
const MARKETING_EVENTS = ['imported_email', 'funnel_upsell', 'funnel_downsell', 'funnel_last', 'club_offer', 'members_welcome'];
const isMarketing = (event: string) => MARKETING_EVENTS.includes(event);
let coolUntil = 0;
/** Intervalo mínimo entre dois e-mails de marketing: sem rajadas (era o que estourava o limite da Hostinger). */
export const marketingPacing = { gapMs: env.NODE_ENV === 'test' ? 0 : 6_000 };
let marketingTurn: Promise<void> = Promise.resolve();
let lastMarketingAt = 0;
/** Espera a vez do próximo e-mail de marketing (um de cada vez, com intervalo). */
function waitMarketingTurn() {
  const turn = marketingTurn.then(async () => {
    const wait = lastMarketingAt + marketingPacing.gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastMarketingAt = Date.now();
  });
  marketingTurn = turn.catch(() => {});
  return turn;
}
/**
 * A pausa também vale entre servidores e depois de reiniciar: olha no banco o último "limite excedido"
 * dos últimos 60 min (antes ficava só na memória e o marketing voltava logo).
 */
async function refreshCooldown(now = Date.now()) {
  const { data } = await supabase
    .from('integration_logs')
    .select('created_at, message')
    .eq('integration', 'email')
    .eq('ok', false)
    .gte('created_at', new Date(now - 60 * 60_000).toISOString())
    .order('created_at', { ascending: false })
    .limit(20);
  const hit = ((data ?? []) as any[]).find((l) => isRateLimitError(String(l.message ?? '')));
  if (hit) coolUntil = Math.max(coolUntil, new Date(hit.created_at).getTime() + 60 * 60_000);
}
/** Conexão com o servidor de e-mail caiu ou não respondeu (vale tentar de novo na hora, numa conexão nova). */
export const isConnectionError = (e: any) =>
  ['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(String(e?.code ?? '')) ||
  /connection closed|connection timeout|greeting never received|socket hang up|econnreset/i.test(String(e?.message ?? ''));
export const isRateLimitError = (msg: string) => /ratelimit|rate limit|4\.7\.1|too many (messages|recipients|connections)|sending limit|quota/i.test(msg);
/** Marketing em pausa por causa do limite do servidor? (até quando, ou null) */
export function marketingCooldown(now = Date.now()) {
  return coolUntil > now ? new Date(coolUntil).toISOString() : null;
}
/**
 * Quantos e-mails de marketing ainda podem sair nesta hora (limite configurável, padrão 150/h), para não
 * bater no limite do servidor e não atrasar o e-mail de acesso dos compradores. 0 em pausa.
 */
export async function marketingRoom(now = Date.now()) {
  await refreshCooldown(now).catch(() => {});
  if (marketingCooldown(now)) return 0;
  const { data } = await supabase.from('settings').select('value').eq('key', 'email_limits').maybeSingle();
  const perHour = Math.max(10, Math.min(2000, Number((data as any)?.value?.marketingPerHour) || 150));
  const { count } = await supabase.from('integration_logs').select('id', { count: 'exact', head: true }).eq('integration', 'email').in('event', MARKETING_EVENTS).gte('created_at', new Date(now - 3600_000).toISOString());
  return Math.max(0, perHour - (count ?? 0));
}

async function send(toRaw: string, subject: string, html: string, orderId: string | null, event: string, extras: SendExtras = {}) {
  // domínio digitado errado pelo cliente (gmail.con, g.mail.com, hormail.com…): envia para o endereço certo
  const { fixEmailDomain } = await import('./emailContacts.js');
  const to = fixEmailDomain(toRaw);
  const marketing = isMarketing(event);
  const t = getTransporter(marketing ? 'marketing' : 'priority');
  if (!t) {
    await supabase.from('integration_logs').insert({ integration: 'email', order_id: orderId, event, ok: false, message: 'SMTP não configurado' });
    return false;
  }
  if (marketing) {
    // limite estourou enquanto este lote esperava: não envia (fica para depois)
    if (marketingCooldown()) return false;
    await waitMarketingTurn();
  }
  const logSent = async () => {
    await supabase.from('integration_logs').insert({ integration: 'email', order_id: orderId, event, ok: true, message: 'enviado' });
    return true;
  };
  try {
    const fromAddr = mailConfig().from;
    const mail = {
      from: { name: extras.fromName || mailConfig().fromName, address: fromAddr },
      to,
      subject,
      html,
      // Message-ID no domínio do remetente (alinhado ao SPF/DKIM) — ids de outro domínio pesam no filtro de spam
      messageId: `<${crypto.randomUUID()}@${fromAddr.split('@')[1] ?? 'localhost'}>`,
      // versão em texto puro: e-mail só com HTML pontua mal nos filtros de spam
      text: extras.text ?? htmlToText(html),
      ...(extras.replyTo ? { replyTo: extras.replyTo } : {}),
      ...(extras.headers ? { headers: extras.headers } : {}),
    };
    try {
      await t.sendMail(mail);
    } catch (e: any) {
      // conexão caiu (a Hostinger fecha a conexão reaproveitada): tenta de novo em 2 s numa conexão nova,
      // em vez de esperar o reenvio automático (que levava de 3 a 11 minutos para o cliente receber o acesso)
      if (isConnectionError(e)) {
        await new Promise((r) => setTimeout(r, env.NODE_ENV === 'test' ? 0 : 2_000));
        await t.sendMail({ ...mail, messageId: `<${crypto.randomUUID()}@${fromAddr.split('@')[1] ?? 'localhost'}>` });
        return logSent();
      }
      // e-mail importante bateu no limite: o marketing para na hora e ele tenta de novo uma vez, 20 s depois
      if (marketing || !isRateLimitError(String(e?.message ?? ''))) throw e;
      coolUntil = Date.now() + 60 * 60_000;
      await new Promise((r) => setTimeout(r, env.NODE_ENV === 'test' ? 0 : 20_000));
      await t.sendMail({ ...mail, messageId: `<${crypto.randomUUID()}@${fromAddr.split('@')[1] ?? 'localhost'}>` });
    }
    return logSent();
  } catch (e: any) {
    logger.error({ err: e?.message, orderId }, 'Falha ao enviar e-mail');
    // limite do servidor: segura o marketing por 1 hora (o e-mail de acesso continua tentando)
    if (isRateLimitError(String(e?.message ?? ''))) coolUntil = Date.now() + 60 * 60_000;
    await supabase.from('integration_logs').insert({ integration: 'email', order_id: orderId, event, ok: false, message: String(e?.message ?? e).slice(0, 300) });
    return false;
  }
}

function htmlToText(html: string) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<(br|\/p|\/div|\/h1|\/tr|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

// ------------------------------------------------------------------ rastreio do e-mail (abertura e clique)
/**
 * Abertura: imagem invisível de 1 pixel. Clique: o link passa pelo nosso servidor, grava o clique e redireciona.
 * Tudo assinado (HMAC), para ninguém forjar cliques nem usar o link para mandar para outro site.
 * A abertura é aproximada (iPhone e Gmail às vezes carregam a imagem sozinhos); o clique é preciso.
 */
const trackHmac = (s: string) => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update(`track:${s}`).digest('base64url').slice(0, 22);
const b64 = (s: string) => Buffer.from(s).toString('base64url');
export const openPixelUrl = (ref: string) => `${env.PUBLIC_URL}/api/public/e/o/${b64(ref)}.${trackHmac(`o|${ref}`)}.gif`;
export const clickUrl = (ref: string, url: string) => `${env.PUBLIC_URL}/api/public/e/c/${b64(ref)}.${trackHmac(`c|${ref}|${url}`)}?u=${encodeURIComponent(url)}`;
/** Confere o token do rastreio; devolve o ref (ex.: "imp-<contato>") ou null. */
export function readTrackToken(kind: 'o' | 'c', token: string, url = '') {
  const m = /^([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{22})(?:\.gif)?$/.exec(token);
  if (!m) return null;
  const ref = Buffer.from(m[1], 'base64url').toString();
  const good = trackHmac(kind === 'o' ? `o|${ref}` : `c|${ref}|${url}`);
  return crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(good)) ? ref : null;
}
/** Troca os links do nosso site por links rastreados e põe o pixel de abertura (o descadastro fica sem rastreio). */
export function withTracking(html: string, ref: string) {
  const base = env.PUBLIC_URL.replace(/\/$/, '');
  const out = html.replace(/href="([^"]+)"/g, (all, raw: string) => {
    const url = raw.replace(/&amp;/g, '&');
    if (!url.startsWith(`${base}/`) || url.includes('/api/public/unsubscribe')) return all;
    return `href="${escapeHtml(clickUrl(ref, url))}"`;
  });
  const pixel = `<img src="${escapeHtml(openPixelUrl(ref))}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0">`;
  return out.includes('</body>') ? out.replace('</body>', `${pixel}</body>`) : out + pixel;
}

// ------------------------------------------------------------------ descadastro (exigido por Gmail/Yahoo para e-mails em volume)
export const unsubscribeSig = (email: string) => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update(`unsub:${email.toLowerCase()}`).digest('hex').slice(0, 32);
export const unsubscribeUrl = (email: string) => `${env.PUBLIC_URL}/api/public/unsubscribe?e=${encodeURIComponent(email.toLowerCase())}&s=${unsubscribeSig(email)}`;
export async function isUnsubscribed(email: string) {
  const { count } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('type', 'email_unsubscribe').eq('session_id', email.toLowerCase());
  return (count ?? 0) > 0;
}
export async function unsubscribe(email: string) {
  if (await isUnsubscribed(email)) return;
  await supabase.from('events').insert({ type: 'email_unsubscribe', session_id: email.toLowerCase(), data: {} });
}

export interface DeliveryItem {
  name: string;
  url: string | null;
  note: string | null;
  image?: string | null;
  kind?: string;
}

export interface DeliveryEmailInput {
  orderId: string;
  orderCode: string; // ID de 7 dígitos (o mesmo do painel)
  to: string;
  name: string;
  items: DeliveryItem[];
  accessUrl: string;
  totalCents?: number;
  accent?: string;
  /** produto entregue pela área de membros: dados de login do aluno */
  members?: { loginUrl: string; email: string; password: string | null } | null;
  /** idioma do comprador (compra internacional); sem isso, português */
  lang?: MailLang;
  /** valor pago já formatado na moeda do comprador (ex.: "US$3.64"); sem isso, R$ do totalCents */
  paidMoney?: string | null;
}

const prettyHost = (url: string, secure = 'download seguro') => {
  try {
    const h = new URL(url).hostname.replace(/^www\./, '');
    if (/drive\.google|docs\.google/.test(h)) return 'Google Drive';
    if (/supabase\.co$/.test(h)) return secure;
    return h;
  } catch {
    return '';
  }
};

/**
 * Entrega após o pagamento aprovado: nome do cliente, link de acesso (Drive/arquivo) de cada
 * produto em destaque, link em texto (caso o botão não abra), resumo do pedido e suporte.
 * Compra internacional: textos no idioma do comprador e valor na moeda paga.
 */
export async function sendDeliveryEmail(p: DeliveryEmailInput) {
  const t = DELIVERY_TEXT[p.lang ?? 'pt'];
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const first = escapeHtml(firstRaw);
  const accent = /^#[0-9a-f]{6}$/i.test(p.accent ?? '') ? p.accent! : '#16a34a';
  const main = p.items[0];
  const mainName = main?.name ?? t.yourProduct;
  const preheader = t.preheader(mainName);
  const money = p.paidMoney ?? (p.totalCents ? formatBRL(p.totalCents) : null);
  const host = escapeHtml(new URL(env.PUBLIC_URL).host);

  const cards = p.items
    .map((i, idx) => {
      const name = escapeHtml(i.name);
      const host = i.url ? prettyHost(i.url, t.secureDownload) : '';
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:14px;margin:0 0 14px">
        <tr><td style="padding:16px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
            ${i.image ? `<td width="68" valign="top"><img src="${escapeHtml(i.image)}" width="56" height="56" alt="" style="display:block;width:56px;height:56px;border-radius:10px;object-fit:cover;border:1px solid #e5e7eb"></td>` : ''}
            <td valign="top">
              <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${accent}">${idx === 0 ? t.tagMain : t.tagExtra}</p>
              <p style="margin:3px 0 0;font-size:16px;font-weight:700;color:#111827">${name}</p>
              ${i.note ? `<p style="margin:6px 0 0;font-size:14px;line-height:1.5;color:#4b5563">${noteHtml(i.note, accent)}</p>` : ''}
            </td>
          </tr></table>
          ${
            i.url
              ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:14px"><tr><td bgcolor="${accent}" style="border-radius:10px">
                  <a href="${escapeHtml(i.url)}" target="_blank" style="display:inline-block;padding:13px 26px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px">${idx === 0 ? t.btnMain : t.btnExtra}</a>
                </td></tr></table>
                <p style="margin:10px 0 0;font-size:12px;line-height:1.5;color:#6b7280">${host ? escapeHtml(t.opensIn(host)) : ''}${t.copyLink}<br><a href="${escapeHtml(i.url)}" style="color:${accent};word-break:break-all">${escapeHtml(i.url)}</a></p>`
              : `<p style="margin:12px 0 0;font-size:14px;color:#6b7280">${t.soon}</p>`
          }
        </td></tr>
      </table>`;
    })
    .join('');

  const bullet = '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:#9ca3af;vertical-align:middle;margin-right:8px"></span>';
  const html = `<!doctype html><html lang="${t.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${t.title}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;border:1px solid #e5e7eb">
  <tr><td style="padding:28px 28px 6px">
    <p style="margin:0 0 14px;font-size:13px;color:#6b7280">${escapeHtml(storeName)}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 14px"><tr><td style="background:${accent}1a;border-radius:999px;padding:6px 12px;font-size:13px;font-weight:700;color:${accent}"><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${accent};vertical-align:middle;margin-right:8px"></span>${t.badge}</td></tr></table>
    <h1 style="margin:0 0 10px;font-size:23px;line-height:1.3;color:#111827">${t.h1(first)}</h1>
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#374151">${t.intro}</p>
  </td></tr>
  <tr><td style="padding:0 28px">${cards}</td></tr>
  ${
    p.members
      ? `<tr><td style="padding:0 28px 8px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:2px solid ${accent};border-radius:14px"><tr><td style="padding:18px">
      <p style="margin:0;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${accent}">${t.membersTag}</p>
      <p style="margin:4px 0 12px;font-size:16px;font-weight:700;color:#111827">${t.membersTitle}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:15px;line-height:1.8;color:#111827">
        <tr><td style="color:#6b7280;padding-right:12px">${t.site}</td><td><a href="${escapeHtml(p.members.loginUrl)}" style="color:${accent};word-break:break-all">${escapeHtml(p.members.loginUrl)}</a></td></tr>
        <tr><td style="color:#6b7280;padding-right:12px">${t.email}</td><td><b>${escapeHtml(p.members.email)}</b></td></tr>
        <tr><td style="color:#6b7280;padding-right:12px">${t.password}</td><td>${p.members.password ? `<b style="font-family:Menlo,Consolas,monospace;font-size:16px;letter-spacing:.04em">${escapeHtml(p.members.password)}</b>` : t.samePassword}</td></tr>
      </table>
      <p style="margin:12px 0 0;font-size:13px;line-height:1.5;color:#6b7280">${t.membersNote}</p>
    </td></tr></table>
  </td></tr>`
      : ''
  }
  <tr><td style="padding:6px 28px 4px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;border-radius:12px"><tr><td style="padding:14px 16px;font-size:14px;line-height:1.7;color:#374151">
      <b style="color:#111827">${t.tipsTitle}</b><br>
      ${bullet}${t.tip1}<br>
      ${bullet}${t.tip2}<br>
      ${bullet}${t.tip3Before}<a href="${escapeHtml(p.accessUrl)}" style="color:${accent}">${t.tip3Link}</a>.
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:18px 28px 26px">
    <p style="margin:0;font-size:13px;line-height:1.7;color:#6b7280">${t.order} <b style="color:#374151">ID: ${escapeHtml(p.orderCode)}</b>${money ? ` · ${escapeHtml(t.paidWith(money))}` : ''}</p>
    <p style="margin:10px 0 0;font-size:14px;line-height:1.6;color:#374151">${t.help}</p>
  </td></tr>
</table>
<p style="max-width:560px;margin:16px auto 0;font-size:11px;line-height:1.6;color:#9ca3af;text-align:center">
  ${escapeHtml(storeName)}${store.document ? ` · ${escapeHtml(store.document)}` : ''}<br>
  ${t.footer(host)}
</p>
</td></tr></table></body></html>`;

  const text = [
    t.h1(firstRaw),
    '',
    t.introText,
    '',
    ...p.items.flatMap((i) => [`> ${i.name}`, ...(i.note ? [i.note] : []), i.url ? `${t.access}: ${i.url}` : t.soonText, '']),
    ...(p.members ? [t.membersTextTitle, `${t.site}: ${p.members.loginUrl}`, `${t.email}: ${p.members.email}`, `${t.password}: ${p.members.password ?? t.samePassword}`, ''] : []),
    `${t.accessPageText} ${p.accessUrl}`,
    '',
    `${t.order} ID: ${p.orderCode}${money ? ` · ${t.paidWith(money)}` : ''}`,
    t.helpText,
    '',
    '--',
    storeName,
  ].join('\n');

  return send(p.to, t.subject(firstRaw, mainName), html, p.orderId, 'delivery', {
    text,
    fromName: storeName,
    replyTo: store.supportEmail || undefined,
    headers: { 'X-Entity-Ref-ID': p.orderId },
  });
}

export interface RecoveryEmailInput {
  /** null = quem preencheu o checkout internacional e saiu sem clicar em pagar (não há pedido) */
  orderId: string | null;
  /** nome do registro no log (padrão: recovery) */
  event?: string;
  to: string;
  name: string;
  productName: string;
  productImage?: string | null;
  extras?: string[]; // order bumps incluídos
  totalCents: number;
  url: string;
  accent?: string;
  guaranteeDays?: number;
  /** 2 ou 3 = lembrete seguinte (assunto diferente, para não parecer e-mail repetido) */
  attempt?: number;
  /** compra internacional com cartão: texto sem Pix, no idioma do comprador e com o valor na moeda dele */
  card?: { lang: MailLang; price: string; declined?: boolean } | null;
}

/**
 * Recuperação de Pix pendente.
 * Persuasão honesta (sem CAPS, sem "URGENTE", sem prazo falso) + boas práticas de entrega:
 * assunto pessoal, pré-cabeçalho, versão texto, Reply-To de suporte, List-Unsubscribe (1 clique),
 * pouco HTML/imagem e um único link principal.
 */
export async function sendRecoveryEmail(p: RecoveryEmailInput) {
  if (await isUnsubscribed(p.to)) {
    await supabase.from('integration_logs').insert({ integration: 'email', order_id: p.orderId, event: 'recovery', ok: false, message: 'cliente pediu para não receber e-mails' });
    return false;
  }
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const first = escapeHtml(firstRaw);
  const product = escapeHtml(p.productName);
  const accent = /^#[0-9a-f]{6}$/i.test(p.accent ?? '') ? p.accent! : '#16a34a';
  const price = formatBRL(p.totalCents);
  const unsub = unsubscribeUrl(p.to);
  const guarantee = p.guaranteeDays && p.guaranteeDays > 0 ? p.guaranteeDays : null;
  const preheader = `Seu pedido de ${p.productName} está guardado. Pelo Pix, leva menos de 1 minuto para concluir.`;
  if (p.card) return sendCardRecovery(p, p.card, { storeName, firstRaw, accent, unsub, guarantee, supportEmail: store.supportEmail });

  // Estilo pessoal (parece escrito por uma pessoa: sem cabeçalho de loja, sem cartão, sem botão grande).
  // É o formato que o Gmail costuma deixar na caixa Principal em vez de "Atualizações"/"Promoções".
  const benefits = [
    ['Acesso na hora', 'assim que o Pix é confirmado, o acesso chega neste e-mail.'],
    ...(guarantee ? [[`Garantia de ${guarantee} dias`, 'se não gostar, devolvemos 100% do valor.']] : []),
  ];
  const para = (t: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:#1f2937">${t}</p>`;
  const extrasTxt = p.extras?.length ? ` + ${p.extras.map(escapeHtml).join(', ')}` : '';
  const link = `<a href="${escapeHtml(p.url)}" style="color:${accent};font-weight:700">pagar meu Pix agora</a>`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${product}</title></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:20px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td>
${para(`Oi${first ? `, ${first}` : ''}! Tudo bem?`)}
${para(`Vi que você gerou o Pix de <b>${product}</b>${extrasTxt}, mas o pagamento não chegou a ser concluído. Pode ter sido o tempo do Pix ou o app do banco. Acontece!`)}
${para(`Seu pedido continua guardado, no mesmo valor: <b>${price}</b>. O link abre o seu Pix direto (se tiver vencido, um novo é gerado na hora):`)}
${para(`👉 ${link}`)}
${benefits.map(([t, d]) => para(`<b>${escapeHtml(t)}</b>: ${escapeHtml(d)}`)).join('')}
${para('Se teve alguma dificuldade, é só responder este e-mail que eu te ajudo.')}
${para(`Um abraço,<br>${escapeHtml(storeName)}`)}
<p style="margin:28px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">Se você já pagou, pode ignorar esta mensagem. Recebeu porque iniciou uma compra em ${escapeHtml(new URL(env.PUBLIC_URL).host)}. <a href="${escapeHtml(unsub)}" style="color:#9ca3af">Não quero mais receber</a>.</p>
</td></tr></table></td></tr></table></body></html>`;

  const text = [
    `${firstRaw ? `${firstRaw}, seu` : 'Seu'} pedido está guardado`,
    '',
    `Vimos que você gerou o Pix para ${p.productName}, mas o pagamento ainda não foi concluído.`,
    '',
    `${p.productName}${p.extras?.length ? ` + ${p.extras.join(', ')}` : ''}: ${price} à vista no Pix`,
    '',
    `Pagar meu Pix: ${p.url}`,
    '(seu Pix abre direto; se tiver vencido, um novo é gerado na hora)',
    '',
    ...benefits.map(([t, d]) => `- ${t}: ${d}`),
    '',
    'Teve alguma dificuldade para pagar? É só responder este e-mail.',
    'Se você já pagou, pode ignorar esta mensagem.',
    '',
    '--',
    storeName,
    `Não quero mais receber estes e-mails: ${unsub}`,
  ].join('\n');

  const from = mailConfig().from;
  const subject =
    p.attempt === 3
      ? `${firstRaw ? `${firstRaw}, seu` : 'Seu'} pedido de ${p.productName} ainda está guardado`
      : p.attempt === 2
        ? `${firstRaw ? `${firstRaw}, ainda` : 'Ainda'} dá tempo de garantir ${p.productName}`
        : `${firstRaw ? `${firstRaw}, seu` : 'Seu'} pedido de ${p.productName} ficou pendente`;
  return send(p.to, subject, html, p.orderId, p.attempt && p.attempt > 1 ? `recovery_${p.attempt}` : 'recovery', {
    text,
    fromName: storeName,
    replyTo: store.supportEmail || undefined,
    headers: {
      'List-Unsubscribe': `<${unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Entity-Ref-ID': p.orderId ?? crypto.randomUUID(), // evita que o Gmail agrupe/oculte e-mails diferentes
    },
  });
}

/**
 * Recuperação da compra internacional (cartão pela Stripe): mesmo estilo pessoal da recuperação do Pix,
 * mas no idioma do comprador, com o valor na moeda dele e o link de volta ao checkout (não à página do Pix).
 */
async function sendCardRecovery(
  p: RecoveryEmailInput,
  card: { lang: MailLang; price: string; declined?: boolean },
  c: { storeName: string; firstRaw: string; accent: string; unsub: string; guarantee: number | null; supportEmail?: string | null },
) {
  const t = CARD_RECOVERY_TEXT[card.lang];
  const first = escapeHtml(c.firstRaw);
  const product = escapeHtml(p.productName);
  const host = escapeHtml(new URL(env.PUBLIC_URL).host);
  const benefits = [t.instant, ...(c.guarantee ? [t.guarantee(c.guarantee)] : [])];
  const para = (x: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:#1f2937">${x}</p>`;
  const extrasTxt = p.extras?.length ? ` + ${p.extras.map(escapeHtml).join(', ')}` : '';
  const html = `<!doctype html><html lang="${t.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${product}</title></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(t.preheader(p.productName))}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:20px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td>
${para(t.hi(first))}
${para(t.notDone(product + extrasTxt))}
${card.declined ? para(escapeHtml(t.declinedTip)) : ''}
${para(t.keep(escapeHtml(card.price)))}
${para(`👉 <a href="${escapeHtml(p.url)}" style="color:${c.accent};font-weight:700">${t.link}</a>`)}
${benefits.map(([a, b]) => para(`<b>${escapeHtml(a)}</b>: ${escapeHtml(b)}`)).join('')}
${para(t.help)}
${para(`${t.bye}<br>${escapeHtml(c.storeName)}`)}
<p style="margin:28px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">${t.ignore} ${t.why(host)} <a href="${escapeHtml(c.unsub)}" style="color:#9ca3af">${t.unsub}</a>.</p>
</td></tr></table></td></tr></table></body></html>`;

  const text = [
    t.textTitle(c.firstRaw),
    '',
    `${p.productName}${p.extras?.length ? ` + ${p.extras.join(', ')}` : ''}: ${card.price}`,
    '',
    ...(card.declined ? [t.declinedTip, ''] : []),
    `${t.textPay} ${p.url}`,
    '',
    ...benefits.map(([a, b]) => `- ${a}: ${b}`),
    '',
    t.help,
    t.ignore,
    '',
    '--',
    c.storeName,
    `${t.unsub}: ${c.unsub}`,
  ].join('\n');

  const from = mailConfig().from;
  return send(p.to, t.subject(p.attempt ?? 1, c.firstRaw, p.productName), html, p.orderId, p.event ?? (p.attempt && p.attempt > 1 ? `recovery_${p.attempt}` : 'recovery'), {
    text,
    fromName: c.storeName,
    replyTo: c.supportEmail || undefined,
    headers: {
      'List-Unsubscribe': `<${c.unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Entity-Ref-ID': p.orderId ?? crypto.randomUUID(),
    },
  });
}

/** Monta e envia a recuperação de um pedido (usado pela rotina automática e pelo botão manual). */
export async function sendRecoveryForOrder(o: any, attempt = 1) {
  const main = o.items?.find((i: any) => i.kind === 'main');
  // compra internacional (cartão): idioma e moeda do comprador; nomes traduzidos vêm de fx.lines (produto + bumps)
  const fx = o.provider === 'stripe' && o.fx?.currency && o.fx.currency !== 'brl' ? o.fx : null;
  const lang = mailLangOf(o);
  const lines: string[] = fx ? (fx.lines ?? []).map((l: any) => String(l.name)) : [];
  return sendRecoveryEmail({
    orderId: o.id,
    to: o.customer.email,
    name: o.customer.name ?? '',
    productName: lines[0] ?? main?.name ?? (fx ? CARD_RECOVERY_TEXT[lang].yourProduct : 'seu produto'),
    productImage: main?.product?.image_url ?? o.checkout?.theme?.mockupUrl ?? null,
    extras: fx ? lines.slice(1) : (o.items ?? []).filter((i: any) => i.kind === 'bump').map((i: any) => i.name),
    totalCents: o.total_cents,
    card: fx ? { lang, price: foreignMoney(fx.total, fx.currency, lang), declined: hadCardDecline(o) } : null,
    url: fx && o.checkout?.slug ? checkoutReturnUrl(env.PUBLIC_URL, o.checkout.slug, lang, fx.currency) : `${env.PUBLIC_URL}/pedido/${o.public_token}?utm_source=recovery&utm_medium=email`,
    accent: o.checkout.theme?.primaryColor,
    guaranteeDays: o.checkout.theme?.guaranteeDays ?? 7,
    attempt,
  });
}

export const RECOVERY_ORDER_SELECT = 'id, status, public_token, total_cents, provider, fx, customer_id, created_at, customer:customers(name, email), checkout:checkouts(slug, theme), items:order_items(kind, name, product:products(image_url))';

export async function testEmail(to: string) {
  const t = getTransporter();
  if (!t) return { ok: false, message: 'SMTP não configurado' };
  try {
    await t.verify();
    await t.sendMail({
      from: { name: mailConfig().fromName, address: mailConfig().from },
      to,
      subject: 'Teste de e-mail do checkout',
      html: layout('Tudo certo!', '<p>O envio de e-mails do seu checkout está funcionando.</p>'),
    });
    return { ok: true, message: `E-mail de teste enviado para ${to}` };
  } catch (e: any) {
    return { ok: false, message: String(e?.message ?? e) };
  }
}

/** Avisa o dono que chegou um pedido de cadastro (se o SMTP estiver configurado). */
export async function sendAccessRequestNotice(to: string, r: { name: string; email: string; phone?: string | null; company?: string | null; message?: string | null }) {
  const t = getTransporter();
  if (!t) return false;
  const rows = [
    ['Nome', r.name],
    ['E-mail', r.email],
    ['WhatsApp', r.phone],
    ['Empresa / projeto', r.company],
    ['Mensagem', r.message],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="padding:6px 0;color:#6b7280;width:150px">${k}</td><td style="padding:6px 0">${escapeHtml(String(v))}</td></tr>`)
    .join('');
  const html = layout('Novo pedido de cadastro', `<p style="font-size:15px;line-height:1.6">Alguém pediu acesso ao painel. Aprove ou recuse em <b>Configurações → Equipe</b>.</p><table role="presentation" style="font-size:14px;margin-top:12px">${rows}</table><p style="margin:24px 0">${button(`${env.PUBLIC_URL}/admin/configuracoes?tab=equipe`, 'Ver pedido', '#2563eb')}</p>`, '#2563eb');
  try {
    await t.sendMail({ from: { name: mailConfig().fromName, address: mailConfig().from }, to, subject: `Pedido de cadastro: ${r.name}`, html, replyTo: r.email });
    return true;
  } catch (e: any) {
    logger.warn({ err: e?.message }, 'Aviso de cadastro não enviado');
    return false;
  }
}

/** Código de acesso da área de membros (6 dígitos, vale 15 min). */
export async function sendMemberCode(to: string, name: string, code: string) {
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const first = escapeHtml((name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase()));
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Seu código de acesso</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;border:1px solid #e5e7eb">
<tr><td style="padding:28px">
  <p style="margin:0 0 6px;font-size:13px;color:#6b7280">${escapeHtml(storeName)}</p>
  <h1 style="margin:0 0 12px;font-size:20px;color:#111827">${first ? `${first}, seu` : 'Seu'} código de acesso</h1>
  <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#374151">Use o código abaixo para entrar na área de membros. Ele vale por 15 minutos.</p>
  <p style="margin:0 0 18px;font-size:32px;font-weight:700;letter-spacing:8px;color:#111827;text-align:center">${escapeHtml(code)}</p>
  <p style="margin:0;font-size:13px;color:#6b7280">Se você não pediu este código, pode ignorar este e-mail.</p>
</td></tr></table></td></tr></table></body></html>`;
  const text = `${first ? `${first}, seu` : 'Seu'} código de acesso à área de membros: ${code}\nEle vale por 15 minutos.\nSe você não pediu este código, ignore este e-mail.\n\n--\n${storeName}`;
  return send(to, `Seu código de acesso: ${code}`, html, null as any, 'member_code', { text, fromName: storeName, replyTo: store.supportEmail || undefined });
}

/** Avisos da assinatura mensal (Pix Automático): renovação, mensalidade paga, acesso vencendo/expirado. */
export async function sendSubscriptionEmail(p: { to: string; name: string; orderId: string | null; event: string; subject: string; title: string; paragraphs: string[]; cta?: { label: string; url: string } | null }) {
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const first = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const inner = `${p.paragraphs.map((t) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#374151">${escapeHtml(t)}</p>`).join('')}${p.cta ? `<p style="margin:20px 0 6px">${button(p.cta.url, p.cta.label)}</p>` : ''}`;
  const html = layout(first ? `${first}, ${p.title.charAt(0).toLowerCase()}${p.title.slice(1)}` : p.title, inner);
  return send(p.to, p.subject, html, p.orderId as any, p.event, { fromName: storeName, replyTo: store.supportEmail || undefined });
}

/**
 * Aviso da área de membros para quem comprou ANTES dela existir: dados de acesso + botão que entra direto
 * (link do pedido pago). Vai pela fila de marketing (cadência e limite por hora) e respeita o descadastro.
 */
export interface MembersWelcomeEmail { to: string; name: string; customerId: string; orderId: string; enterUrl: string; loginUrl: string; password: string | null }
export function buildMembersWelcomeEmail(p: MembersWelcomeEmail, storeName: string, accent = '#16a34a') {
  const first = (p.name.trim().split(/\s+/)[0] ?? '').toLowerCase().replace(/^./, (c) => c.toUpperCase());
  const unsub = unsubscribeUrl(p.to);
  const pass = p.password ? `<b style="font-family:Menlo,Consolas,monospace;font-size:16px;letter-spacing:.04em">${escapeHtml(p.password)}</b>` : 'a mesma que você já usa';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>Área de membros</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">Agora todos os seus materiais ficam em um só lugar. Seus dados de acesso estão aqui.${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:16px;border:1px solid #e5e7eb">
  <tr><td style="padding:28px 28px 8px">
    <p style="margin:0 0 6px;font-size:13px;color:#6b7280">${escapeHtml(storeName)}</p>
    <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#111827">${first ? `Olá, ${escapeHtml(first)}! ` : ''}Sua área de membros chegou 🎉</h1>
    <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#374151">Agora todos os materiais que você comprou ficam em um só lugar. É só entrar e tocar em <b>“Acessar”</b>. Se um dia perder o e-mail da compra, seus produtos continuam lá.</p>
  </td></tr>
  <tr><td style="padding:0 28px 8px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:2px solid ${accent};border-radius:14px"><tr><td style="padding:18px">
      <p style="margin:0 0 10px;font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${accent}">Seus dados de acesso</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:15px;line-height:1.8;color:#111827">
        <tr><td style="color:#6b7280;padding-right:12px">Site</td><td><a href="${escapeHtml(p.loginUrl)}" style="color:${accent};word-break:break-all">${escapeHtml(p.loginUrl)}</a></td></tr>
        <tr><td style="color:#6b7280;padding-right:12px">E-mail</td><td><b>${escapeHtml(p.to)}</b></td></tr>
        <tr><td style="color:#6b7280;padding-right:12px">Senha</td><td>${pass}</td></tr>
      </table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:18px 28px 6px"><a href="${escapeHtml(p.enterUrl)}" style="display:inline-block;background:${accent};color:#fff;text-decoration:none;font-weight:700;padding:14px 26px;border-radius:12px;font-size:16px">Entrar na área de membros</a></td></tr>
  <tr><td style="padding:6px 28px 24px"><p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280">O botão já entra direto, sem senha. Lá dentro também tem <b>ofertas exclusivas para clientes</b>, com preço especial. Você pode trocar a senha na própria área.</p></td></tr>
  <tr><td style="padding:16px 28px;background:#f9fafb;border-radius:0 0 16px 16px;color:#6b7280;font-size:12px;line-height:1.5">Você recebeu este e-mail porque comprou em ${escapeHtml(new URL(env.PUBLIC_URL).host)}. <a href="${escapeHtml(unsub)}" style="color:#6b7280">Não quero mais receber</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const text = [`${first ? `Olá, ${first}! ` : ''}Sua área de membros chegou.`, 'Agora todos os materiais que você comprou ficam em um só lugar.', '', `Entrar direto: ${p.enterUrl}`, '', 'Seus dados de acesso', `Site: ${p.loginUrl}`, `E-mail: ${p.to}`, `Senha: ${p.password ?? 'a mesma que você já usa'}`, '', `Não quero mais receber: ${unsub}`].join('\n');
  return { subject: `${first ? `${first}, sua` : 'Sua'} área de membros chegou 🎉`, html, text };
}
export async function sendMembersWelcomeEmail(p: MembersWelcomeEmail) {
  if (await isUnsubscribed(p.to)) return false;
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const ref = `mw-${p.customerId}`;
  const built = buildMembersWelcomeEmail(p, storeName);
  const unsub = unsubscribeUrl(p.to);
  const from = mailConfig().from;
  return send(p.to, built.subject, withTracking(built.html, ref), p.orderId, 'members_welcome', {
    text: built.text,
    fromName: storeName,
    replyTo: store.supportEmail || undefined,
    headers: { 'List-Unsubscribe': `<${unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Entity-Ref-ID': ref },
  });
}

/**
 * Oferta do Clube por e-mail (algumas horas depois de uma compra): o que a pessoa comprou + o Clube com o desconto do
 * 1º mês, um único botão e o descadastro em 1 clique (List-Unsubscribe).
 */
type ClubOfferEmail = { to: string; name: string; orderId: string; boughtName: string; clubName: string; clubImage: string | null; firstCents: number; monthlyCents: number; percent: number; url: string; modules: number; /** contato importado (checkout antigo): texto de "lembra da gente?" */ imported?: boolean };
export async function sendClubOfferEmail(p: ClubOfferEmail) {
  if (await isUnsubscribed(p.to)) return false;
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const { subject, html } = buildClubOfferEmail(p, storeName);
  const unsub = unsubscribeUrl(p.to);
  const from = mailConfig().from;
  return send(p.to, subject, html, p.orderId, 'club_offer', {
    fromName: storeName,
    replyTo: store.supportEmail || undefined,
    headers: {
      'List-Unsubscribe': `<${unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Entity-Ref-ID': `club-${p.orderId}`,
    },
  });
}

/** Monta o e-mail da oferta (também usado na prévia do painel). */
export function buildClubOfferEmail(p: ClubOfferEmail, storeName: string) {
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const unsub = unsubscribeUrl(p.to);
  const club = escapeHtml(p.clubName);
  const priceLine = p.percent
    ? `<span style="text-decoration:line-through;color:#9ca3af;font-weight:400;font-size:14px">${formatBRL(p.monthlyCents)}</span> ${formatBRL(p.firstCents)} <span style="font-size:13px;font-weight:400;color:#6b7280">no 1º mês · depois ${formatBRL(p.monthlyCents)}/mês</span>`
    : `${formatBRL(p.monthlyCents)} <span style="font-size:13px;font-weight:400;color:#6b7280">por mês</span>`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${club}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(p.imported ? `Tudo o que você precisa para a sala de aula em um só lugar${p.percent ? `, com ${p.percent}% off no 1º mês` : ''}.` : `Quem levou ${p.boughtName} também aproveita o ${p.clubName}${p.percent ? ` com ${p.percent}% off no 1º mês` : ''}.`)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:16px;border:1px solid #e5e7eb">
  <tr><td style="padding:28px 28px 8px">
    <p style="margin:0 0 6px;font-size:13px;color:#6b7280">${escapeHtml(storeName)}</p>
    <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#111827">${p.imported ? `${firstRaw ? `${escapeHtml(firstRaw)}, lembra` : 'Lembra'} da gente?` : `${firstRaw ? `${escapeHtml(firstRaw)}, que` : 'Que'} tal ter tudo isso todo mês?`}</h1>
    <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#374151">${
      p.imported
        ? `Um tempo atrás você levou o <b>${escapeHtml(p.boughtName)}</b> com a gente pela internet. De lá pra cá juntamos tudo em um lugar só: o <b>${club}</b>, com todos os materiais da nossa biblioteca: atividades, kits escolares, concursos, mapas mentais e muito mais, com novidades toda semana.`
        : `Obrigado por levar <b>${escapeHtml(p.boughtName)}</b>! Muita gente que comprou o mesmo material entrou no <b>${club}</b> e recebe todos os materiais da nossa biblioteca: atividades, kits escolares, concursos, mapas mentais e muito mais, com novidades toda semana.`
    }</p>
  </td></tr>
  <tr><td style="padding:0 28px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:12px">
      <tr>
        ${p.clubImage ? `<td width="76" style="padding:14px 0 14px 14px"><img src="${escapeHtml(p.clubImage)}" width="64" height="64" alt="" style="display:block;width:64px;height:64px;border-radius:10px;object-fit:cover;border:1px solid #e5e7eb"></td>` : ''}
        <td style="padding:14px">
          <p style="margin:0;font-size:15px;font-weight:600;color:#111827">${club}${p.percent ? ` <span style="display:inline-block;margin-left:4px;padding:2px 8px;border-radius:999px;background:#dcfce7;color:#166534;font-size:12px">${p.percent}% OFF</span>` : ''}</p>
          <p style="margin:6px 0 0;font-size:18px;font-weight:700;color:#16a34a">${priceLine}</p>
        </td>
      </tr>
    </table>
  </td></tr>
  <tr><td style="padding:22px 28px 6px"><a href="${escapeHtml(p.url)}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;font-weight:700;padding:14px 26px;border-radius:12px;font-size:16px">Quero acessar a Biblioteca</a></td></tr>
  <tr><td style="padding:6px 28px 24px"><p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280">Pagamento pelo Pix, acesso na hora. Cancele quando quiser, direto na área de membros.${p.percent ? ' O desconto vale por 7 dias, só por este link.' : ''}</p></td></tr>
  <tr><td style="padding:16px 28px;background:#f9fafb;border-radius:0 0 16px 16px;color:#6b7280;font-size:12px;line-height:1.5">Você recebeu este e-mail porque ${p.imported ? 'já comprou um material nosso' : `comprou em ${escapeHtml(new URL(env.PUBLIC_URL).host)}`}. <a href="${escapeHtml(unsub)}" style="color:#6b7280">Não quero mais receber ofertas</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const subject = p.imported
    ? `${firstRaw ? `${firstRaw}, ` : ''}lembra do ${p.boughtName}? Tenho uma novidade`
    : `${firstRaw ? `${firstRaw}, ` : ''}${p.percent ? `${p.percent}% off no ${p.clubName}` : `conheça o ${p.clubName}`}`;
  return { subject, html };
}

/**
 * E-mail para quem comprou no checkout antigo (contatos importados):
 * 1º o produto que a pessoa comprou, na versão atualizada (para ela lembrar de onde nos conhece e comprar de novo);
 * 2º o Clube como opção "leve tudo", com o que tem dentro e o desconto do 1º mês. Sem o produto na loja: só o Clube.
 */
export type ReturningEmail = {
  /**
   * "pincel" (padrão): conversa + títulos com pinceladas, foto do produto, recomendados e o Clube;
   * "pessoal": texto simples, sem imagens nem botões; "visual": com cards grandes (tende a cair em Promoções)
   */
  style?: 'pincel' | 'pessoal' | 'visual';
  /** "Separei esses pra você": outros produtos da loja (só no estilo pincel) */
  recommended?: { name: string; image: string | null; url: string; priceCents: number }[];
  /** quem assina o e-mail pessoal (ex.: "Rhyan, da Prime Pay") */
  signature?: string;
  to: string;
  name: string;
  boughtName: string;
  product: { name: string; image: string | null; url: string; priceCents: number; bullets: string[]; label?: string; similar?: boolean; inClub?: boolean } | null;
  club: { name: string; image: string | null; url: string; firstCents: number; monthlyCents: number; percent: number; items: string[]; modules: number };
};
export function buildReturningEmail(p: ReturningEmail, storeName: string) {
  if (p.style === 'pessoal') return buildPersonalReturningEmail(p, storeName);
  if (p.style !== 'visual') return buildBrushReturningEmail(p, storeName);
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const hi = firstRaw ? `${escapeHtml(firstRaw)}, ` : '';
  const unsub = unsubscribeUrl(p.to);
  const c = p.club;
  const check = (t: string) => `<tr><td width="22" valign="top" style="padding:3px 0;color:#16a34a;font-weight:700">✓</td><td style="padding:3px 0;font-size:14px;line-height:1.5;color:#374151">${t}</td></tr>`;
  const cta = (href: string, label: string, bg: string, fg = '#ffffff') =>
    `<a href="${escapeHtml(href)}" style="display:block;background:${bg};color:${fg};text-align:center;text-decoration:none;font-weight:800;padding:16px 20px;border-radius:12px;font-size:17px">${escapeHtml(label)}</a>`;
  const productBlock = p.product
    ? `
  <tr><td style="padding:0 24px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:2px solid #16a34a;border-radius:16px;overflow:hidden">
      ${p.product.image ? `<tr><td style="background:#f8fafc"><img src="${escapeHtml(p.product.image)}" width="492" alt="${escapeHtml(p.product.name)}" style="display:block;width:100%;max-width:492px;height:auto;margin:0 auto;border:0"></td></tr>` : ''}
      <tr><td style="padding:18px 20px 6px">
        <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#dcfce7;color:#166534;font-size:12px;font-weight:700">${escapeHtml(p.product.similar ? '✨ COMBINA COM O SEU' : p.product.label || '✨ VERSÃO ATUALIZADA')}</span>
        <p style="margin:10px 0 4px;font-size:20px;font-weight:800;line-height:1.3;color:#111827">${escapeHtml(p.product.name)}</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0">${p.product.bullets.map((b) => check(escapeHtml(b))).join('')}</table>
        <p style="margin:6px 0 0;font-size:26px;font-weight:800;color:#111827">${formatBRL(p.product.priceCents)} <span style="font-size:13px;font-weight:500;color:#6b7280">pagamento único no Pix</span></p>
      </td></tr>
      <tr><td style="padding:12px 20px 20px">${cta(p.product.url, 'Quero a versão atualizada', '#16a34a')}</td></tr>
    </table>
  </td></tr>
  <tr><td align="center" style="padding:22px 24px 10px"><p style="margin:0;font-size:13px;font-weight:700;letter-spacing:.12em;color:#9ca3af">OU LEVE TUDO DE UMA VEZ</p></td></tr>`
    : '';
  const clubBlock = `
  <tr><td style="padding:0 24px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff7ed;border:2px solid #fb923c;border-radius:16px">
      <tr><td style="padding:20px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
          ${c.image ? `<td width="88" valign="top"><img src="${escapeHtml(c.image)}" width="76" height="76" alt="" style="display:block;width:76px;height:76px;border-radius:12px;object-fit:cover"></td>` : ''}
          <td valign="top">
            ${c.percent ? `<span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#ea580c;color:#fff;font-size:12px;font-weight:800">${c.percent}% OFF NO 1º MÊS</span>` : ''}
            <p style="margin:8px 0 0;font-size:19px;font-weight:800;line-height:1.3;color:#111827">${escapeHtml(c.name)}</p>
            <p style="margin:2px 0 0;font-size:13px;color:#9a3412">${p.product?.inClub ? `O ${escapeHtml(p.product.name)} e todos os materiais da nossa biblioteca` : 'Todos os materiais da nossa biblioteca'}, com novidades toda semana</p>
          </td>
        </tr></table>
        <p style="margin:14px 0 6px;font-size:14px;font-weight:700;color:#111827">O que tem dentro:</p>
        <table role="presentation" cellpadding="0" cellspacing="0">${c.items.map((t) => check(escapeHtml(t))).join('')}${check('Acesso no celular e no computador, na hora')}${check('Cancele quando quiser, sem multa')}</table>
        <p style="margin:12px 0 0;font-size:15px;color:#6b7280">${c.percent ? `<span style="text-decoration:line-through">${formatBRL(c.monthlyCents)}</span> ` : ''}<b style="font-size:26px;color:#ea580c">${formatBRL(c.firstCents)}</b> <span style="font-size:13px">no 1º mês · depois ${formatBRL(c.monthlyCents)}/mês</span></p>
        <div style="margin-top:14px">${cta(c.url, 'Quero acessar a Biblioteca', '#ea580c')}</div>
        ${c.percent ? `<p style="margin:10px 0 0;text-align:center;font-size:12px;color:#9a3412">Desconto válido por 7 dias, só por este e-mail.</p>` : ''}
      </td></tr>
    </table>
  </td></tr>`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(p.boughtName)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2937">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(p.product && !p.product.similar ? `Seu ${p.boughtName} ganhou uma versão nova. E o ${c.name} está com ${c.percent}% off.` : `O ${c.name} está com ${c.percent}% off no 1º mês.`)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:540px;background:#ffffff;border-radius:18px;overflow:hidden;border:1px solid #e5e7eb">
  <tr><td style="background:#16a34a;background-image:linear-gradient(135deg,#16a34a,#0d9488);padding:26px 24px">
    <p style="margin:0 0 6px;font-size:13px;font-weight:600;color:#dcfce7">${escapeHtml(storeName)}</p>
    <h1 style="margin:0;font-size:25px;line-height:1.25;font-weight:800;color:#ffffff">${p.product && !p.product.similar ? `${hi}seu ${escapeHtml(p.boughtName)} ganhou uma versão nova 🎉` : `${hi}lembra da gente? Temos uma novidade 🎉`}</h1>
  </td></tr>
  <tr><td style="padding:20px 24px 18px">
    <p style="margin:0;font-size:15px;line-height:1.6;color:#374151">Um tempo atrás você levou o <b>${escapeHtml(p.boughtName)}</b> com a gente. ${p.product ? (p.product.similar ? 'Separamos um material que combina com o que você já tem:' : 'Atualizamos o material e liberamos para você baixar a versão nova:') : `Agora juntamos tudo em um só lugar, com novidades toda semana:`}</p>
  </td></tr>
  ${productBlock}
  ${clubBlock}
  <tr><td style="padding:22px 24px 26px"><p style="margin:0;text-align:center;font-size:13px;line-height:1.6;color:#6b7280">🔒 Pagamento seguro pelo Pix · o acesso chega na hora no seu e-mail</p></td></tr>
  <tr><td style="padding:16px 24px;background:#f9fafb;color:#6b7280;font-size:12px;line-height:1.5">Você recebeu este e-mail porque já comprou um material nosso. <a href="${escapeHtml(unsub)}" style="color:#6b7280">Não quero mais receber ofertas</a>.</td></tr>
</table></td></tr></table></body></html>`;
  const subject = p.product && !p.product.similar ? `${firstRaw ? `${firstRaw}, ` : ''}seu ${p.boughtName} ganhou uma versão nova` : `${firstRaw ? `${firstRaw}, ` : ''}lembra da gente? ${c.percent}% off no ${c.name}`;
  return { subject, html };
}

/**
 * Versão "pessoal" do e-mail de retorno: parece um e-mail escrito por uma pessoa (sem banner, sem imagem grande,
 * sem botões coloridos, links no texto). É o que o Gmail costuma deixar na caixa principal, e não em Promoções.
 */
function buildPersonalReturningEmail(p: ReturningEmail, storeName: string) {
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const unsub = unsubscribeUrl(p.to);
  const c = p.club;
  const a = (href: string, label: string) => `<a href="${escapeHtml(href)}" style="color:#15803d;font-weight:600">${escapeHtml(label)}</a>`;
  const para = (t: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:#1f2937">${t}</p>`;
  const sign = escapeHtml(p.signature || `Equipe ${storeName}`);
  const until = new Date(Date.now() + 7 * 86_400_000).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
  const body = [
    para(`${firstRaw ? `Oi, ${escapeHtml(firstRaw)}! Tudo bem?` : 'Oi! Tudo bem?'}`),
    para(`Um tempo atrás você levou o <b>${escapeHtml(p.boughtName)}</b> com a gente${p.product && !p.product.similar ? ', e passei aqui para te avisar: ele foi atualizado.' : '.'}`),
    p.product
      ? p.product.similar
        ? para(`Separei um material que combina com ele: ${a(p.product.url, `${p.product.name} (${formatBRL(p.product.priceCents)})`)}`)
        : para(`Se quiser baixar a versão nova, está aqui: ${a(p.product.url, `${p.product.name} (${formatBRL(p.product.priceCents)})`)}`)
      : '',
    para(`${p.product ? 'E uma novidade que acho que você vai gostar:' : 'Passei aqui para te contar uma novidade:'} criamos o <b>${escapeHtml(c.name)}</b>: você recebe todos os materiais da nossa biblioteca${p.product?.inClub ? ` (o ${escapeHtml(p.product.name)} também está lá)` : ''}, com coisa nova toda semana. Lá dentro tem, por exemplo:`),
    `<ul style="margin:0 0 16px;padding-left:20px;font-size:16px;line-height:1.65;color:#1f2937">${c.items.map((t) => `<li style="margin:0 0 4px">${escapeHtml(t)}</li>`).join('')}</ul>`,
    para(
      c.percent
        ? `Para quem já é cliente, o 1º mês sai por <b>${formatBRL(c.firstCents)}</b> (${c.percent}% de desconto, até ${until}), e depois ${formatBRL(c.monthlyCents)}/mês. Dá para cancelar quando quiser.`
        : `Fica ${formatBRL(c.monthlyCents)}/mês e dá para cancelar quando quiser.`,
    ),
    para(`É só entrar por aqui: ${a(c.url, `quero conhecer o ${c.name}`)}`),
    para('Qualquer dúvida, é só responder este e-mail.'),
    para(`Um abraço,<br>${sign}`),
  ].join('');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(p.boughtName)}</title></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:20px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td>
${body}
<p style="margin:28px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">Você recebeu este e-mail porque já comprou um material nosso. Se não quiser mais receber, <a href="${escapeHtml(unsub)}" style="color:#9ca3af">clique aqui</a>.</p>
</td></tr></table></td></tr></table></body></html>`;
  // assunto curto e pessoal, sem "%", "OFF", preço ou emoji (sinais clássicos de Promoções)
  const subject = p.product && !p.product.similar ? `${firstRaw ? `${firstRaw}, ` : ''}seu ${p.boughtName} foi atualizado` : `${firstRaw ? `${firstRaw}, ` : ''}separei uma novidade pra você`;
  return { subject, html };
}

/**
 * Versão "pincel" do e-mail de retorno: tom de conversa (como a pessoal), com títulos sobre pinceladas coloridas,
 * a foto do produto (menor), 3 produtos recomendados e o Clube num quadro tracejado. Poucas imagens, um botão,
 * assunto sem "%" nem emoji: visual caprichado sem cara de propaganda.
 */
function buildBrushReturningEmail(p: ReturningEmail, storeName: string) {
  const firstRaw = (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase());
  const unsub = unsubscribeUrl(p.to);
  const c = p.club;
  const brush = (color: 'amarelo' | 'rosa' | 'verde') => `${env.PUBLIC_URL}/email/pincel-${color}.png`;
  // título escrito sobre uma pincelada (imagem de fundo; se o leitor bloquear imagens, fica só o texto, legível)
  const brushTitle = (text: string, color: 'amarelo' | 'rosa' | 'verde', size = 20) => {
    // sem cor de fundo: a pincelada é um PNG transparente (com cor, apareceria um retângulo atrás)
    return `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td background="${brush(color)}" style="background-image:url('${brush(color)}');background-position:center;background-size:100% 100%;background-repeat:no-repeat;padding:7px 20px;font-family:Georgia,'Times New Roman',serif;font-size:${size}px;font-weight:bold;font-style:italic;color:${color === 'verde' ? '#1d4f46' : '#2b2622'}">${text}</td></tr></table>`;
  };
  const sans = 'font-family:Arial,Helvetica,sans-serif';
  const serif = "font-family:Georgia,'Times New Roman',serif";
  const sign = (p.signature || `Equipe ${storeName}`).split(/,\s*d[ao]\s+/i);
  const until = new Date(Date.now() + 7 * 86_400_000).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' });
  const hi = firstRaw ? `Oi, <b>${escapeHtml(firstRaw)}</b>! Tudo bem? 😊` : 'Oi! Tudo bem? 😊';

  const productBlock = p.product
    ? `
<tr><td style="padding:24px 24px 4px;font-size:17px;line-height:1.6;${serif}">${hi}<br>Lembra do <b>${escapeHtml(p.boughtName)}</b> que você levou com a gente? ${p.product.similar ? 'Separei um material que combina com ele, e que é' : 'Ele ganhou uma'}</td></tr>
<tr><td style="padding:2px 24px 0">${brushTitle(p.product.similar ? 'a sua cara ✨' : 'versão nova ✨', 'amarelo', 26)}</td></tr>
${p.product.image ? `<tr><td align="center" style="padding:16px 24px 0"><a href="${escapeHtml(p.product.url)}"><img src="${escapeHtml(p.product.image)}" width="240" alt="${escapeHtml(p.product.name)}" style="display:block;width:100%;max-width:240px;height:auto;border-radius:12px;border:0"></a></td></tr>` : ''}
<tr><td style="padding:14px 24px 0;font-size:16px;line-height:1.6;${serif}">${p.product.similar ? `<b>${escapeHtml(p.product.name)}</b>: pronto pra usar, no mesmo estilo do que você já tem.` : 'Material revisado, com novidades e pronto pra usar.'} Fica por <b>${formatBRL(p.product.priceCents)}</b>, acesso na hora.</td></tr>
${p.product.inClub ? `<tr><td style="padding:10px 24px 0;font-size:15px;line-height:1.6;${serif}">💛 E tem mais: esse material também está dentro do nosso <b>${escapeHtml(c.name)}</b> (te conto lá embaixo).</td></tr>` : ''}
<tr><td style="padding:16px 24px 4px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#2e7d6f" style="background:#2e7d6f;border-radius:30px"><a href="${escapeHtml(p.product.url)}" style="display:inline-block;padding:13px 26px;color:#ffffff;${sans};font-size:16px;font-weight:bold;text-decoration:none">${p.product.similar ? 'Quero conhecer →' : 'Ver a versão nova →'}</a></td></tr></table></td></tr>`
    : `
<tr><td style="padding:24px 24px 4px;font-size:17px;line-height:1.6;${serif}">${hi}<br>Um tempo atrás você levou o <b>${escapeHtml(p.boughtName)}</b> com a gente, e passei aqui para te contar umas novidades.</td></tr>`;

  const recs = (p.recommended ?? []).slice(0, 3);
  const recBlock = recs.length
    ? `
<tr><td style="padding:26px 24px 4px">${brushTitle('Separei esses pra você', 'rosa')}</td></tr>
<tr><td style="padding:8px 18px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${recs
  .map(
    (r) => `<td width="33%" valign="top" style="padding:6px"><a href="${escapeHtml(r.url)}" style="color:#2b2622;text-decoration:none">${r.image ? `<img src="${escapeHtml(r.image)}" width="160" alt="" style="display:block;width:100%;max-width:160px;height:auto;border-radius:10px;border:0">` : ''}<div style="${sans};font-size:13px;line-height:1.3;padding-top:6px;color:#2b2622">${escapeHtml(r.name)}</div><div style="${sans};font-size:13px;font-weight:bold;color:#2e7d6f">${formatBRL(r.priceCents)}</div></a></td>`,
  )
  .join('')}${'<td width="33%"></td>'.repeat(3 - recs.length)}
</tr></table></td></tr>`
    : '';

  const clubBlock = `
<tr><td style="padding:26px 18px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eaf4f1;border-radius:14px;border:2px dashed #2e7d6f"><tr><td style="padding:20px 20px 18px">
  ${brushTitle('E se você tivesse tudo?', 'verde')}
  <div style="font-size:16px;line-height:1.6;padding-top:12px;${serif}">No <b>${escapeHtml(c.name)}</b> você recebe todos os materiais da nossa biblioteca${p.product?.inClub ? `, inclusive o <b>${escapeHtml(p.product.name)}</b>` : ''}: atividades, concursos, mapas mentais e muito mais, com novidade toda semana:</div>
  <div style="${sans};font-size:15px;line-height:1.9;padding-top:6px;color:#2b2622">${c.items.map(escapeHtml).join('<br>')}</div>
  <div style="font-size:16px;line-height:1.6;padding-top:12px;${serif}">${
    c.percent
      ? `Pra você, o 1º mês sai por <b>${formatBRL(c.firstCents)}</b> <span style="color:#7a716a">(em vez de ${formatBRL(c.monthlyCents)})</span>, até ${until}. Depois ${formatBRL(c.monthlyCents)}/mês, cancela quando quiser.`
      : `Fica ${formatBRL(c.monthlyCents)}/mês e você cancela quando quiser.`
  }</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px"><tr><td align="center" bgcolor="#ea580c" style="background:#ea580c;border-radius:30px"><a href="${escapeHtml(c.url)}" style="display:block;padding:15px 20px;color:#ffffff;${sans};font-size:17px;font-weight:bold;text-decoration:none;text-align:center">Quero acessar a Biblioteca →</a></td></tr></table>
</td></tr></table></td></tr>`;

  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(p.boughtName)}</title></head>
<body style="margin:0;padding:0;background:#f3ece1;${serif};color:#2b2622">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(p.product && !p.product.similar ? `Seu ${p.boughtName} ganhou uma versão nova, e separei uns materiais pra você.` : `Separei uns materiais pra você.`)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3ece1"><tr><td align="center" style="padding:18px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffaf2;border-radius:14px;color:#2b2622">
${productBlock}
${recBlock}
${clubBlock}
<tr><td style="padding:24px 24px 26px;font-size:16px;line-height:1.6;${serif}">Qualquer dúvida, é só responder este e-mail. 💛<br>Um abraço,<br><span style="font-family:'Brush Script MT','Segoe Script',cursive;font-size:28px;color:#2e7d6f">${escapeHtml(sign[0])}</span>${sign[1] ? `<br><span style="${sans};font-size:13px;color:#7a716a">${escapeHtml(sign[1])}</span>` : ''}</td></tr>
</table>
<p style="margin:0;padding:14px;${sans};font-size:11px;line-height:1.5;color:#9a8f85">Você recebeu porque já comprou com a gente. <a href="${escapeHtml(unsub)}" style="color:#9a8f85">Não quero mais receber</a></p>
</td></tr></table></body></html>`;
  // mesmo assunto da versão pessoal: curto, sem "%", "OFF", preço ou emoji
  const subject = p.product && !p.product.similar ? `${firstRaw ? `${firstRaw}, ` : ''}seu ${p.boughtName} foi atualizado` : `${firstRaw ? `${firstRaw}, ` : ''}separei uma novidade pra você`;
  return { subject, html };
}

/** Envia o e-mail de retorno (contato importado), com o descadastro em 1 clique. */
export async function sendReturningEmail(p: ReturningEmail, ref: string, event = 'imported_email') {
  if (await isUnsubscribed(p.to)) return false;
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const built = buildReturningEmail(p, storeName);
  const subject = built.subject;
  const html = withTracking(built.html, ref); // abertura + cliques (relatório no card do Clube)
  const unsub = unsubscribeUrl(p.to);
  const from = mailConfig().from;
  return send(p.to, subject, html, null as any, event, {
    // remetente com nome de pessoa (ex.: "Rhyan | Prime Pay") ajuda a cair na caixa principal
    fromName: p.signature ? p.signature.replace(/,\s*d[ao]\s+/i, ' | ') : storeName,
    replyTo: store.supportEmail || undefined,
    headers: {
      'List-Unsubscribe': `<${unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'X-Entity-Ref-ID': ref,
    },
  });
}

// ------------------------------------------------------------------ funil por e-mail (upsell / downsell / última chance)
export type FunnelEmail = {
  to: string;
  name: string;
  /** o que a pessoa comprou (para lembrar de onde nos conhece) */
  boughtName: string;
  step: 'upsell' | 'downsell' | 'last';
  subject: string;
  /** texto do e-mail; {nome}, {produto} e {oferta} são trocados */
  text: string;
  offer: { name: string; image: string | null; priceCents: number; compareCents: number | null; url: string };
  signature?: string;
  /** "pessoal": só texto, link na frase (tende a cair na caixa principal); "pincel": foto, preço e botão */
  style?: 'pessoal' | 'misto' | 'pincel';
};
const fill = (t: string, p: FunnelEmail) => t.replace(/\{nome\}/gi, (p.name.trim().split(/\s+/)[0] ?? '').replace(/^./, (c) => c.toUpperCase())).replace(/\{produto\}/gi, p.boughtName).replace(/\{oferta\}/gi, p.offer.name);
/** E-mail do funil no estilo Pincel: conversa, foto da oferta, preço e um botão para a página/Pix. */
export function buildFunnelEmail(p: FunnelEmail, storeName: string) {
  if (p.style === 'pessoal' || p.style === 'misto') return buildPersonalFunnelEmail(p, storeName, p.style === 'misto');
  const unsub = unsubscribeUrl(p.to);
  const brush = `${env.PUBLIC_URL}/email/pincel-${p.step === 'upsell' ? 'amarelo' : p.step === 'downsell' ? 'rosa' : 'verde'}.png`;
  const label = p.step === 'upsell' ? 'separei pra você ✨' : p.step === 'downsell' ? 'condição especial 💛' : 'última chance ⏰';
  const sans = 'font-family:Arial,Helvetica,sans-serif';
  const serif = "font-family:Georgia,'Times New Roman',serif";
  const sign = (p.signature || `Equipe ${storeName}`).split(/,\s*d[ao]\s+/i);
  const paras = fill(p.text, p)
    .split(/\n{2,}/)
    .map((t) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.6;${serif}">${escapeHtml(t).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const off = p.offer.compareCents && p.offer.compareCents > p.offer.priceCents ? `<span style="color:#7a716a;text-decoration:line-through">${formatBRL(p.offer.compareCents)}</span> ` : '';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${escapeHtml(p.offer.name)}</title></head>
<body style="margin:0;padding:0;background:#f3ece1;${serif};color:#2b2622">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(`${p.offer.name} por ${formatBRL(p.offer.priceCents)}`)}${'&nbsp;&zwnj;'.repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3ece1"><tr><td align="center" style="padding:18px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fffaf2;border-radius:14px;color:#2b2622">
<tr><td style="padding:24px 24px 4px">${paras}</td></tr>
<tr><td style="padding:0 24px"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td background="${brush}" style="background-image:url('${brush}');background-position:center;background-size:100% 100%;background-repeat:no-repeat;padding:7px 20px;${serif};font-size:24px;font-weight:bold;font-style:italic;color:#2b2622">${label}</td></tr></table></td></tr>
${p.offer.image ? `<tr><td align="center" style="padding:16px 24px 0"><a href="${escapeHtml(p.offer.url)}"><img src="${escapeHtml(p.offer.image)}" width="240" alt="${escapeHtml(p.offer.name)}" style="display:block;width:100%;max-width:240px;height:auto;border-radius:12px;border:0"></a></td></tr>` : ''}
<tr><td align="center" style="padding:14px 24px 0;font-size:18px;line-height:1.5;${serif}"><b>${escapeHtml(p.offer.name)}</b><br>${off}<b style="font-size:26px;color:#2e7d6f">${formatBRL(p.offer.priceCents)}</b></td></tr>
<tr><td style="padding:16px 24px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#ea580c" style="background:#ea580c;border-radius:30px"><a href="${escapeHtml(p.offer.url)}" style="display:block;padding:15px 20px;color:#ffffff;${sans};font-size:17px;font-weight:bold;text-decoration:none;text-align:center">${p.step === 'last' ? 'Aproveitar antes de acabar →' : 'Quero aproveitar →'}</a></td></tr></table></td></tr>
<tr><td style="padding:22px 24px 26px;font-size:16px;line-height:1.6;${serif}">Qualquer dúvida, é só responder este e-mail. 💛<br>Um abraço,<br><span style="font-family:'Brush Script MT','Segoe Script',cursive;font-size:28px;color:#2e7d6f">${escapeHtml(sign[0])}</span>${sign[1] ? `<br><span style="${sans};font-size:13px;color:#7a716a">${escapeHtml(sign[1])}</span>` : ''}</td></tr>
</table>
<p style="margin:0;padding:14px;${sans};font-size:11px;line-height:1.5;color:#9a8f85">Você recebeu porque comprou com a gente. <a href="${escapeHtml(unsub)}" style="color:#9a8f85">Não quero mais receber</a></p>
</td></tr></table></body></html>`;
  return { subject: fill(p.subject, p), html };
}
/**
 * E-mail do funil no estilo pessoal: parece escrito por uma pessoa (sem foto, sem botão colorido, preço na frase e
 * link no texto). É o formato que o Gmail mais deixa na caixa principal.
 */
function buildPersonalFunnelEmail(p: FunnelEmail, storeName: string, withPhoto = false) {
  const unsub = unsubscribeUrl(p.to);
  const sign = escapeHtml(p.signature || `Equipe ${storeName}`);
  const para = (t: string) => `<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:#1f2937">${t}</p>`;
  const body = fill(p.text, p).split(/\n{2,}/).map((t) => para(escapeHtml(t).replace(/\n/g, '<br>'))).join('');
  const price = p.offer.compareCents && p.offer.compareCents > p.offer.priceCents ? `de ${formatBRL(p.offer.compareCents)} por <b>${formatBRL(p.offer.priceCents)}</b>` : `por <b>${formatBRL(p.offer.priceCents)}</b>`;
  const link = `<a href="${escapeHtml(p.offer.url)}" style="color:#15803d;font-weight:700">${p.step === 'last' ? 'garantir antes de acabar' : `quero o ${escapeHtml(p.offer.name)}`}</a>`;
  // "Pessoal com foto": a conversa continua na frente, com UMA foto do produto e um botão discreto (o gancho visual)
  const photo =
    withPhoto && p.offer.image
      ? `<p style="margin:0 0 12px"><a href="${escapeHtml(p.offer.url)}"><img src="${escapeHtml(p.offer.image)}" width="260" alt="${escapeHtml(p.offer.name)}" style="display:block;width:100%;max-width:260px;height:auto;border-radius:12px;border:0"></a></p>`
      : '';
  const button = withPhoto
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td style="border:2px solid #15803d;border-radius:10px"><a href="${escapeHtml(p.offer.url)}" style="display:inline-block;padding:11px 20px;font-size:16px;font-weight:700;color:#15803d;text-decoration:none">${p.step === 'last' ? 'Garantir antes de acabar →' : `Quero o ${escapeHtml(p.offer.name)} →`}</a></td></tr></table>`
    : '';
  const offerLine = withPhoto ? `${photo}${para(`👉 <b>${escapeHtml(p.offer.name)}</b> ${price}.`)}${button}` : para(`👉 <b>${escapeHtml(p.offer.name)}</b> ${price}. É só tocar aqui: ${link}`);
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(p.offer.name)}</title></head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:20px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px"><tr><td>
${body}${offerLine}${para('Qualquer dúvida, é só responder este e-mail.')}${para(`Um abraço,<br>${sign}`)}
<p style="margin:28px 0 0;font-size:12px;line-height:1.5;color:#9ca3af">Você recebeu este e-mail porque comprou com a gente. Se não quiser mais receber, <a href="${escapeHtml(unsub)}" style="color:#9ca3af">clique aqui</a>.</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject: fill(p.subject, p), html };
}

/** Envia o e-mail do funil (com rastreio de abertura/clique e descadastro de 1 clique). */
export async function sendFunnelEmail(p: FunnelEmail, orderId: string, ref: string) {
  if (await isUnsubscribed(p.to)) return false;
  const { store } = await getSettings();
  const storeName = store.name && store.name !== 'Minha Loja' ? store.name : mailConfig().fromName;
  const built = buildFunnelEmail(p, storeName);
  const unsub = unsubscribeUrl(p.to);
  const from = mailConfig().from;
  return send(p.to, built.subject, withTracking(built.html, ref), orderId as any, `funnel_${p.step}`, {
    fromName: p.signature ? p.signature.replace(/,\s*d[ao]\s+/i, ' | ') : storeName,
    replyTo: store.supportEmail || undefined,
    headers: { 'List-Unsubscribe': `<${unsub}>${from ? `, <mailto:${from}?subject=descadastrar>` : ''}`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Entity-Ref-ID': ref },
  });
}
