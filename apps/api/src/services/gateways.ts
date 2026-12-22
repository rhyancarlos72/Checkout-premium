import crypto from 'node:crypto';
import fs from 'node:fs';
import tls from 'node:tls';
import { env } from '../config/env.js';
import { supabase } from '../lib/core.js';

/**
 * Credenciais dos gateways configuradas no painel (Integrações → Configurar).
 * Guardadas em `settings` (chave "gateways"; RLS só admins, servidor lê com service role).
 * Os valores do painel têm prioridade; as variáveis de ambiente continuam como alternativa.
 * Segredos nunca são devolvidos inteiros ao navegador.
 */
export interface GatewaySettings {
  /** Gateway usado por TODOS os produtos/checkouts. Vazio = cada checkout usa o seu. */
  defaultProvider?: 'woovi' | 'efi' | null;
  /** Validade real do Pix para todos os produtos (minutos). Padrão: 120 (2 horas). */
  pixExpiresMinutes?: number;
  /** SMTP do e-mail (entrega, recuperação, códigos). Painel tem prioridade; as variáveis SMTP_* ficam de reserva. */
  smtp?: { host?: string; port?: number; secure?: boolean; user?: string; pass?: string; from?: string; fromName?: string };
  /** Google Drive (chave de API, só leitura de pastas públicas): montar a área de membros pelas pastas */
  google?: { driveApiKey?: string; savedAt?: string };
  /** Cartão de crédito (Super Admin): gateway e máximo de parcelas sem juros para o cliente */
  card?: { enabled?: boolean; provider?: 'woovi' | 'efi'; maxInstallments?: number };
  woovi?: { appId?: string; webhookSecret?: string };
  efi?: {
    clientId?: string;
    clientSecret?: string;
    pixKey?: string;
    certBase64?: string;
    certName?: string;
    certUploadedAt?: string;
    passphrase?: string;
    sandbox?: boolean;
    webhookSecret?: string;
    /** Identificador de conta Efí (payee_code): público, usado no navegador para gerar o payment_token do cartão */
    payeeCode?: string;
  };
  /** Stripe: cartão internacional (dólar, euro…) numa página segura da Stripe. Só para os produtos da Prime. */
  stripe?: {
    secretKey?: string;
    /** chave publicável (pk_…): pública, usada no navegador para mostrar os campos do cartão (checkout transparente) */
    publishableKey?: string;
    enabled?: boolean;
    /** (antigo) moeda única cobrada; hoje o comprador escolhe a moeda. Lido só para aproveitar a cotação antiga. */
    currency?: 'brl' | 'usd' | 'eur';
    /** (antigo) cotação da moeda acima */
    rate?: number;
    /** quantos reais vale 1 US$, 1 € e 1 unidade de cada moeda local (ex.: usd 5.40 = US$ 1 custa R$ 5,40; mxn 0.29) */
    rates?: Record<string, number | null | undefined>;
    /** quando as moedas locais (open.er-api.com) foram atualizadas */
    localRatesAt?: string;
    /** margem % somada ao preço convertido (cobre a taxa de conversão). Padrão 5 */
    margin?: number;
    /** atualiza a cotação sozinho todo dia pelo Banco Central (padrão: ligado) */
    autoRates?: boolean;
    ratesAt?: string;
    ratesSource?: 'bcb' | 'manual';
    webhookId?: string;
    webhookSecret?: string;
    webhookAt?: string;
    /** Apple Pay / Google Pay: domínio do checkout cadastrado na Stripe e o status de cada carteira */
    wallets?: { domain: string; applePay: string; googlePay: string; at: string; error?: string | null };
    /** resumo da conta (país, moeda) lido no "Testar conexão" — nada secreto */
    account?: { id?: string; country?: string; currency?: string; name?: string; live?: boolean; chargesEnabled?: boolean };
  };
  /** Pix Automático (assinaturas mensais nos order bumps marcados): sempre pela Efí, só para a Prime */
  pixAuto?: { enabled?: boolean; account?: string; webhooksAt?: string };
}

const KEY = 'gateways';
let snap: GatewaySettings = {};
let loadedAt = 0;
let inflight: Promise<void> | null = null;

/** Recarrega do banco (cache de 30s). Chamado em toda requisição da API e no boot. */
export async function refreshGateways(force = false) {
  if (!force && Date.now() - loadedAt < 30_000) return;
  if (inflight) return inflight; // evita várias consultas simultâneas
  inflight = (async () => {
    const { data, error } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
    if (!error) {
      snap = ((data as any)?.value ?? {}) as GatewaySettings;
      loadedAt = Date.now();
    }
  })().finally(() => {
    inflight = null;
    // certificado antigo gravado sem criptografia → criptografa uma única vez (sem reenviar nada)
    if (needsSeal()) void sealLegacyEfiCert().catch(() => undefined);
  });
  return inflight;
}

