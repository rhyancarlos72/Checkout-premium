import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { logger, supabase } from '../lib/core.js';
import { orgOfOrder, ownerOrgId } from '../lib/tenant.js';
import {
  WA_RECOVERY_SELECT,
  evoCall,
  evoMsg,
  getWhatsAppConfig,
  logWa,
  normalizePhoneBR,
  optOutWord,
  optedOut,
  phoneVariants,
  recoveryEmailFallback,
  registerOptOut,
  sendRecoveryText,
  sendWhatsAppAudio,
  sendWhatsAppVideo,
  sendWhatsAppText,
  tokenFor,
  upsellBlockedInstances,
  warmingInstances,
  type SendResult,
  type WhatsAppConfig,
} from './whatsapp.js';

/**
 * Áudios no WhatsApp (Etapa H), tudo pela Evolution:
 *  - Recuperação: o 1º e o 2º lembretes continuam em texto; o 3º (último) vira ÁUDIO + link/Pix.
 *  - Upsell: ~2 h depois de uma compra, para quem não assina e não comprou o item:
 *    texto curto ("Posso falar com você um segundo?") → áudio → link com a validade da oferta.
 *  - Fila com trava (nunca envia duas vezes), só das 8h às 20h (Brasília), descadastro SAIR/PARAR/CANCELAR,
 *    no máximo 1 upsell a cada 7 dias por pessoa, link rastreável /r/TOKEN e relatório por áudio.
 * Configuração em settings → chave "wa_audio" (só o dono da plataforma).
 */

// ------------------------------------------------------------------ configuração
/** Mensagens que vão logo DEPOIS do áudio: fazem referência ao que foi falado nele. */
export const UPSELL_LINK_TEXT = '{nome}, segue aqui o link que a gente acabou de falar 👇\n{link}\n\nEssa condição vale até {validade}.\n\nSe não quiser mais mensagens, responda SAIR.';
export const PRODUCT_LINK_TEXT = '{nome}, segue o link do {produto} que eu te falei 👇\n{link}\n\nSai por {preco} (normal {preco_normal}), só até {validade}.\n\nSe não quiser mais mensagens, responda SAIR.';
export const RECOVERY_LINK_TEXT = '{nome}, segue aqui o link que a gente acabou de falar 👇\n{link}{pix}\n\nSe não quiser mais mensagens, responda SAIR.';
/** texto padrão da 1ª versão (antes de citar o áudio): quem nunca mudou passa a receber o novo */
const OLD_UPSELL_LINK_TEXT = '{nome}, aqui está o link para entrar no {produto}:\n{link}\n\nEssa condição vale até {validade}.\n\nSe não quiser mais mensagens, responda SAIR.';
export const waAudioSchema = z.object({
  /** liga/desliga tudo (recuperação por áudio e upsell) */
  enabled: z.boolean().default(true),
  /** janela de envio, horário de Brasília: das `windowStart` até as `windowEnd` horas */
  windowStart: z.number().int().min(0).max(23).default(8),
  windowEnd: z.number().int().min(1).max(24).default(20),
  recovery: z
    .object({
      enabled: z.boolean().default(true),
      /** produtos cuja recuperação usa áudio (nenhum marcado = todos os lembretes seguem em texto) */
      product_ids: z.array(z.string().uuid()).max(200).default([]),
      /** em quais lembretes vai a sequência texto → áudio → link+Pix (os outros seguem em texto) */
      attempts: z.array(z.number().int().min(1).max(3)).max(3).default([1, 3]),
      /** 1ª mensagem da sequência no 1º lembrete e no último */
      opener: z.string().trim().min(2).max(500).default('Oi {nome}, tudo bem? Vi que você não finalizou a compra, posso falar com você um segundo?'),
      openerLast: z.string().trim().min(2).max(500).default('Oi {nome}, tudo bem? Seu pedido do {produto} ainda está reservado. Posso falar com você um segundo?'),
      /** variações da 1ª mensagem (cada número reveza e não repete a frase que acabou de usar) */
      openers: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
      openersLast: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
      /** áudio de cada lembrete (vazio = reveza entre os áudios de recuperação ativos) */
      audioFirst: z.string().uuid().or(z.literal('')).default(''),
      audioLast: z.string().uuid().or(z.literal('')).default(''),
      /** segundos entre a 1ª mensagem e o áudio */
      gapSeconds: z.number().int().min(10).max(600).default(40),
      /** mensagem que vai logo depois do áudio ({pix} = aviso do copia e cola, só quando o Pix ainda vale) */
      linkText: z.string().trim().min(2).max(1000).default(RECOVERY_LINK_TEXT),
    })
    .prefault({}),
  upsell: z
    .object({
      enabled: z.boolean().default(false),
      /** checkout oferecido (ex.: o do Clube) */
      checkout_slug: z.string().trim().max(60).default(''),
      /** página de vendas de upsell (/oferta/slug): quando escolhida, o link do áudio leva para ela */
      page_slug: z.string().trim().max(60).default(''),
      /** áudio do upsell (apresentação). Vazio = reveza entre os de upsell não escolhidos para a última chamada */
      audio: z.string().uuid().or(z.literal('')).default(''),
      /** produtos que, PAGOS, disparam o upsell (nenhum marcado = upsell não sai) */
      product_ids: z.array(z.string().uuid()).max(200).default([]),
      delayMinutes: z.number().int().min(10).max(2880).default(120),
      validityHours: z.number().int().min(1).max(720).default(48),
      /** promoção: 1º mês por este preço pelo link do WhatsApp (null = preço cheio do checkout) */
      firstMonthCents: z.number().int().min(100).max(1_000_000).nullable().default(null),
      /** segundos entre o texto de abertura e o áudio */
      gapSeconds: z.number().int().min(10).max(600).default(45),
      opener: z.string().trim().min(2).max(500).default('Oi {nome}, tudo bem? Posso falar com você um segundo?'),
      openers: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
      linkText: z
        .string()
        .trim()
        .min(2)
        .max(1000)
        .default(UPSELL_LINK_TEXT),
    })
    .prefault({}),
  /**
   * Upsell por produto (ex.: Gerador de Etiquetas para quem compra as Etiquetas): campanha separada, com áudio,
   * textos, página e preço próprios. Quem pagou um destes produtos recebe ESTA campanha no lugar do upsell geral.
   */
  upsellProduct: z
    .object({
      enabled: z.boolean().default(false),
      /** produtos que, PAGOS, disparam esta campanha */
      product_ids: z.array(z.string().uuid()).max(200).default([]),
      /** página de vendas (/oferta/slug) ou checkout oferecido */
      page_slug: z.string().trim().max(60).default(''),
      checkout_slug: z.string().trim().max(60).default(''),
      /** áudio próprio (obrigatório: nunca usa o áudio de outra campanha) */
      audio: z.string().uuid().or(z.literal('')).default(''),
      delayMinutes: z.number().int().min(10).max(2880).default(120),
      validityHours: z.number().int().min(1).max(720).default(48),
      /** vídeo enviado DEPOIS do áudio e antes do link (MP4 já compactado no painel); null = sem vídeo */
      video_url: z.string().trim().max(600).refine((u) => u === '' || /^https:\/\/\S+$/.test(u), 'Vídeo inválido').nullable().optional().transform((u) => u || null),
      video_caption: z.string().trim().max(500).default(''),
      /** preço promocional pelo link do áudio (null = preço normal) */
      promoCents: z.number().int().min(100).max(1_000_000).nullable().default(null),
      gapSeconds: z.number().int().min(10).max(600).default(45),
      opener: z.string().trim().min(2).max(500).default('Oi {nome}, tudo bem? Vi que você pegou as etiquetas escolares 😊 Posso te mostrar uma coisa rapidinho?'),
      openers: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
      linkText: z.string().trim().min(2).max(1000).default(PRODUCT_LINK_TEXT),
      /** link com o endereço do próprio site (ex.: https://site.com/v/): a página de lá conta o clique em /r/CODIGO; vazio = domínio do checkout */
      link_base: z.string().trim().max(200).refine((u) => u === '' || /^https:\/\/[^\s?#]+\/$/.test(u), 'Use https:// e termine com /').default(''),
    })
    .prefault({}),
  /**
   * Upsell 2 (última chamada): X horas depois do 1º upsell, para quem não comprou: texto → áudio próprio → link com
   * o 1º mês por um preço menor (vale só pelo link, por `validityHours`). Os meses seguintes seguem pelo preço cheio.
   */
  upsell2: z
    .object({
      enabled: z.boolean().default(false),
      delayHours: z.number().int().min(1).max(168).default(6),
      firstMonthCents: z.number().int().min(100).max(1_000_000).default(590),
      validityHours: z.number().int().min(1).max(168).default(24),
      /** áudio da última chamada (vazio = reveza entre os áudios de upsell ativos) */
      audio: z.string().uuid().or(z.literal('')).default(''),
      opener: z.string().trim().min(2).max(500).default('Oi {nome}, tudo bem? Consegui uma condição especial pra você entrar no {produto}. Posso te mandar rapidinho?'),
      openers: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
      linkText: z
        .string()
        .trim()
        .min(2)
        .max(1000)
        .default('{nome}, segue o link com a condição que eu te falei 👇\n{link}\n\nO 1º mês sai por {preco} (depois {preco_normal}/mês). Vale só até {validade}.\n\nSe não quiser mais mensagens, responda SAIR.'),
    })
    .prefault({}),
  /**
   * Envios para quem já comprou (compradores antigos daqui + contatos importados), na MESMA vaga:
   * `perInterval` pessoas a cada `intervalMinutes`, espaçadas, dentro do horário. Primeiro os daqui, depois os importados.
   */
  backfill: z
    .object({
      enabled: z.boolean().default(false),
      daysBack: z.number().int().min(1).max(730).default(90),
      intervalMinutes: z.number().int().min(10).max(1440).default(20),
      perInterval: z.number().int().min(1).max(10).default(1),
    })
    .prefault({}),
  /**
   * Proteção dos números (anti-bloqueio):
   *  - replyGate: no upsell e na última chamada vai SÓ a 1ª mensagem; áudio e link só se a pessoa responder
   *  - recoveryGateFirst: o mesmo no 1º lembrete com áudio da recuperação (o último lembrete vai direto)
   *  - waitHours: sem resposta nesse tempo, para (não manda mais nada)
   *  - dailyCapPerNumber: cada número inicia no máximo N conversas de upsell por dia (o resto fica para amanhã)
   */
  safety: z
    .object({
      replyGate: z.boolean().default(true),
      recoveryGateFirst: z.boolean().default(true),
      waitHours: z.number().int().min(1).max(72).default(24),
      dailyCapPerNumber: z.number().int().min(1).max(500).default(15),
      /** intervalo mínimo entre duas 1ªs mensagens (frias) do MESMO número: evita rajada quando a fila acumula */
      coldGapMinutes: z.number().int().min(0).max(240).default(10),
    })
    .prefault({}),
  /** contatos importados (CSV do checkout antigo): a mesma sequência do upsell, com a 1ª mensagem própria */
  contacts: z
    .object({
      enabled: z.boolean().default(false),
      opener: z
        .string()
        .trim()
        .min(2)
        .max(500)
        .default('Oi {nome}, tudo bem? Não sei se você lembra, mas você já comprou o {produto_comprado} com a gente pela internet 😊 Hoje eu tenho uma condição especial pra você. Posso te mandar rapidinho?'),
      openers: z.array(z.string().trim().min(2).max(500)).max(20).optional(),
    })
    .prefault({}),
});
export type WaAudioConfig = z.infer<typeof waAudioSchema>;

// ------------------------------------------------------------------ variações da 1ª mensagem
/** Sugestões de variação ({saudacao} = bom dia / boa tarde / boa noite). Entram sozinhas até o painel salvar a lista. */
export const OPENER_SUGGESTIONS = {
  upsell: [
    'Oi {nome}, tudo bem? Posso falar com você um segundo?',
    'Oi {nome}! Tudo certo por aí? Posso te falar uma coisa rapidinho?',
    '{saudacao}, {nome}! Tudo bem? Posso falar com você um instante?',
    'Olá {nome}, tudo bem com você? Tem um minutinho?',
    'Oi {nome}, como vai? Posso te mandar uma mensagem rapidinha?',
    'Oi, {nome}! Desculpa incomodar, posso falar com você um segundinho?',
    'E aí {nome}, tudo bem? Consegue falar comigo rapidinho?',
    '{saudacao}, {nome}! Posso te contar uma novidade rapidinho?',
  ],
  recovery: [
    'Oi {nome}, tudo bem? Vi que você não finalizou a compra, posso falar com você um segundo?',
    '{saudacao}, {nome}! Vi que seu pedido do {produto} ficou pendente. Posso falar com você um segundo?',
    'Oi {nome}, tudo bem? Seu Pix do {produto} ainda não foi pago, aconteceu alguma coisa?',
    'Oi {nome}! Notei que você não concluiu a compra do {produto}. Ficou alguma dúvida?',
    'Olá {nome}, tudo certo? O pagamento do {produto} não foi finalizado. Posso te ajudar rapidinho?',
  ],
  recoveryLast: [
    'Oi {nome}, tudo bem? Seu pedido do {produto} ainda está reservado. Posso falar com você um segundo?',
    '{saudacao}, {nome}! Seu pedido do {produto} ainda está guardado aqui. Posso falar com você um minutinho?',
    'Oi {nome}, tudo bem? Seu {produto} continua reservado, mas não por muito tempo. Posso te explicar rapidinho?',
    'Oi {nome}! Ainda dá tempo de garantir o {produto}. Posso falar com você um segundo?',
  ],
  upsell2: [
    'Oi {nome}, tudo bem? Consegui uma condição especial pra você entrar no {produto}. Posso te mandar rapidinho?',
    '{saudacao}, {nome}! Liberei uma condição que vale só até amanhã pra você entrar no {produto}. Posso te mandar?',
    'Oi {nome}, tudo bem? Separei um desconto especial no {produto} pra você. Quer que eu te mande?',
    'Oi {nome}! Ainda dá tempo de aproveitar a condição do {produto}. Posso te explicar rapidinho?',
  ],
  upsellProduct: [
    'Oi {nome}, tudo bem? Vi que você pegou as etiquetas escolares 😊 Posso te mostrar uma coisa rapidinho?',
    'Oi {nome}! Obrigado pela compra das etiquetas. Posso te mandar uma dica rápida?',
    '{saudacao}, {nome}! Tudo certo com as etiquetas? Posso te falar uma coisa rapidinho?',
    'Oi {nome}, tudo bem? Tenho uma dica pra facilitar as etiquetas que você comprou. Posso te mandar?',
  ],
  contacts: [
    'Oi {nome}, tudo bem? Não sei se você lembra, mas você já comprou o {produto_comprado} com a gente pela internet 😊 Hoje eu tenho uma condição especial pra você. Posso te mandar rapidinho?',
    'Oi {nome}, tudo bem? Você comprou o {produto_comprado} com a gente um tempo atrás 😊 Tenho uma novidade pra você. Posso te contar rapidinho?',
    '{saudacao}, {nome}! Aqui é da equipe que te enviou o {produto_comprado}. Posso falar com você um segundinho?',
    'Oi {nome}! Lembra do {produto_comprado}? Separei uma condição especial pra quem já é cliente. Posso te mandar?',
  ],
};
/** Lista sem repetidas, com a mensagem atual (a que já estava salva) em primeiro. */
const withFirst = (first: string, rest: string[]) => [...new Set([first, ...rest].map((t) => t.trim()).filter(Boolean))].slice(0, 20);
/** Variações em uso: as salvas no painel; ainda sem lista salva, a mensagem atual + as sugestões. */
function fillOpeners(v: WaAudioConfig) {
  v.upsell.openers ??= withFirst(v.upsell.opener, OPENER_SUGGESTIONS.upsell);
  v.upsell2.openers ??= withFirst(v.upsell2.opener, OPENER_SUGGESTIONS.upsell2);
  v.upsellProduct.openers ??= withFirst(v.upsellProduct.opener, OPENER_SUGGESTIONS.upsellProduct);
  v.recovery.openers ??= withFirst(v.recovery.opener, OPENER_SUGGESTIONS.recovery);
  v.recovery.openersLast ??= withFirst(v.recovery.openerLast, OPENER_SUGGESTIONS.recoveryLast);
  v.contacts.openers ??= withFirst(v.contacts.opener, OPENER_SUGGESTIONS.contacts);
  // lista vazia = usa só a mensagem principal
  for (const [o, one] of [[v.upsell, v.upsell.opener], [v.upsell2, v.upsell2.opener], [v.upsellProduct, v.upsellProduct.opener], [v.contacts, v.contacts.opener]] as const) if (!o.openers!.length) o.openers = [one];
  if (!v.recovery.openers!.length) v.recovery.openers = [v.recovery.opener];
  if (!v.recovery.openersLast!.length) v.recovery.openersLast = [v.recovery.openerLast];
  return v;
}

const KEY = 'wa_audio';
let cache: { value: WaAudioConfig; at: number } | null = null;
export async function getWaAudioConfig(): Promise<WaAudioConfig> {
  if (cache && Date.now() - cache.at < 15_000) return cache.value;
  const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
  const value = waAudioSchema.parse((data as any)?.value ?? {});
  if (value.upsell.linkText === OLD_UPSELL_LINK_TEXT) value.upsell.linkText = UPSELL_LINK_TEXT;
  fillOpeners(value);
  cache = { value, at: Date.now() };
  return value;
}
export async function saveWaAudioConfig(value: WaAudioConfig) {
  // a mensagem principal acompanha a 1ª variação (compatível com o que já usava só uma frase)
  if (value.upsell.openers?.length) value.upsell.opener = value.upsell.openers[0];
  if (value.upsell2.openers?.length) value.upsell2.opener = value.upsell2.openers[0];
  if (value.upsellProduct.openers?.length) value.upsellProduct.opener = value.upsellProduct.openers[0];
  if (value.contacts.openers?.length) value.contacts.opener = value.contacts.openers[0];
  if (value.recovery.openers?.length) value.recovery.opener = value.recovery.openers[0];
  if (value.recovery.openersLast?.length) value.recovery.openerLast = value.recovery.openersLast[0];
  const { error } = await supabase.from('settings').upsert({ key: KEY, value, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
  cache = null;
}

// ------------------------------------------------------------------ horário (Brasília = UTC-3, sem horário de verão)
const SP_OFFSET = 3 * 3600_000;
const spHour = (t: number) => new Date(t - SP_OFFSET).getUTCHours();
export function inWindow(cfg: WaAudioConfig, t = Date.now()) {
  const h = spHour(t);
  return h >= cfg.windowStart && h < cfg.windowEnd;
}
/** Próxima abertura da janela (ex.: 8h de hoje ou de amanhã) + até 15 min aleatórios (não dispara tudo junto). */
export function nextWindowStart(cfg: WaAudioConfig, t = Date.now()) {
  const local = new Date(t - SP_OFFSET);
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), cfg.windowStart) + SP_OFFSET;
  if (start <= t) start += 24 * 3600_000;
  return start + Math.floor(Math.random() * 15 * 60_000);
}
/** "21/11 às 14:30" (Brasília) */
export function spDateTime(t: number) {
  const d = new Date(t - SP_OFFSET);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} às ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

const firstName = (name: string | null | undefined) => {
  const f = String(name ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return f ? f.charAt(0).toUpperCase() + f.slice(1) : '';
};
/** Troca {nome}, {produto}, {link}, {validade} no texto. Sem nome: tira a vírgula/espaço que sobraria. */
/** "Bom dia", "Boa tarde" ou "Boa noite" pelo horário de São Paulo. */
export function saudacao(now = Date.now()) {
  const h = Number(new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hourCycle: 'h23' }).format(now)) % 24;
  return h >= 5 && h < 12 ? 'Bom dia' : h >= 12 && h < 18 ? 'Boa tarde' : 'Boa noite';
}
export function fillText(tpl: string, v: { nome?: string; produto?: string; link?: string; validade?: string; pix?: string; valor?: string; preco?: string; preco_normal?: string; produto_comprado?: string }) {
  let t = tpl.replace(/\{saudacao\}/g, saudacao());
  if (!v.nome) t = t.replace(/\s*\{nome\}\s*,?/g, (m) => (m.startsWith(' ') ? ' ' : '')).replace(/^\s*,\s*/, '');
  return t
    .replace(/\{nome\}/g, v.nome ?? '')
    .replace(/\{produto\}/g, v.produto ?? 'produto')
    .replace(/\{link\}/g, v.link ?? '')
    .replace(/\{validade\}/g, v.validade ?? '')
    .replace(/\{pix\}/g, v.pix ?? '')
    .replace(/\{valor\}/g, v.valor ?? '')
    .replace(/\{produto_comprado\}/g, v.produto_comprado || 'nosso material')
    .replace(/\{preco_normal\}/g, v.preco_normal ?? '')
    .replace(/\{preco\}/g, v.preco ?? '')
    .replace(/ +([,.!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
}

// ------------------------------------------------------------------ áudios
/**
 * Áudio de cada etapa (1º upsell, última chamada, 1º lembrete, último lembrete):
 *  - `explicit` escolhido no painel → SEMPRE esse. Pausado ou apagado → null (nunca troca por outro áudio).
 *  - sem escolha → reveza entre os ativos que NÃO estão escolhidos para outra etapa (`reserved`);
 *    se só sobrarem áudios de outras etapas → null (não manda áudio errado).
 */
async function pickAudio(kind: 'recovery' | 'upsell', o: { explicit?: string | null; reserved?: (string | null | undefined)[] } = {}) {
  const { data, error } = await supabase.from('wa_audios').select('id, file_url, name').eq('kind', kind).eq('active', true);
  if (error || !data?.length) return null;
  const all = data as { id: string; file_url: string; name: string }[];
  if (o.explicit) return all.find((a) => a.id === o.explicit) ?? null;
  const reserved = new Set((o.reserved ?? []).filter(Boolean));
  const pool = all.filter((a) => !reserved.has(a.id));
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
}
/** Áudios de cada etapa do upsell e da recuperação (para nunca misturar). */
const upsellAudio = (cfg: WaAudioConfig, second: boolean) =>
  pickAudio('upsell', second ? { explicit: cfg.upsell2.audio, reserved: [cfg.upsell.audio, cfg.upsellProduct.audio] } : { explicit: cfg.upsell.audio, reserved: [cfg.upsell2.audio, cfg.upsellProduct.audio] });
/** Áudio do upsell por produto: só o escolhido no painel (sem escolha = a campanha não envia). */
const productAudio = (cfg: WaAudioConfig) => (cfg.upsellProduct.audio ? pickAudio('upsell', { explicit: cfg.upsellProduct.audio }) : Promise.resolve(null));
/** Na fila, o upsell por produto é a linha de upsell com attempt = 5 (o 2 é a última chamada; vazio = upsell geral). */
export const PRODUCT_ATTEMPT = 5;
const recoveryAudio = (cfg: WaAudioConfig, last: boolean) =>
  pickAudio('recovery', last ? { explicit: cfg.recovery.audioLast, reserved: [cfg.recovery.audioFirst] } : { explicit: cfg.recovery.audioFirst, reserved: [cfg.recovery.audioLast] });
async function audioById(id: string | null | undefined) {
  if (!id) return null;
  const { data } = await supabase.from('wa_audios').select('id, file_url, name').eq('id', id).maybeSingle();
  return (data as { id: string; file_url: string; name: string } | null) ?? null;
}

// ------------------------------------------------------------------ link rastreável /r/TOKEN
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const newLinkToken = () => Array.from(crypto.randomBytes(22), (b) => B62[b % 62]).join('');
export const isLinkToken = (t: unknown): t is string => typeof t === 'string' && /^[0-9A-Za-z]{20,40}$/.test(t);

async function createLink(p: { kind: 'recovery' | 'upsell'; audioId: string | null; customerId: string | null; orderId: string | null; target: string; expiresAt?: number | null; contactId?: string | null }) {
  const token = newLinkToken();
  const { error } = await supabase.from('wa_links').insert({
    token,
    kind: p.kind,
    audio_id: p.audioId,
    customer_id: p.customerId,
    order_id: p.orderId,
    target_url: p.target,
    expires_at: p.expiresAt ? new Date(p.expiresAt).toISOString() : null,
    ...(p.contactId ? { contact_id: p.contactId } : {}),
  });
  if (error) throw new Error(`link: ${error.message}`);
  return { token, url: `${env.PUBLIC_URL}/r/${token}` };
}

/** UTMs do link: whatsapp / audio / {tipo} / {audio_id} */
function utmQuery(kind: string, audioId: string | null) {
  return new URLSearchParams({ utm_source: 'whatsapp', utm_medium: 'audio', utm_campaign: kind === 'recovery' ? 'recuperacao' : 'upsell', utm_content: audioId ?? 'sem-audio' });
}

/**
 * Clique em /r/TOKEN: soma o clique e devolve para onde levar (com as UTMs).
 * Recuperação: marca no pedido pendente de qual áudio veio. Upsell: o checkout recebe ?wa=TOKEN e grava no pedido novo.
 */
export async function waLinkClick(token: string): Promise<string | null> {
  if (!isLinkToken(token)) return null;
  let link: any = null;
  const rpc = await supabase.rpc('wa_link_click', { p_token: token });
  if (!rpc.error) link = Array.isArray(rpc.data) ? rpc.data[0] : rpc.data;
  else {
    const { data } = await supabase.from('wa_links').select('*').eq('token', token).maybeSingle();
    link = data;
    if (link) await supabase.from('wa_links').update({ clicks: (link.clicks ?? 0) + 1, last_click_at: new Date().toISOString() }).eq('token', token);
  }
  if (!link) return null;
  const q = utmQuery(link.kind, link.audio_id);
  if (/^https:\/\//.test(String(link.target_url))) {
    // site próprio fora do checkout: só as UTMs (o código do link abre dados do comprador, não sai daqui)
    q.set('utm_campaign', 'upsell_produto');
    const site = new URL(link.target_url);
    q.forEach((v, k) => site.searchParams.set(k, v));
    return site.toString();
  }
  if (/[?&]u=2(&|$)/.test(String(link.target_url))) q.set('utm_campaign', 'upsell2'); // última chamada (com desconto)
  if (/[?&]u=p(&|$)/.test(String(link.target_url))) q.set('utm_campaign', 'upsell_produto'); // upsell por produto (campanha própria)
  if (link.kind === 'recovery' && link.order_id) {
    const { data: o } = await supabase.from('orders').select('id, status, tracking').eq('id', link.order_id).maybeSingle();
    if (o && (o as any).status !== 'paid') {
      const tracking = { ...((o as any).tracking ?? {}), wa: token, wa_audio_id: link.audio_id, content_category: 'whatsapp_audio_recuperacao' };
      const r = await supabase.from('orders').update({ tracking, audio_id: link.audio_id, wa_link_token: token }).eq('id', link.order_id);
      if (r.error) await supabase.from('orders').update({ tracking }).eq('id', link.order_id); // sem as colunas novas: fica só no tracking
    }
  } else q.set('wa', token);
  const sep = String(link.target_url).includes('?') ? '&' : '?';
  return `${link.target_url}${sep}${q.toString()}`;
}

/**
 * Pedido novo vindo do link do áudio (?wa=TOKEN + utm_medium=audio): grava no tracking de qual áudio veio.
 * Devolve o link para gravar também nas colunas do pedido. Qualquer outra origem: descarta o "wa" antigo.
 */
export async function resolveWaTracking(tracking: Record<string, string>) {
  const token = tracking.wa;
  delete tracking.wa;
  if (!isLinkToken(token) || tracking.utm_source !== 'whatsapp' || tracking.utm_medium !== 'audio') return null;
  const { data, error } = await supabase.from('wa_links').select('*').eq('token', token).maybeSingle();
  if (error || !data) return null;
  const link = data as { token: string; kind: string; audio_id: string | null; contact_id?: string | null };
  tracking.wa = link.token;
  if (link.audio_id) tracking.wa_audio_id = link.audio_id;
  // contato importado (checkout antigo): categoria própria no relatório e no Purchase
  tracking.content_category = link.kind === 'recovery' ? 'whatsapp_audio_recuperacao' : link.contact_id ? 'whatsapp_audio_importados' : 'whatsapp_audio_upsell';
  return link;
}

// ------------------------------------------------------------------ "pergunta primeiro": só segue se a pessoa responder
/** Linha da fila esperando a pessoa responder a 1ª mensagem (fica no campo de erro: aparece na fila do painel). */
export const AWAIT = 'aguardando resposta';
/** A pessoa respondeu: o áudio e o link já podem ir (e ela conta como "engajada" para a última chamada). */
export const REPLIED = 'respondeu';

/** Espera depois da resposta antes do áudio: parece mais natural do que responder no mesmo segundo. */
export const REPLY_DELAY_MS = 5 * 60_000;

/** Mensagem recebida de alguém: libera o áudio e o link (5 min depois) das conversas que esperavam a resposta dela. */
export async function markReplied(phoneRaw: string) {
  const n = normalizePhoneBR(phoneRaw);
  if (!n) return 0;
  const { data } = await supabase
    .from('wa_queue')
    .update({ run_at: new Date(Date.now() + REPLY_DELAY_MS).toISOString(), error: REPLIED, updated_at: new Date().toISOString() })
    .in('phone', phoneVariants(n))
    .eq('status', 'pending')
    .eq('error', AWAIT)
    .select('id');
  return data?.length ?? 0;
}

/** Início do dia de hoje em Brasília (para o limite diário por número). */
const todayStartSp = (t = Date.now()) => {
  const d = new Date(t - SP_OFFSET);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + SP_OFFSET;
};
/** Quantas conversas de upsell cada número já iniciou hoje. */
export async function coldUsageToday(now = Date.now()) {
  const { data } = await supabase
    .from('integration_logs')
    .select('message')
    .eq('integration', 'whatsapp')
    .eq('ok', true)
    .in('event', ['upsell_texto', 'upsell2_texto', 'upsell_produto_texto'])
    .gte('created_at', new Date(todayStartSp(now)).toISOString())
    .limit(5000);
  const used = new Map<string, number>();
  for (const l of (data ?? []) as any[]) {
    const name = /enviado \((.+)\)/.exec(String(l.message ?? ''))?.[1];
    if (name) used.set(name, (used.get(name) ?? 0) + 1);
  }
  return used;
}
/**
 * 1ª mensagem de um upsell, respeitando o limite diário de cada número: vai pelo número menos usado hoje que ainda
 * tem vaga. Todos no limite → { capped: true } (a linha fica para amanhã).
 */
/** Chave curta de cada frase (vai no log: "enviado (checkout5) · v:ab12cd"), para saber o que cada número já usou. */
export const variantKey = (tpl: string) => crypto.createHash('sha1').update(tpl.trim()).digest('hex').slice(0, 6);
const recentVariants = new Map<string, string[]>(); // número → últimas frases enviadas (mais nova no fim)
let variantsSeededAt = 0;
/** Lê dos logs (últimos 3 dias) as frases que cada número enviou: o rodízio continua mesmo depois de reiniciar. */
async function seedVariants() {
  if (Date.now() - variantsSeededAt < 10 * 60_000) return;
  variantsSeededAt = Date.now();
  // sem o histórico, o rodízio segue só com a memória: nunca impede o envio
  const { data, error } = await supabase
    .from('integration_logs')
    .select('message, created_at')
    .eq('integration', 'whatsapp')
    .eq('ok', true)
    .like('message', '%· v:%')
    .gte('created_at', new Date(Date.now() - 3 * 86_400_000).toISOString())
    .order('created_at', { ascending: true })
    .limit(3000)
    .then((r) => r, (e) => ({ data: null, error: e }));
  if (error || !data) return;
  recentVariants.clear();
  for (const l of (data ?? []) as any[]) {
    const m = /enviado \((.+?)\) · v:([0-9a-f]{6})/.exec(String(l.message ?? ''));
    if (m) rememberVariant(m[1], m[2]);
  }
}
export function rememberVariant(instance: string, key: string) {
  const list = recentVariants.get(instance) ?? [];
  list.push(key);
  recentVariants.set(instance, list.slice(-10));
}
/** Escolhe a frase para este número: nunca uma das últimas que ele mesmo mandou (até 3); entre as outras, sorteia. */
export function pickVariant(instance: string, templates: string[]) {
  const recent = recentVariants.get(instance) ?? [];
  const avoid = new Set(recent.slice(-Math.min(templates.length - 1, 3)));
  // prefere a frase que este número usou menos vezes
  const pool = templates.filter((t) => !avoid.has(variantKey(t)));
  const options = pool.length ? pool : templates;
  const count = (t: string) => recent.filter((k) => k === variantKey(t)).length;
  const min = Math.min(...options.map(count));
  const best = options.filter((t) => count(t) === min);
  return best[crypto.randomInt(best.length)];
}

/**
 * 1ª mensagem (upsell, última chamada, importados, lembretes): cada número envia uma VARIAÇÃO diferente das últimas
 * que ele mesmo mandou. Com `cap`: respeita o limite diário de conversas novas por número (todos no limite →
 * { capped: true }, a linha fica para depois).
 */
/** Última 1ª mensagem (fria) de cada número nas últimas 24 h: logs + o que este servidor acabou de enviar. */
const coldSentMem = new Map<string, number>();
async function lastColdSend() {
  const out = new Map(coldSentMem);
  const { data } = await supabase
    .from('integration_logs')
    .select('message, created_at')
    .eq('integration', 'whatsapp')
    .eq('ok', true)
    .like('event', '%_texto')
    .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString())
    .order('created_at', { ascending: false })
    .limit(2000)
    .then((r) => r, () => ({ data: null }) as any);
  for (const l of (data ?? []) as any[]) {
    const name = /enviado \((.+?)\)/.exec(String(l.message ?? ''))?.[1];
    const t = new Date(l.created_at).getTime();
    if (name && t > (out.get(name) ?? 0)) out.set(name, t);
  }
  return out;
}

/**
 * 1ª mensagem (upsell, última chamada, importados, lembretes): cada número envia uma VARIAÇÃO diferente das últimas
 * que ele mesmo mandou, e nunca duas 1ªs mensagens seguidas em menos de `coldGapMinutes` (sem rajada).
 * Com `cap` (upsell): só números estáveis (sem queda/reconexão recente) e dentro do limite diário; sem número
 * livre → { capped: true, retryAt } (a linha espera, nada se perde).
 */
async function sendOpener(
  phone: string,
  templates: string[],
  vars: Parameters<typeof fillText>[1],
  wa: WhatsAppConfig,
  cap?: WaAudioConfig,
  gapMinutes = 10,
): Promise<SendResult & { capped?: boolean; retryAt?: number }> {
  await seedVariants();
  const tpls = templates.length ? templates : ['Oi {nome}, tudo bem? Posso falar com você um segundo?'];
  // número aquecendo (novo, caiu ou reconectou) não manda 1ª mensagem para quem não conhece;
  // upsell: também fora quem caiu/reconectou há pouco (número instável)
  const blocked = cap ? await upsellBlockedInstances().catch(() => new Map<string, number>()) : new Map([...(await warmingInstances().catch(() => new Set<string>()))].map((n) => [n, 0] as const));
  let names = wa.instances.filter((i) => i.active && i.name && !blocked.has(i.name)).map((i) => i.name);
  if (!names.length && blocked.size) return cap ? { ok: false, capped: true, error: 'números em aquecimento ou reconectados há pouco' } : { ok: false, error: 'Todos os números estão em aquecimento' };
  const last = await lastColdSend();
  const gap = (cap?.safety.coldGapMinutes ?? gapMinutes) * 60_000;
  const now = Date.now();
  if (cap) {
    const used = await coldUsageToday();
    names = names.filter((n) => (used.get(n) ?? 0) < cap.safety.dailyCapPerNumber).sort((a, b) => (used.get(a) ?? 0) - (used.get(b) ?? 0));
    if (!names.length) return { ok: false, capped: true, error: 'limite diário dos números atingido' };
    // intervalo mínimo por número: quem mandou há pouco espera a vez
    const free = names.filter((n) => now - (last.get(n) ?? 0) >= gap);
    if (!free.length) return { ok: false, capped: true, error: 'intervalo entre mensagens', retryAt: Math.min(...names.map((n) => (last.get(n) ?? 0) + gap)) };
    names = free;
  } else {
    // lembretes não esperam: vai pelo número que está há mais tempo sem mandar 1ª mensagem
    names = names.sort((a, b) => (last.get(a) ?? 0) - (last.get(b) ?? 0));
  }
  let r: SendResult = { ok: false, error: 'Nenhuma instância ativa' };
  for (const name of names) {
    const tpl = pickVariant(name, tpls);
    r = await sendWhatsAppText(phone, fillText(tpl, vars), wa, { instance: name });
    if (r.ok) {
      rememberVariant(r.instance ?? name, variantKey(tpl));
      coldSentMem.set(r.instance ?? name, Date.now());
      return { ...r, variant: variantKey(tpl) };
    }
    if (/não tem WhatsApp|inválido/i.test(r.error ?? '')) return r;
  }
  return r;
}

/** só para os testes */
export const _sendOpenerForTest = (...a: Parameters<typeof sendOpener>) => sendOpener(...a);
export const _resetColdSentForTest = () => coldSentMem.clear();

// ------------------------------------------------------------------ quem pode receber o upsell
async function targetCheckout(slug: string) {
  if (!slug) return null;
  const { data } = await supabase.from('checkouts').select('id, slug, name, product_id, product:products(name)').eq('slug', slug).maybeSingle();
  return (data as any) ?? null;
}
/** Para onde o link do upsell leva: a página de vendas (se escolhida e ativa) ou o checkout. Devolve também o checkout que cobra. */
async function upsellTarget(c: { page_slug: string; checkout_slug: string }): Promise<{ ck: any; path: string; site?: string | null } | null> {
  if (c.page_slug) {
    const { data } = await supabase.from('upsell_pages').select('slug, active, design, checkout:checkouts(id, slug, name, product_id, product:products(name))').eq('slug', c.page_slug).maybeSingle();
    const p = data as any;
    if (p?.active && p.checkout?.product_id) return { ck: p.checkout, path: `/oferta/${p.slug}`, site: p.design?.cta_url ?? null };
  }
  const ck = await targetCheckout(c.checkout_slug);
  return ck?.product_id ? { ck, path: `/checkout?produto_id=${encodeURIComponent(ck.slug)}` } : null;
}

/** Motivo para NÃO enviar o upsell (ou null = pode enviar). */
export async function upsellBlocked(p: { customerId: string | null; phone: string; productId: string; ignoreQueueId?: string; ignoreOrderId?: string | null; ignoreContactId?: string | null }): Promise<string | null> {
  if ((await optedOut([p.phone])).size) return 'pediu para sair';
  const none = Promise.resolve({ data: [] as any[] });
  const [paid, subs, recent] = await Promise.all([
    p.customerId ? supabase.from('orders').select('id, items:order_items(product_id)').eq('customer_id', p.customerId).eq('status', 'paid').limit(300) : none,
    p.customerId ? supabase.from('subscriptions').select('status, product_ids').eq('customer_id', p.customerId).in('status', ['active', 'past_due']) : none,
    supabase
      .from('wa_queue')
      .select('*')
      .eq('kind', 'upsell')
      .in('phone', phoneVariants(p.phone))
      .in('status', ['pending', 'sending', 'done'])
      .gte('created_at', new Date(Date.now() - 7 * 24 * 3600_000).toISOString()),
  ]);
  if (((paid.data ?? []) as any[]).some((o) => (o.items ?? []).some((i: any) => i.product_id === p.productId))) return 'já comprou o produto';
  if (((subs.data ?? []) as any[]).some((s) => (s.product_ids ?? []).includes(p.productId))) return 'já é assinante';
  // o upsell 2 é a continuação do 1º (mesmo pedido): não conta como "outro upsell"
  if (((recent.data ?? []) as any[]).some((r) => r.id !== p.ignoreQueueId && !(p.ignoreOrderId && r.order_id === p.ignoreOrderId) && !(p.ignoreContactId && r.contact_id === p.ignoreContactId)))
    return 'já recebeu um upsell nos últimos 7 dias';
  return null;
}

/** Venda aprovada → agenda o upsell por áudio (só vendas da plataforma, não renovação nem upsell). */
export async function scheduleUpsell(orderId: string) {
  const [cfg, wa] = await Promise.all([getWaAudioConfig(), getWhatsAppConfig()]);
  if (!cfg.enabled || !wa.enabled) return null;
  const pc = cfg.upsellProduct;
  const productOn = pc.enabled && pc.product_ids.length > 0 && Boolean(pc.page_slug || pc.checkout_slug);
  const mainOn = cfg.upsell.enabled && Boolean(cfg.upsell.checkout_slug || cfg.upsell.page_slug) && cfg.upsell.product_ids.length > 0;
  if (!productOn && !mainOn) return null;
  const { data: o } = await supabase.from('orders').select('id, kind, status, checkout_id, customer_id, provider, tracking, paid_at, customer:customers(phone), items:order_items(product_id)').eq('id', orderId).maybeSingle();
  const order = o as any;
  if (!order || order.status !== 'paid' || order.kind === 'renewal' || order.tracking?.upsell_of || order.tracking?.renewed_from) return null;
  if (order.provider === 'stripe') return null; // compra internacional: o upsell é em português e no Pix
  const bought = (ids: string[]) => (order.items ?? []).some((i: any) => ids.includes(i.product_id));
  const forProduct = productOn && bought(pc.product_ids);
  // só quem pagou um dos produtos escolhidos no painel (produto principal ou order bump)
  if (!forProduct && !(mainOn && bought(cfg.upsell.product_ids))) return null;
  const phone = normalizePhoneBR(order.customer?.phone);
  if (!phone) return null;
  const owner = await ownerOrgId();
  if (owner && (await orgOfOrder(orderId)) !== owner) return null; // o WhatsApp da plataforma não é usado para produtores
  if (forProduct) {
    // upsell por produto (ex.: Gerador para quem comprou as Etiquetas): vai NO LUGAR do upsell geral
    const pck = (await upsellTarget(pc))?.ck;
    const ready = pck?.product_id && pck.id !== order.checkout_id && (await productAudio(cfg));
    const why = ready ? await upsellBlocked({ customerId: order.customer_id, phone, productId: pck.product_id }) : 'sem página ou áudio';
    if (!why) {
      const runAt = new Date(order.paid_at ?? Date.now()).getTime() + pc.delayMinutes * 60_000;
      const { error } = await supabase.from('wa_queue').insert({ kind: 'upsell', attempt: PRODUCT_ATTEMPT, status: 'pending', step: 0, customer_id: order.customer_id, order_id: orderId, phone, run_at: new Date(runAt).toISOString() });
      if (error && error.code !== '23505') logger.warn({ orderId, err: error.message }, 'Upsell por produto não agendado');
      return error ? null : 'agendado';
    }
    // já tem o produto da campanha (ou campanha sem áudio): segue para o upsell geral, se o produto estiver nele
    if (why === 'pediu para sair' || why.startsWith('já recebeu')) return why;
    if (!(mainOn && bought(cfg.upsell.product_ids))) return why;
  }
  const ck = (await upsellTarget(cfg.upsell))?.ck;
  if (!ck?.product_id || ck.id === order.checkout_id) return null;
  if (!(await upsellAudio(cfg, false))) return null; // sem o áudio do upsell (ou pausado): nada a fazer
  const why = await upsellBlocked({ customerId: order.customer_id, phone, productId: ck.product_id });
  if (why) return why;
  const runAt = new Date(order.paid_at ?? Date.now()).getTime() + cfg.upsell.delayMinutes * 60_000;
  const { error } = await supabase.from('wa_queue').insert({ kind: 'upsell', status: 'pending', step: 0, customer_id: order.customer_id, order_id: orderId, phone, run_at: new Date(runAt).toISOString() });
  if (error && error.code !== '23505') logger.warn({ orderId, err: error.message }, 'Upsell por áudio não agendado');
  return error ? null : 'agendado';
}

/** 3º lembrete automático: entra na fila como áudio (true) — sem áudio ativo ou sem a tabela, segue o texto (false). */
/**
 * Lembrete automático `attempt` (1º, 2º ou 3º) marcado no painel: entra na fila como a sequência
 * texto curto → áudio → link + Pix (true). Fora do horário, sem áudio, produto não marcado ou sem o SQL: segue o texto (false).
 */
export async function queueRecoveryAudio(o: any, attempt = 3): Promise<boolean> {
  const cfg = await getWaAudioConfig();
  if (!cfg.enabled || !cfg.recovery.enabled || !cfg.recovery.attempts.includes(attempt)) return false;
  // só a recuperação dos produtos escolhidos no painel vai por áudio; os outros seguem em texto
  if (!(o.items ?? []).some((i: any) => i.kind === 'main' && cfg.recovery.product_ids.includes(i.product_id))) return false;
  if (!inWindow(cfg)) return false; // fora do horário: o lembrete vai em texto na hora (não atrasa a recuperação)
  const phone = normalizePhoneBR(o.customer?.phone);
  if (!phone) return false;
  const last = attempt === Math.max(...cfg.recovery.attempts) && attempt > 1;
  const audio = await recoveryAudio(cfg, last); // o áudio desta etapa; pausado/sem áudio → o lembrete vai em texto
  if (!audio) return false;
  if (last) {
    // o último lembrete substitui o 1º que ainda esperava resposta (nunca dois áudios na mesma conversa)
    await supabase.from('wa_queue').update({ status: 'canceled', error: 'substituído pelo último lembrete', updated_at: new Date().toISOString() }).eq('order_id', o.id).eq('kind', 'recovery').eq('status', 'pending').eq('error', AWAIT);
  }
  const { error } = await supabase.from('wa_queue').insert({ kind: 'recovery', attempt, status: 'pending', step: 0, customer_id: o.customer_id, order_id: o.id, phone, audio_id: audio.id, run_at: new Date().toISOString() });
  if (error && /attempt/i.test(error.message)) logger.warn('Rode no Supabase o SQL 20261122000000_wa_queue_attempt.sql (recuperação por áudio em mais de um lembrete)');
  return !error;
}

// ------------------------------------------------------------------ fila (com trava)
type Row = { id: string; kind: 'recovery' | 'upsell'; attempt?: number | null; contact_id?: string | null; step: number; customer_id: string | null; order_id: string | null; phone: string; audio_id: string | null; instance: string | null; link_token: string | null; attempts: number };
type Next = { status: 'pending' | 'done' | 'skipped' | 'failed'; step?: number; run_at?: number; error?: string | null; audio_id?: string | null; instance?: string | null; link_token?: string | null };

async function customerName(id: string | null) {
  if (!id) return '';
  const { data } = await supabase.from('customers').select('name').eq('id', id).maybeSingle();
  return firstName((data as any)?.name);
}

const brlFmt = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/**
 * Upsell (attempt vazio) e upsell 2 / última chamada (attempt = 2):
 *  0 = texto de abertura, 1 = áudio, 2 = link com a validade (no upsell 2, o link dá o 1º mês com desconto).
 */
async function upsellStep(row: Row, cfg: WaAudioConfig, wa: WhatsAppConfig): Promise<Next> {
  const second = row.attempt === 2;
  const prod = row.attempt === PRODUCT_ATTEMPT; // upsell por produto (campanha própria)
  const tag = second ? 'upsell2' : prod ? 'upsell_produto' : 'upsell';
  const camp = prod ? cfg.upsellProduct : cfg.upsell; // página, textos, intervalo e validade da campanha desta linha
  const target = await upsellTarget(camp);
  const ck = target?.ck;
  if (!camp.enabled || !target || !ck?.product_id) return { status: 'skipped', error: 'upsell desligado ou sem checkout/página' };
  if (second && (!cfg.upsell2.enabled || !target.path.startsWith('/oferta/'))) return { status: 'skipped', error: 'última chamada desligada ou sem página de vendas' };
  const produto = ck.product?.name ?? ck.name ?? 'Clube';
  const contact = row.contact_id ? await contactById(row.contact_id) : null; // contato importado (checkout antigo)
  const nome = contact ? firstName(contact.first_name || contact.name) : await customerName(row.customer_id);
  if (row.step === 0) {
    if (row.contact_id && !contact) return { status: 'skipped', error: 'contato apagado' };
    if (contact && !second && !cfg.contacts.enabled) return { status: 'skipped', error: 'envio para contatos importados pausado' };
    const why = contact
      ? await contactBlocked(contact, ck.product_id, row.id)
      : row.customer_id
        ? await upsellBlocked({ customerId: row.customer_id, phone: row.phone, productId: ck.product_id, ignoreQueueId: row.id, ignoreOrderId: second ? row.order_id : null })
        : null;
    if (why) return { status: 'skipped', error: why };
    // o áudio da última chamada não entra no revezamento do 1º upsell (e vice-versa)
    // o áudio desta etapa (apresentação ou última chamada): nunca o de outra etapa
    const audio = prod ? await productAudio(cfg) : await upsellAudio(cfg, second);
    if (!audio) return { status: 'skipped', error: second ? 'áudio da última chamada pausado ou não escolhido' : 'áudio do upsell pausado ou não escolhido' };
    // 1ª mensagem: a da última chamada, a dos contatos importados ("você já comprou … com a gente") ou a do upsell
    const openers = (second ? cfg.upsell2.openers : prod ? cfg.upsellProduct.openers : contact ? cfg.contacts.openers : cfg.upsell.openers) ?? [];
    const r = await sendOpener(row.phone, openers, { nome, produto, produto_comprado: contact?.last_product ?? '' }, wa, cfg);
    // todos os números já iniciaram o máximo de conversas hoje: fica para amanhã (não força o número)
    if (r.capped) {
      // todos aquecendo: tenta de novo em 1 h; passou de 1 dia esperando, desiste (o upsell perde o sentido)
      // número livre logo: espera só o intervalo (com uma folga aleatória para não sair tudo no mesmo segundo)
      if (r.retryAt) {
        const at = r.retryAt + 30_000 + Math.floor(Math.random() * 120_000);
        return { status: 'pending', step: 0, run_at: inWindow(cfg, at) ? at : nextWindowStart(cfg, at) }; // só vai para amanhã se passar do horário
      }
      if (/aquecimento|reconectados/.test(r.error ?? '')) {
        if (Date.now() - new Date((row as any).created_at ?? Date.now()).getTime() > 24 * 3600_000) return { status: 'skipped', error: 'números em aquecimento' };
        return { status: 'pending', step: 0, run_at: nextWindowStart(cfg, Date.now() + 3600_000) };
      }
      return { status: 'pending', step: 0, run_at: nextWindowStart(cfg, Date.now() + 60_000) };
    }
    await logWa(row.order_id, `${tag}_texto`, r);
    if (!r.ok) return { status: 'failed', error: r.error ?? 'falhou' };
    // pergunta primeiro: o áudio e o link só vão se a pessoa responder (até X horas); sem resposta, para
    if (cfg.safety.replyGate) return { status: 'pending', step: 1, run_at: Date.now() + cfg.safety.waitHours * 3600_000, audio_id: audio.id, instance: r.instance ?? null, error: AWAIT };
    return { status: 'pending', step: 1, run_at: Date.now() + camp.gapSeconds * 1000, audio_id: audio.id, instance: r.instance ?? null };
  }
  if (row.step === 1) {
    if ((row as any).error === AWAIT) return { status: 'skipped', error: `não respondeu em ${cfg.safety.waitHours} h` };
    const audio = await audioById(row.audio_id);
    let r = audio ? await sendWhatsAppAudio(row.phone, audio.file_url, wa, { instance: row.instance ?? undefined }) : { ok: false, error: 'áudio apagado' };
    if (!r.ok && audio && row.instance) r = await sendWhatsAppAudio(row.phone, audio.file_url, wa); // o número da conversa caiu
    await logWa(row.order_id, `${tag}_audio`, r);
    // mesmo se o áudio falhar, manda o link (a pessoa já recebeu o "posso falar com você?"); mantém o "respondeu"
    const wait = 15_000; // 15 s depois do áudio vai o vídeo (se houver) ou o link
    return { status: 'pending', step: 2, run_at: Date.now() + wait, instance: r.ok ? (r.instance ?? row.instance) : row.instance, error: r.ok ? ((row as any).error ?? null) : `áudio: ${r.error}`, ...(r.ok ? {} : { audio_id: null }) };
  }
  // vídeo depois do áudio (só na campanha por produto); se falhar, o link vai mesmo assim
  const video = prod ? cfg.upsellProduct.video_url : null;
  if (row.step === 2 && video) {
    const r = await sendWhatsAppVideo(row.phone, video, fillText(cfg.upsellProduct.video_caption, { nome, produto }), wa, { instance: row.instance ?? undefined });
    await logWa(row.order_id, `${tag}_video`, r);
    return { status: 'pending', step: 3, run_at: Date.now() + 20_000, instance: r.ok ? (r.instance ?? row.instance) : row.instance };
  }
  const expires = Date.now() + (second ? cfg.upsell2.validityHours : camp.validityHours) * 3600_000;
  // página cujo botão leva a um site (ex.: Gerador): o link da campanha vai direto para o site
  // ?u=2 = última chamada; ?u=p = upsell por produto (o link dá o preço promocional da campanha)
  const link = await createLink({ kind: 'upsell', audioId: row.audio_id, customerId: row.customer_id, orderId: null, target: second ? `${target.path}?u=2` : prod ? (target.site ?? `${target.path}?u=p`) : target.path, expiresAt: expires, contactId: row.contact_id ?? null });
  const ownLink = prod && target.site && cfg.upsellProduct.link_base ? `${cfg.upsellProduct.link_base}${link.token}` : null; // link com o nome do site
  const promo = second ? cfg.upsell2.firstMonthCents : prod ? cfg.upsellProduct.promoCents : cfg.upsell.firstMonthCents;
  const { loadCheckout } = await import('./orders.js');
  const normalCents = await loadCheckout(ck.slug).then((c) => c.price_cents as number).catch(() => null);
  const precoNormal = normalCents ? brlFmt(normalCents) : '';
  const text = fillText(second ? cfg.upsell2.linkText : camp.linkText, { nome, produto, link: ownLink ?? link.url, validade: spDateTime(expires), preco: promo ? brlFmt(promo) : precoNormal, preco_normal: precoNormal });
  const linkPreview = !!ownLink; // cartão com o nome e a imagem do site
  let r = await sendWhatsAppText(row.phone, text, wa, { instance: row.instance ?? undefined, linkPreview });
  if (!r.ok && row.instance) r = await sendWhatsAppText(row.phone, text, wa, { linkPreview });
  await logWa(row.order_id, `${tag}_link`, r);
  return r.ok ? { status: 'done', link_token: link.token } : { status: 'failed', error: r.error ?? 'falhou', link_token: link.token };
}

/**
 * Recuperação (lembretes marcados no painel, ex.: 1º e 3º):
 *  0 = texto curto ("Vi que você não finalizou a compra, posso falar com você um segundo?"), 1 = áudio, 2 = link + Pix.
 * Se o texto curto falhar, vai o lembrete em texto como antes (e o e-mail, se o WhatsApp estiver fora).
 */
async function recoveryStep(row: Row, cfg: WaAudioConfig, wa: WhatsAppConfig): Promise<Next> {
  const attempt = row.attempt ?? 3;
  const { data } = await supabase.from('orders').select(WA_RECOVERY_SELECT).eq('id', row.order_id ?? '').maybeSingle();
  const o = data as any;
  if (!o) return { status: 'skipped', error: 'pedido não encontrado' };
  if (!['pending', 'expired'].includes(o.status)) return { status: 'skipped', error: 'pedido já pago ou cancelado' };
  const { count } = await supabase.from('orders').select('id', { count: 'exact', head: true }).eq('customer_id', o.customer_id).eq('status', 'paid').gte('created_at', o.created_at);
  if ((count ?? 0) > 0) return { status: 'skipped', error: 'já comprou' };
  const nome = firstName(o.customer?.name);
  const produto = (o.items ?? []).find((i: any) => i.kind === 'main')?.name ?? 'seu pedido';
  if (row.step === 0) {
    const last = attempt > 1 && attempt === Math.max(...cfg.recovery.attempts, attempt);
    const r = await sendOpener(row.phone, (last ? cfg.recovery.openersLast : cfg.recovery.openers) ?? [], { nome, produto }, wa);
    await logWa(o.id, `recovery_${attempt}_texto`, r);
    if (!r.ok) {
      // plano B: o lembrete em texto, como era antes (e o e-mail, se o WhatsApp estiver fora)
      const t = await sendRecoveryText(o, attempt, wa);
      await logWa(o.id, `recovery_${attempt}`, t);
      if (!t.ok) await recoveryEmailFallback(o.id, o.customer_id, attempt);
      return { status: t.ok ? 'done' : 'failed', error: `texto: ${r.error}${t.ok ? ' (foi o lembrete em texto)' : ''}`, audio_id: null };
    }
    // 1º lembrete com áudio: pergunta primeiro; o áudio e o link + Pix só se a pessoa responder (o último lembrete vai direto)
    if (!last && cfg.safety.recoveryGateFirst) return { status: 'pending', step: 1, run_at: Date.now() + cfg.safety.waitHours * 3600_000, instance: r.instance ?? null, error: AWAIT };
    return { status: 'pending', step: 1, run_at: Date.now() + cfg.recovery.gapSeconds * 1000, instance: r.instance ?? null };
  }
  if (row.step === 1) {
    if ((row as any).error === AWAIT) return { status: 'skipped', error: `não respondeu em ${cfg.safety.waitHours} h` };
    const audio = await audioById(row.audio_id); // o escolhido quando entrou na fila (sem trocar por outro)
    let r = audio ? await sendWhatsAppAudio(row.phone, audio.file_url, wa, { instance: row.instance ?? undefined }) : { ok: false, error: 'nenhum áudio de recuperação ativo' };
    if (!r.ok && audio && row.instance) r = await sendWhatsAppAudio(row.phone, audio.file_url, wa); // o número da conversa caiu
    await logWa(o.id, `recovery_${attempt}_audio`, r);
    // mesmo se o áudio falhar, manda o link e o Pix (a pessoa já recebeu o "posso falar com você?")
    return { status: 'pending', step: 2, run_at: Date.now() + 12_000, instance: r.ok ? (r.instance ?? row.instance) : row.instance, audio_id: r.ok ? (audio?.id ?? null) : null, error: r.ok ? null : `áudio: ${r.error}` };
  }
  const link = await createLink({ kind: 'recovery', audioId: row.audio_id, customerId: o.customer_id, orderId: o.id, target: `/pedido/${o.public_token}` });
  // logo depois do áudio: "segue aqui o link que a gente acabou de falar" + o Pix copia e cola numa mensagem separada
  const pixValid = wa.recovery.includePix && o.status === 'pending' && o.pix_code && (!o.expires_at || new Date(o.expires_at) > new Date());
  const text = fillText(cfg.recovery.linkText, {
    nome,
    produto,
    link: link.url,
    valor: (o.total_cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }),
    pix: pixValid ? '\n\n📋 O Pix copia e cola vai na próxima mensagem: toque e segure para copiar.' : '',
  });
  let r = await sendWhatsAppText(row.phone, text, wa, { instance: row.instance ?? undefined });
  if (!r.ok && row.instance) r = await sendWhatsAppText(row.phone, text, wa); // o número da conversa caiu: vai por outro
  if (r.ok && pixValid) await sendWhatsAppText(row.phone, o.pix_code, wa, { instance: r.instance }).catch(() => null);
  await logWa(o.id, `recovery_${attempt}_link`, r);
  return r.ok ? { status: 'done', link_token: link.token } : { status: 'failed', error: r.error ?? 'falhou', link_token: link.token };
}

let draining = false;
/** Processa a fila: cada registro avança UM passo por vez (com trava: dois servidores nunca enviam o mesmo). */
/** Devolve em quantos ms vence o próximo passo desta rodada (até 1 min), para ele sair na hora certa. */
export async function processWaQueue(max = 10): Promise<number | undefined> {
  if (draining) return;
  draining = true;
  let soon: number | undefined;
  try {
    const [cfg, wa] = await Promise.all([getWaAudioConfig(), getWhatsAppConfig()]);
    const now = Date.now();
    // travado há mais de 10 min (servidor reiniciou no meio do envio): não arrisca repetir
    await supabase.from('wa_queue').update({ status: 'failed', error: 'interrompido no meio do envio', locked_at: null }).eq('status', 'sending').lt('locked_at', new Date(now - 10 * 60_000).toISOString());
    const { data, error } = await supabase.from('wa_queue').select('*').eq('status', 'pending').lte('run_at', new Date(now).toISOString()).order('run_at', { ascending: true }).limit(max);
    if (error || !data?.length) return;
    for (const row of data as Row[]) {
      const { data: claimed } = await supabase
        .from('wa_queue')
        .update({ status: 'sending', locked_at: new Date().toISOString(), attempts: (row.attempts ?? 0) + 1 })
        .eq('id', row.id)
        .eq('status', 'pending')
        .select('id');
      if (!claimed?.length) continue; // outro processo pegou
      let next: Next;
      try {
        if (!cfg.enabled || !wa.enabled) next = { status: 'skipped', error: 'áudios ou WhatsApp desligados' };
        else if ((await optedOut([row.phone])).size) next = { status: 'skipped', error: 'pediu para sair' };
        else if (row.step === 0 && !inWindow(cfg)) next = { status: 'pending', step: 0, run_at: nextWindowStart(cfg) }; // fora das 8h–20h: espera
        else next = row.kind === 'upsell' ? await upsellStep(row, cfg, wa) : await recoveryStep(row, cfg, wa);
      } catch (e: any) {
        next = { status: 'failed', error: String(e?.message ?? e).slice(0, 300) };
      }
      await supabase
        .from('wa_queue')
        .update({
          status: next.status,
          step: next.step ?? row.step,
          run_at: new Date(next.run_at ?? Date.now()).toISOString(),
          locked_at: null,
          updated_at: new Date().toISOString(),
          ...(next.error !== undefined ? { error: next.error?.slice(0, 500) ?? null } : {}),
          ...(next.audio_id !== undefined ? { audio_id: next.audio_id } : {}),
          ...(next.instance !== undefined ? { instance: next.instance } : {}),
          ...(next.link_token !== undefined ? { link_token: next.link_token } : {}),
        })
        .eq('id', row.id);
      const wait = next.status === 'pending' ? (next.run_at ?? Date.now()) - Date.now() : Infinity;
      if (wait <= 60_000) soon = Math.max(0, Math.min(soon ?? wait, wait));
      // contato importado: a lista mostra se já recebeu (ou por que foi pulado)
      if (row.contact_id && row.kind === 'upsell' && !row.attempt && next.status !== 'pending') {
        await supabase
          .from('wa_contacts')
          .update(next.status === 'done' ? { status: 'sent' } : { status: 'skipped', skip_reason: (next.error ?? next.status).slice(0, 200) })
          .eq('id', row.contact_id);
      }
    }
  } catch (e) {
    logger.warn({ err: (e as Error)?.message }, 'Fila de áudios falhou');
  } finally {
    draining = false;
  }
  return soon;
}

// ------------------------------------------------------------------ descadastro pela Evolution (mensagens recebidas)
export const evolutionWebhookSig = () => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update('evolution-webhook').digest('hex').slice(0, 32);
export const evolutionWebhookUrl = () => `${env.PUBLIC_URL}/api/webhooks/evolution/${evolutionWebhookSig()}`;

/** Mensagem recebida (MESSAGES_UPSERT): "SAIR", "PARAR" ou "CANCELAR" descadastram o número. */
export async function handleEvolutionEvent(body: any) {
  const event = String(body?.event ?? '').toLowerCase().replace(/_/g, '.');
  if (event && event !== 'messages.upsert') return 0;
  const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.data?.messages) ? body.data.messages : [body?.data];
  let n = 0;
  for (const m of list) {
    if (!m?.key || m.key.fromMe) continue;
    const jid = String(m.key.remoteJidAlt ?? m.key.remoteJid ?? '');
    if (!jid.endsWith('@s.whatsapp.net')) continue; // grupos e listas: ignora
    const text = m.message?.conversation ?? m.message?.extendedTextMessage?.text ?? '';
    const word = optOutWord(text);
    if (word) {
      if (await registerOptOut(jid.split('@')[0], word)) n++;
    } else if (m.message) {
      // qualquer outra resposta (texto, áudio, figurinha…): libera o áudio e o link de quem esperava a resposta
      await markReplied(jid.split('@')[0]).catch(() => 0);
    }
  }
  return n;
}

/**
 * Liga na instância o aviso de mensagens recebidas (para o SAIR funcionar).
 * Se a instância já manda os avisos para OUTRO endereço (ex.: um robô), não troca sem `force`.
 */
export async function registerOptOutWebhook(name: string, force = false): Promise<{ ok: boolean; message: string; current?: string | null }> {
  const wa = await getWhatsAppConfig();
  const inst = wa.instances.find((i) => i.name === name);
  if (!wa.apiUrl || !inst) return { ok: false, message: 'Instância não encontrada nas Integrações' };
  const key = tokenFor(wa, inst);
  const url = evolutionWebhookUrl();
  const cur = await evoCall(wa, 'GET', `/webhook/find/${encodeURIComponent(name)}`, key).catch(() => null);
  const curUrl: string | null = cur?.json?.webhook?.url ?? cur?.json?.url ?? null;
  const curOn = cur?.json?.webhook?.enabled ?? cur?.json?.enabled ?? false;
  // ligado para cá, mas sem o aviso de mensagens recebidas (MESSAGES_UPSERT): religa com o evento certo
  const curEvents: unknown = cur?.json?.webhook?.events ?? cur?.json?.events;
  const hasUpsert = !Array.isArray(curEvents) || !curEvents.length || curEvents.some((e) => /messages[._]upsert/i.test(String(e)));
  if (curUrl === url && curOn && hasUpsert) return { ok: true, message: 'Já estava ligado', current: curUrl };
  if (curUrl && curOn && curUrl !== url && !force) return { ok: false, message: 'Esta instância já envia as mensagens para outro endereço. Trocar pode desligar outro sistema (ex.: um robô).', current: curUrl };
  const v2 = await evoCall(wa, 'POST', `/webhook/set/${encodeURIComponent(name)}`, key, { webhook: { enabled: true, url, byEvents: false, base64: false, events: ['MESSAGES_UPSERT'] } });
  if (v2.ok) return { ok: true, message: 'Descadastro (SAIR) ligado' };
  const v1 = await evoCall(wa, 'POST', `/webhook/set/${encodeURIComponent(name)}`, key, { enabled: true, url, webhook_by_events: false, webhook_base64: false, events: ['MESSAGES_UPSERT'] });
  if (v1.ok) return { ok: true, message: 'Descadastro (SAIR) ligado' };
  return { ok: false, message: `A Evolution recusou: ${evoMsg(v2.json, v2.raw)}` };
}

// ------------------------------------------------------------------ respostas que não chegaram
/**
 * De hora em hora: confere se cada número do WhatsApp avisa o sistema quando a pessoa responde.
 * Sem esse aviso, quem responde "pode sim" nunca recebe o áudio e o link (ficava "não respondeu").
 * Número que estava sem o aviso: liga e recupera as respostas dos últimos dias. Número que manda as mensagens
 * para OUTRO sistema (ex.: um robô) não é trocado sozinho: fica registrado para o dono decidir.
 */
let lastHookCheck = 0;
export async function ensureReplyWebhooks(now = Date.now()) {
  if (now - lastHookCheck < 3600_000) return [];
  lastHookCheck = now;
  const wa = await getWhatsAppConfig();
  if (!wa.enabled || !wa.apiUrl) return [];
  const out: { instance: string; ok: boolean; message: string; recovered?: number }[] = [];
  for (const inst of wa.instances.filter((i) => i.active && i.name)) {
    const r = await registerOptOutWebhook(inst.name).catch((e) => ({ ok: false, message: String(e?.message ?? e) }) as { ok: boolean; message: string });
    if (r.ok && r.message === 'Já estava ligado') continue;
    const recovered = r.ok ? await recoverMissedReplies(inst.name).catch(() => 0) : 0;
    out.push({ instance: inst.name, ok: r.ok, message: r.message, recovered });
    await supabase.from('integration_logs').insert({ integration: 'whatsapp', event: 'reply_webhook', ok: r.ok, message: `${inst.name}: ${r.ok ? `aviso de respostas ligado; ${recovered} resposta(s) recuperada(s)` : r.message}`.slice(0, 500) });
  }
  return out;
}

/**
 * Recupera as respostas que não chegaram de um número: para cada conversa de upsell dos últimos 3 dias ainda
 * esperando (ou encerrada como "não respondeu"), procura na Evolution uma mensagem da pessoa depois da 1ª mensagem.
 * Achou: segue o fluxo normal (áudio + link em ~5 min).
 */
export async function recoverMissedReplies(instance: string) {
  const wa = await getWhatsAppConfig();
  const inst = wa.instances.find((i) => i.name === instance);
  if (!wa.apiUrl || !inst) return 0;
  const key = tokenFor(wa, inst);
  const since = new Date(Date.now() - 72 * 3600_000).toISOString();
  const { data } = await supabase
    .from('wa_queue')
    .select('id, phone, status, error, created_at')
    .eq('kind', 'upsell')
    .eq('instance', instance)
    .eq('step', 1)
    .in('status', ['pending', 'skipped'])
    .gte('created_at', since)
    .limit(300);
  let n = 0;
  for (const row of (data ?? []) as any[]) {
    if (!(row.status === 'pending' && row.error === AWAIT) && !(row.status === 'skipped' && /^não respondeu/.test(String(row.error ?? '')))) continue;
    const r = await evoCall(wa, 'POST', `/chat/findMessages/${encodeURIComponent(instance)}`, key, { where: { key: { remoteJid: `${row.phone}@s.whatsapp.net`, fromMe: false } }, limit: 20 }).catch(() => null);
    const list: any[] = r?.json?.messages?.records ?? r?.json?.records ?? (Array.isArray(r?.json) ? r!.json : []);
    const after = new Date(row.created_at).getTime() / 1000;
    const replied = list.some((m) => m?.key && !m.key.fromMe && Number(m.messageTimestamp ?? 0) >= after);
    if (!replied) continue;
    const { data: upd } = await supabase
      .from('wa_queue')
      .update({ status: 'pending', run_at: new Date(Date.now() + REPLY_DELAY_MS + Math.floor(Math.random() * 120_000)).toISOString(), error: REPLIED, updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .in('status', ['pending', 'skipped'])
      .select('id');
    n += upd?.length ?? 0;
  }
  return n;
}

// ------------------------------------------------------------------ relatório por áudio
export async function waAudioReport() {
  const [aud, q, links, ords] = await Promise.all([
    supabase.from('wa_audios').select('*').order('created_at', { ascending: false }),
    supabase.from('wa_queue').select('audio_id, status, kind').not('audio_id', 'is', null).limit(20000),
    supabase.from('wa_links').select('audio_id, clicks').not('audio_id', 'is', null).limit(20000),
    supabase.from('orders').select('audio_id, status, total_cents').not('audio_id', 'is', null).limit(20000),
  ]);
  if (aud.error) return { ready: false as const, error: aud.error.message, audios: [] };
  const stat = new Map<string, { sent: number; clicks: number; clickers: number; orders: number; paid: number; revenue_cents: number }>();
  const s = (id: string) => stat.get(id) ?? (stat.set(id, { sent: 0, clicks: 0, clickers: 0, orders: 0, paid: 0, revenue_cents: 0 }), stat.get(id)!);
  for (const r of (q.data ?? []) as any[]) if (r.status === 'done') s(r.audio_id).sent++;
  for (const r of (links.data ?? []) as any[]) {
    s(r.audio_id).clicks += r.clicks ?? 0;
    if ((r.clicks ?? 0) > 0) s(r.audio_id).clickers++;
  }
  for (const r of (ords.data ?? []) as any[]) {
    const x = s(r.audio_id);
    x.orders++;
    if (r.status === 'paid') {
      x.paid++;
      x.revenue_cents += r.total_cents ?? 0;
    }
  }
  return {
    ready: true as const,
    audios: ((aud.data ?? []) as any[]).map((a) => {
      const x = s(a.id);
      return { ...a, ...x, conversion: x.sent ? Math.round((x.paid / x.sent) * 1000) / 10 : 0 };
    }),
  };
}


// ------------------------------------------------------------------ compradores antigos (envio espaçado)
const BACKFILL_KEY = 'wa_audio_backfill'; // estado: quando foi o último envio e quantos já foram
type BackfillState = { last_at: string | null; sent: number; last_order?: string | null };
async function backfillState(): Promise<BackfillState> {
  const { data } = await supabase.from('settings').select('value').eq('key', BACKFILL_KEY).maybeSingle();
  const v = (data as any)?.value ?? {};
  return { last_at: v.last_at ?? null, sent: Number(v.sent ?? 0), last_order: v.last_order ?? null };
}

/**
 * Compradores antigos que ainda podem receber: pagos nos últimos N dias (fora as últimas horas, que já seguem o fluxo
 * normal), de um produto marcado, um por pessoa (a compra mais recente), que nunca receberam upsell por áudio.
 * Ordem: mais recentes primeiro. `limit` = quantos devolver depois de passar pelas regras (assinante, já comprou, SAIR, 7 dias).
 */
async function backfillCandidates(cfg: WaAudioConfig, ck: any, limit: number, check = true) {
  const ids = cfg.upsell.product_ids;
  if (!ids.length) return { list: [] as any[], total: 0 };
  const since = new Date(Date.now() - cfg.backfill.daysBack * 24 * 3600_000).toISOString();
  const before = new Date(Date.now() - Math.max(cfg.upsell.delayMinutes, 60) * 60_000).toISOString();
  const owner = await ownerOrgId();
  // quem já recebeu (ou está na fila) qualquer upsell por áudio — em páginas de 1000 (limite do Supabase)
  const skip = new Set<string>();
  for (let page = 0; page < 200; page++) {
    const { data: queued } = await supabase.from('wa_queue').select('customer_id').eq('kind', 'upsell').order('created_at', { ascending: true }).range(page * 1000, page * 1000 + 999);
    for (const q of (queued ?? []) as any[]) if (q.customer_id) skip.add(q.customer_id);
    if (!queued || queued.length < 1000) break;
  }
  const out: any[] = [];
  let total = 0;
  for (let page = 0; page < 40; page++) {
    const { data, error } = await supabase
      .from('orders')
      .select('id, org_id, kind, tracking, customer_id, paid_at, customer:customers(phone), items:order_items(product_id)')
      .eq('status', 'paid')
      .gte('paid_at', since)
      .lte('paid_at', before)
      .order('paid_at', { ascending: false })
      .range(page * 500, page * 500 + 499);
    if (error || !data?.length) break;
    for (const o of data as any[]) {
      if (!o.customer_id || skip.has(o.customer_id)) continue;
      skip.add(o.customer_id); // uma vez por pessoa (a compra mais recente)
      if (owner && o.org_id && o.org_id !== owner) continue;
      if (o.kind === 'renewal' || o.tracking?.upsell_of || o.tracking?.renewed_from) continue;
      const pids = (o.items ?? []).map((i: any) => i.product_id);
      if (!pids.some((p: string) => ids.includes(p)) || pids.includes(ck.product_id)) continue;
      const phone = normalizePhoneBR(o.customer?.phone);
      if (!phone) continue;
      total++;
      if (out.length >= limit) continue;
      if (check && (await upsellBlocked({ customerId: o.customer_id, phone, productId: ck.product_id }))) {
        total--;
        continue;
      }
      out.push({ ...o, phone });
    }
    if (data.length < 500) break;
  }
  return { list: out, total };
}

/** Espaço entre um envio e o próximo: ex.: 3 a cada 30 min = 1 a cada 10 min (nunca os 3 de uma vez). */
export const backfillSlotMs = (cfg: WaAudioConfig) => (cfg.backfill.intervalMinutes * 60_000) / Math.max(1, cfg.backfill.perInterval);

/**
 * Rotina: na hora certa (ex.: 3 a cada 30 min, espaçados, dentro do horário), coloca a próxima pessoa na fila do upsell:
 * primeiro os compradores antigos daqui; quando acabarem, os contatos importados (mais recentes primeiro).
 */
export async function runUpsellBackfill(now = Date.now()) {
  const [cfg, wa] = await Promise.all([getWaAudioConfig(), getWhatsAppConfig()]);
  if (!cfg.enabled || !cfg.upsell.enabled || (!cfg.backfill.enabled && !cfg.contacts.enabled) || !wa.enabled) return null;
  // proteção: muitos SAIR ou falhas seguidas nas conversas de upsell → pausa compradores antigos e importados
  if (await contactsAutoPause(cfg, now)) return null;
  if (!inWindow(cfg, now)) return null;
  const st = await backfillState();
  if (st.last_at && now - new Date(st.last_at).getTime() < backfillSlotMs(cfg)) return null;
  const target = await upsellTarget(cfg.upsell);
  if (!target?.ck?.product_id || !(await upsellAudio(cfg, false))) return null;
  const mark = (id: string) => supabase.from('settings').upsert({ key: BACKFILL_KEY, value: { last_at: new Date(now).toISOString(), sent: st.sent + 1, last_order: id }, updated_at: new Date().toISOString() });
  // 1) compradores antigos daqui
  if (cfg.backfill.enabled && cfg.upsell.product_ids.length) {
    const { list } = await backfillCandidates(cfg, target.ck, 1);
    const o = list[0];
    if (o) {
      const { error } = await supabase.from('wa_queue').insert({ kind: 'upsell', status: 'pending', step: 0, customer_id: o.customer_id, order_id: o.id, phone: o.phone, run_at: new Date(now).toISOString() });
      if (error) {
        logger.warn({ err: error.message }, 'Compradores antigos: não entrou na fila');
        return null;
      }
      await mark(o.id);
      return o.id as string;
    }
  }
  // 2) contatos importados
  if (!cfg.contacts.enabled) return null;
  const c = await nextContact(target.ck);
  if (!c) return null;
  const { error } = await supabase.from('wa_queue').insert({ kind: 'upsell', status: 'pending', step: 0, contact_id: c.id, customer_id: null, order_id: null, phone: c.phone, run_at: new Date(now).toISOString() });
  if (error) {
    logger.warn({ err: error.message }, 'Contato importado: não entrou na fila');
    await supabase.from('wa_contacts').update({ status: 'skipped', skip_reason: `fila: ${error.message}`.slice(0, 200) }).eq('id', c.id);
    return null;
  }
  await supabase.from('wa_contacts').update({ status: 'queued', queued_at: new Date(now).toISOString() }).eq('id', c.id);
  await mark(c.id);
  return c.id as string;
}

/** Painel: quantos já foram, quantos faltam (aproximado: sem conferir assinatura/compra de cada um) e o próximo horário. */
export async function backfillStatus() {
  const cfg = await getWaAudioConfig();
  const st = await backfillState();
  const target = await upsellTarget(cfg.upsell).catch(() => null);
  const remaining = target?.ck?.product_id ? (await backfillCandidates(cfg, target.ck, 0, false)).total : 0;
  const next = st.last_at ? new Date(st.last_at).getTime() + backfillSlotMs(cfg) : Date.now();
  const nextAt = inWindow(cfg, Math.max(next, Date.now())) ? Math.max(next, Date.now()) : nextWindowStart(cfg, Math.max(next, Date.now()));
  return { sent: st.sent, last_at: st.last_at, remaining, next_at: cfg.backfill.enabled && remaining ? new Date(nextAt).toISOString() : null };
}


// ------------------------------------------------------------------ upsell 2 (última chamada com desconto no 1º mês)
/** Agenda a última chamada para quem recebeu o 1º upsell há X horas (nos últimos 7 dias) e ainda não tem a 2ª. */
export async function scheduleUpsell2(now = Date.now()) {
  const cfg = await getWaAudioConfig();
  if (!cfg.enabled || !cfg.upsell.enabled || !cfg.upsell2.enabled) return 0;
  const { data, error } = await supabase
    .from('wa_queue')
    .select('*')
    .eq('kind', 'upsell')
    .is('attempt', null)
    .eq('status', 'done')
    .lte('updated_at', new Date(now - cfg.upsell2.delayHours * 3600_000).toISOString())
    .gte('updated_at', new Date(now - 7 * 24 * 3600_000).toISOString())
    .limit(500);
  if (error || !data?.length) return 0;
  // só quem mostrou interesse no 1º upsell (respondeu a mensagem ou clicou no link) recebe a última chamada
  const tokens = (data as any[]).map((r) => r.link_token).filter(Boolean);
  const { data: lk } = tokens.length ? await supabase.from('wa_links').select('token, clicks').in('token', tokens) : { data: [] as any[] };
  const clicked = new Set(((lk ?? []) as any[]).filter((l) => (l.clicks ?? 0) > 0).map((l) => l.token));
  const engaged = (data as any[]).filter((r) => r.error === REPLIED || clicked.has(r.link_token));
  const ids = engaged.map((r) => r.order_id).filter(Boolean);
  const cids = engaged.map((r) => r.contact_id).filter(Boolean);
  const [had, hadC] = await Promise.all([
    ids.length ? supabase.from('wa_queue').select('order_id').eq('kind', 'upsell').eq('attempt', 2).in('order_id', ids) : Promise.resolve({ data: [] as any[] }),
    cids.length ? supabase.from('wa_queue').select('contact_id').eq('kind', 'upsell').eq('attempt', 2).in('contact_id', cids) : Promise.resolve({ data: [] as any[] }),
  ]);
  const done = new Set([...((had.data ?? []) as any[]).map((r) => r.order_id), ...((hadC.data ?? []) as any[]).map((r) => r.contact_id)]);
  let n = 0;
  for (const r of engaged) {
    const key = r.order_id ?? r.contact_id;
    if (!key || done.has(key)) continue; // pedido daqui ou contato importado
    const { error: e } = await supabase.from('wa_queue').insert({ kind: 'upsell', attempt: 2, status: 'pending', step: 0, customer_id: r.customer_id, order_id: r.order_id ?? null, ...(r.contact_id ? { contact_id: r.contact_id } : {}), phone: r.phone, run_at: new Date(now).toISOString() });
    if (!e) n++;
  }
  return n;
}

/**
 * O link (?wa=) do upsell ainda vale? Então o 1º mês sai pelo preço da campanha:
 * última chamada (u=2) → preço da última chamada; 1ª chamada → preço promocional do upsell (se tiver).
 */
export async function upsell2Discount(wa: unknown): Promise<{ first_cents: number; until: string } | null> {
  if (!isLinkToken(wa)) return null;
  const cfg = await getWaAudioConfig();
  const { data } = await supabase.from('wa_links').select('kind, target_url, expires_at').eq('token', wa).maybeSingle();
  const l = data as any;
  if (!l || l.kind !== 'upsell' || !l.expires_at || new Date(l.expires_at).getTime() < Date.now()) return null;
  if (/[?&]u=2(&|$)/.test(String(l.target_url))) return cfg.upsell2.enabled ? { first_cents: cfg.upsell2.firstMonthCents, until: l.expires_at } : null;
  if (/[?&]u=p(&|$)/.test(String(l.target_url))) return cfg.upsellProduct.promoCents ? { first_cents: cfg.upsellProduct.promoCents, until: l.expires_at } : null;
  return cfg.upsell.firstMonthCents ? { first_cents: cfg.upsell.firstMonthCents, until: l.expires_at } : null;
}

/**
 * Cupom da última chamada (criado e atualizado sozinho): desconto = preço do checkout − preço do 1º mês, só neste
 * checkout. O código é aleatório e nunca aparece na página: o desconto só vale pelo link da última chamada.
 */
export async function upsell2Coupon(checkoutSlug: string, firstCents?: number): Promise<string | null> {
  const cfg = await getWaAudioConfig();
  const first = firstCents ?? cfg.upsell2.firstMonthCents;
  const { loadCheckout } = await import('./orders.js');
  const ck = await loadCheckout(checkoutSlug);
  const off = ck.price_cents - first;
  if (off <= 0) return null;
  // um cupom por preço (1ª chamada e última chamada podem ter preços diferentes)
  const { data: st } = await supabase.from('settings').select('value').eq('key', 'wa_audio_upsell2').maybeSingle();
  const val = ((st as any)?.value ?? {}) as { code?: string; codes?: Record<string, string> };
  let code = val.codes?.[String(first)] ?? (first === cfg.upsell2.firstMonthCents ? val.code : undefined);
  if (!code) {
    code = `ULTIMA-${Array.from(crypto.randomBytes(10), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('')}`;
    await supabase.from('settings').upsert({ key: 'wa_audio_upsell2', value: { ...val, ...(val.code ? {} : { code }), codes: { ...(val.codes ?? {}), [String(first)]: code } }, updated_at: new Date().toISOString() });
  }
  const { data: cur } = await supabase.from('coupons').select('id, value, checkout_id, active').eq('code', code).maybeSingle();
  if (!cur) {
    const { error } = await supabase.from('coupons').insert({ code, type: 'fixed', value: off, min_cents: 0, checkout_id: ck.id, org_id: ck.org_id ?? null, active: true });
    if (error) {
      logger.warn({ err: error.message }, 'Cupom da última chamada não criado');
      return null;
    }
  } else if ((cur as any).value !== off || (cur as any).checkout_id !== ck.id || !(cur as any).active) {
    await supabase.from('coupons').update({ value: off, checkout_id: ck.id, active: true }).eq('id', (cur as any).id);
  }
  return code;
}

// ------------------------------------------------------------------ contatos importados (checkout antigo)
type Contact = { id: string; phone: string; name: string | null; first_name: string | null; email: string | null; last_product: string | null; status: string };
async function contactById(id: string): Promise<Contact | null> {
  const { data } = await supabase.from('wa_contacts').select('id, phone, name, first_name, email, last_product, status').eq('id', id).maybeSingle();
  return (data as Contact | null) ?? null;
}

/** Clientes daqui que são a mesma pessoa do contato (mesmo e-mail ou mesmo WhatsApp, com ou sem o 55). */
async function customersOfContact(c: { phone: string; email: string | null }) {
  const phones = [...new Set(phoneVariants(c.phone).flatMap((p) => [p, p.replace(/^55/, '')]))];
  const [byPhone, byEmail] = await Promise.all([
    supabase.from('customers').select('id').in('phone', phones).limit(20),
    c.email ? supabase.from('customers').select('id').eq('email', c.email.trim().toLowerCase()).limit(5) : Promise.resolve({ data: [] as any[] }),
  ]);
  return [...new Set([...((byPhone.data ?? []) as any[]), ...((byEmail.data ?? []) as any[])].map((x) => x.id))] as string[];
}

/** Motivo para NÃO enviar ao contato importado (já assina/comprou o Clube aqui, SAIR, já recebeu upsell…). */
async function contactBlocked(c: Contact, productId: string, ignoreQueueId?: string) {
  const ids = await customersOfContact(c);
  for (const id of ids) {
    const why = await upsellBlocked({ customerId: id, phone: c.phone, productId, ignoreQueueId, ignoreContactId: c.id });
    if (why) return why;
  }
  return ids.length ? null : upsellBlocked({ customerId: null, phone: c.phone, productId, ignoreQueueId, ignoreContactId: c.id });
}

/** Próximo contato importado que pode receber (mais recentes primeiro); os que não podem ficam marcados com o motivo. */
async function nextContact(ck: any): Promise<Contact | null> {
  for (let round = 0; round < 8; round++) {
    const { data, error } = await supabase
      .from('wa_contacts')
      .select('id, phone, name, first_name, email, last_product, status')
      .eq('status', 'pending')
      .order('last_purchase', { ascending: false })
      .limit(25);
    if (error || !data?.length) return null;
    for (const c of data as Contact[]) {
      // já recebeu algum upsell por áudio (ex.: também é cliente daqui)? não repete
      const { data: got } = await supabase.from('wa_queue').select('id').eq('kind', 'upsell').in('phone', phoneVariants(c.phone)).limit(1);
      const why = got?.length ? 'já recebeu o upsell' : await contactBlocked(c, ck.product_id);
      if (!why) return c;
      await supabase.from('wa_contacts').update({ status: 'skipped', skip_reason: why }).eq('id', c.id);
    }
  }
  return null;
}

const CONTACTS_STATE = 'wa_contacts_state';
/**
 * Proteção dos números: olhando TODAS as conversas de upsell das últimas 24 h, se muita gente pedir para sair
 * (mais de 8% de quem recebeu, com pelo menos 20 conversas) ou se os últimos 5 envios falharem (fora "número sem
 * WhatsApp"), os envios para quem já comprou (compradores antigos e importados) PAUSAM sozinhos e o painel avisa.
 */
export async function contactsAutoPause(cfg: WaAudioConfig, now = Date.now()) {
  const since = new Date(now - 24 * 3600_000).toISOString();
  const [{ data: rows }, { data: outs }] = await Promise.all([
    supabase.from('wa_queue').select('*').eq('kind', 'upsell').gte('updated_at', since).order('updated_at', { ascending: false }).limit(1000),
    supabase.from('wa_optouts').select('phone').gte('created_at', since).limit(2000),
  ]);
  const list = (rows ?? []) as any[];
  const reached = list.filter((r) => r.status === 'done' || r.step > 0 || r.error === AWAIT); // receberam ao menos a 1ª mensagem
  const phones = new Set(reached.map((r) => r.phone));
  const optedOutN = ((outs ?? []) as any[]).filter((o) => phones.has(o.phone)).length;
  const last5 = list.filter((r) => r.status === 'done' || (r.status === 'failed' && !/não tem WhatsApp|inválido/i.test(r.error ?? ''))).slice(0, 5);
  let reason: string | null = null;
  if (reached.length >= 20 && optedOutN / reached.length > 0.08) reason = `${optedOutN} de ${reached.length} pessoas que receberam o upsell pediram para sair nas últimas 24 h`;
  else if (last5.length === 5 && last5.every((r) => r.status === 'failed')) reason = 'os últimos 5 envios de upsell falharam (número desconectado ou bloqueado?)';
  if (!reason) return false;
  await saveWaAudioConfig({ ...cfg, backfill: { ...cfg.backfill, enabled: false }, contacts: { ...cfg.contacts, enabled: false } });
  await supabase.from('settings').upsert({ key: CONTACTS_STATE, value: { paused_reason: reason, paused_at: new Date(now).toISOString() }, updated_at: new Date().toISOString() });
  logger.warn({ reason }, 'Envio para contatos importados pausado sozinho');
  return true;
}
export async function contactsPauseInfo() {
  const { data } = await supabase.from('settings').select('value').eq('key', CONTACTS_STATE).maybeSingle();
  return ((data as any)?.value ?? null) as { paused_reason?: string; paused_at?: string } | null;
}
export async function clearContactsPause() {
  await supabase.from('settings').delete().eq('key', CONTACTS_STATE);
}