// ------------------------------------------------------------------ certificado da Efí criptografado no banco
/**
 * O .p12 e a senha ficam no banco criptografados (AES-256-GCM). A chave nunca vai para o banco:
 * é derivada da chave secreta do servidor. Formato: "enc:v1:iv.tag.dados".
 */
const SEALED = 'enc:v1:';
const sealKey = () => crypto.createHmac('sha256', env.SUPABASE_SERVICE_ROLE_KEY).update('efi-cert-enc-v1').digest();
export function sealSecret(text: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `${SEALED}${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${body.toString('base64url')}`;
}
/** Abre um valor criptografado. Valor antigo (sem "enc:v1:") volta como está. Falha → null. */
export function openSecret(v: string | undefined): string | null {
  if (!v) return '';
  if (!v.startsWith(SEALED)) return v;
  try {
    const [iv, tag, body] = v.slice(SEALED.length).split('.');
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
const needsSeal = () => {
  const e = snap.efi;
  return Boolean((e?.certBase64 && !e.certBase64.startsWith(SEALED)) || (e?.passphrase && !e.passphrase.startsWith(SEALED)));
};
let sealing = false;
async function sealLegacyEfiCert() {
  if (sealing) return;
  sealing = true;
  try {
    await patchGateways((g) => {
      const e = g.efi ?? {};
      return {
        ...g,
        efi: {
          ...e,
          certBase64: e.certBase64 && !e.certBase64.startsWith(SEALED) ? sealSecret(e.certBase64) : e.certBase64,
          passphrase: e.passphrase && !e.passphrase.startsWith(SEALED) ? sealSecret(e.passphrase) : e.passphrase,
        },
      };
    });
  } finally {
    sealing = false;
  }
}

/** Dados públicos do certificado (validade, titular) lidos do próprio .p12. Nunca devolve a chave. */
export function pfxInfo(pfx: Buffer, passphrase: string): { validTo: string | null; validFrom: string | null; subject: string | null } {
  let sock: tls.TLSSocket | null = null;
  try {
    sock = new tls.TLSSocket(null as any, { secureContext: tls.createSecureContext({ pfx, passphrase }) });
    const c = sock.getCertificate() as any;
    const iso = (d?: string) => (d && !Number.isNaN(Date.parse(d)) ? new Date(d).toISOString() : null);
    const sub = c?.subject ? String(c.subject.CN ?? c.subject.O ?? '') : '';
    return { validTo: iso(c?.valid_to), validFrom: iso(c?.valid_from), subject: sub || null };
  } catch {
    return { validTo: null, validFrom: null, subject: null };
  } finally {
    sock?.destroy();
  }
}

export async function patchGateways(fn: (cur: GatewaySettings) => GatewaySettings) {
  await refreshGateways(true);
  const next = fn(JSON.parse(JSON.stringify(snap)));
  const { error } = await supabase.from('settings').upsert({ key: KEY, value: next, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
  snap = next;
  loadedAt = Date.now();
}

/** Gateway global escolhido em Integrações (null = cada checkout escolhe o seu). */
export const globalProvider = (): 'woovi' | 'efi' | null => snap.defaultProvider ?? null;
/** Cartão ligado no painel e o gateway escolhido está configurado (hoje: Woovi). */
export const cardConfig = () => {
  const c = snap.card ?? {};
  const provider = c.provider ?? 'woovi';
  // Efí: API de Cobranças com as mesmas credenciais (aplicação com "API de Emissões" ativa) + identificador de conta
  const e = efiConfig();
  const ready = provider === 'woovi' ? Boolean(wooviConfig().appId) : Boolean(e.clientId && e.clientSecret && e.payeeCode);
  return {
    enabled: Boolean(c.enabled) && ready,
    configured: Boolean(c.enabled),
    ready,
    provider,
    maxInstallments: Math.min(12, Math.max(1, Number(c.maxInstallments) || 1)),
    // dados PÚBLICOS para a biblioteca da Efí no navegador (nunca segredos)
    efi: provider === 'efi' ? { payeeCode: e.payeeCode, sandbox: Boolean(e.sandbox) } : null,
  };
};

/** Validade real do Pix em minutos (configurada em Integrações; padrão 2 horas). */
export const pixExpiresMinutes = (): number => {
  const v = Number(snap.pixExpiresMinutes);
  return Number.isInteger(v) && v >= 15 && v <= 1440 ? v : 120;
};

/** Pix Automático: ligado no painel + Efí Pix configurada (certificado, chave, credenciais). */
export function pixAutoConfig() {
  const a = snap.pixAuto ?? {};
  const e = efiConfig();
  return { enabled: Boolean(a.enabled) && e.configured, configured: Boolean(a.enabled), efiReady: e.configured, account: a.account || null, webhooksAt: a.webhooksAt || null };
}

/** Stripe configurada no painel. `enabled` = ligada E com chave (o checkout mostra a opção "Internacional"). */
export function stripeConfig() {
  const st = snap.stripe ?? {};
  const secretKey = st.secretKey || '';
  const pos = (v: unknown) => (Number(v) > 0 ? Number(v) : null);
  // cotação: a nova (dólar e euro) ou a antiga de moeda única, para não perder o que já foi digitado
  const rates: Record<string, number | null> = {
    // moedas locais (peso mexicano…), atualizadas sozinhas 1x por dia
    ...Object.fromEntries(Object.entries(st.rates ?? {}).filter(([k, v]) => k !== 'usd' && k !== 'eur' && pos(v)).map(([k, v]) => [k, pos(v)])),
    usd: pos(st.rates?.usd) ?? (st.currency === 'usd' ? pos(st.rate) : null),
    eur: pos(st.rates?.eur) ?? (st.currency === 'eur' ? pos(st.rate) : null),
  };
  const margin = st.margin === undefined || st.margin === null ? 5 : Math.max(0, Math.min(50, Number(st.margin) || 0));
  return {
    secretKey,
    configured: Boolean(secretKey),
    publishableKey: st.publishableKey || '',
    // sem cotação o checkout cobra em reais; US$/€ aparecem quando há cotação ou preço fixo
    enabled: Boolean(st.enabled) && Boolean(secretKey),
    switchedOn: Boolean(st.enabled),
    rates,
    margin,
    autoRates: st.autoRates !== false,
    ratesAt: st.ratesAt ?? null,
    ratesSource: st.ratesSource ?? null,
    localRatesAt: st.localRatesAt ?? null,
    live: secretKey.startsWith('sk_live_') || secretKey.startsWith('rk_live_'),
    webhookSecret: st.webhookSecret || '',
    webhookId: st.webhookId || '',
    webhookAt: st.webhookAt || null,
    wallets: st.wallets ?? null,
    account: st.account ?? null,
  };
}

export const randomSecret = () => crypto.randomBytes(24).toString('hex');
export const mask = (v?: string) => (v ? `••••${v.slice(-4)}` : '');

export function wooviConfig() {
  const w = snap.woovi ?? {};
  return {
    appId: w.appId || env.WOOVI_APP_ID || '',
    webhookSecret: w.webhookSecret || env.WOOVI_WEBHOOK_SECRET || '',
    apiUrl: env.WOOVI_API_URL,
    source: w.appId ? ('painel' as const) : env.WOOVI_APP_ID ? ('env' as const) : null,
  };
}

let envPfxCache: Buffer | null = null;
let openCache: { raw: string; pass: string; pfx: Buffer | null; passphrase: string } | null = null;
export function efiConfig() {
  const e = snap.efi ?? {};
  let pfx: Buffer | null = null;
  let passphrase = '';
  let certSource: 'painel' | 'env' | null = null;
  let certError: string | null = null;
  if (e.certBase64) {
    if (!openCache || openCache.raw !== e.certBase64 || openCache.pass !== (e.passphrase ?? '')) {
      const b64 = openSecret(e.certBase64);
      const pass = openSecret(e.passphrase);
      openCache = { raw: e.certBase64, pass: e.passphrase ?? '', pfx: b64 && pass !== null ? Buffer.from(b64, 'base64') : null, passphrase: pass ?? '' };
    }
    pfx = openCache.pfx;
    passphrase = openCache.passphrase;
    certSource = 'painel';
    // a chave do servidor mudou → não dá para abrir: pede o arquivo de novo (o Pix da Efí fica parado)
    if (!pfx) certError = 'Não foi possível ler o certificado salvo. Envie o arquivo .p12 de novo.';
  } else if (env.EFI_CERT_BASE64) {
    pfx = Buffer.from(env.EFI_CERT_BASE64, 'base64');
    passphrase = env.EFI_CERT_PASSPHRASE ?? '';
    certSource = 'env';
  } else if (env.EFI_CERT_PATH) {
    try {
      envPfxCache ??= fs.readFileSync(env.EFI_CERT_PATH);
      pfx = envPfxCache;
      passphrase = env.EFI_CERT_PASSPHRASE ?? '';
      certSource = 'env';
    } catch {
      pfx = null;
    }
  }
  const cfg = {
    clientId: e.clientId || env.EFI_CLIENT_ID || '',
    clientSecret: e.clientSecret || env.EFI_CLIENT_SECRET || '',
    pixKey: e.pixKey || env.EFI_PIX_KEY || '',
    pfx,
    passphrase,
    certSource,
    certError,
    sandbox: e.sandbox ?? env.EFI_SANDBOX,
    webhookSecret: e.webhookSecret || env.EFI_WEBHOOK_SECRET || '',
    payeeCode: e.payeeCode || '',
  };
  // chave que muda quando credenciais/certificado mudam (o provedor recria o agente mTLS)
  const key = crypto
    .createHash('sha256')
    .update([cfg.clientId, cfg.clientSecret, cfg.sandbox, cfg.passphrase, pfx ? crypto.createHash('sha256').update(pfx).digest('hex') : ''].join('|'))
    .digest('hex');
  return { ...cfg, key, configured: Boolean(cfg.clientId && cfg.clientSecret && cfg.pixKey && pfx) };
}

/** Valida o .p12 (e a senha) antes de salvar. Retorna o motivo em caso de erro. */
export function validatePfx(pfx: Buffer, passphrase: string, opts: { fileName?: string; sandbox?: boolean } = {}): string | null {
  try {
    tls.createSecureContext({ pfx, passphrase });
    const info = pfxInfo(pfx, passphrase);
    if (info.validTo && Date.parse(info.validTo) < Date.now()) return 'Este certificado já venceu. Gere um novo no painel da Efí (API → Meus certificados)';
    // a Efí nomeia os arquivos "producao-…" e "homologacao-…"
    const name = (opts.fileName ?? '').toLowerCase();
    if (opts.sandbox === false && name.startsWith('homologacao')) return 'Este é o certificado de homologação (teste). Envie o de produção ou ligue o modo sandbox';
    if (opts.sandbox === true && name.startsWith('producao')) return 'Este é o certificado de produção, mas o modo sandbox está ligado. Desligue o sandbox ou envie o de homologação';
    return null;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/mac verify|password|bad decrypt/i.test(msg)) return 'Senha do certificado incorreta';
    if (/unsupported/i.test(msg)) return 'Certificado em formato não suportado. Use o arquivo .p12 baixado da Efí';
    return `Certificado inválido: ${msg}`;
  }
}

/** Nome/data do certificado enviado pelo painel (para exibir). */
export function efiCertMeta() {
  const c = efiConfig();
  const info = c.pfx ? pfxInfo(c.pfx, c.passphrase) : { validTo: null, validFrom: null, subject: null };
  const days = info.validTo ? Math.floor((Date.parse(info.validTo) - Date.now()) / 86_400_000) : null;
  return {
    ...info,
    daysLeft: days,
    encrypted: Boolean(snap.efi?.certBase64?.startsWith(SEALED)),
    error: c.certError,
    name: snap.efi?.certName ?? (snap.efi?.certBase64 ? 'certificado.p12' : env.EFI_CERT_PATH ? 'variável de ambiente' : 'EFI_CERT_BASE64'),
    uploadedAt: snap.efi?.certUploadedAt ?? null,
  };
}

/** Chave da API do Google Drive (Integrações → Google Drive). Fica só no servidor. */
export function googleConfig() {
  const key = snap.google?.driveApiKey || '';
  return { driveApiKey: key, configured: Boolean(key), savedAt: snap.google?.savedAt ?? null };
}

/** SMTP em uso: o do painel (Integrações → E-mail) ou, se vazio, o das variáveis SMTP_*. */
export function mailConfig() {
  const m = snap.smtp ?? {};
  const panel = Boolean(m.host && m.user && m.pass);
  const host = panel ? m.host! : env.SMTP_HOST ?? '';
  const user = panel ? m.user! : env.SMTP_USER ?? '';
  const pass = panel ? m.pass! : env.SMTP_PASS ?? '';
  const port = panel ? Number(m.port) || 465 : env.SMTP_PORT;
  const secure = panel ? (m.secure ?? port === 465) : env.SMTP_SECURE;
  const from = (panel ? m.from : env.MAIL_FROM) || user;
  const fromName = (panel ? m.fromName : env.MAIL_FROM_NAME) || env.MAIL_FROM_NAME || 'Checkout';
  return { host, port, secure, user, pass, from, fromName, source: panel ? ('painel' as const) : host ? ('env' as const) : null, configured: Boolean(host && user && pass), key: [host, port, secure, user, pass].join('|') };
}
