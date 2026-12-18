/**
 * Telefone do comprador internacional: país + código de discagem (o número vai completo, ex.: +34 612 345 678).
 * Lista com os países mais comuns de quem compra em inglês/espanhol; o país já vem escolhido pelo IP.
 */
import { LOCAL_CURRENCIES } from './i18n';

export interface DialCountry {
  iso: string;
  dial: string;
  flag: string;
}

export const DIAL_COUNTRIES: DialCountry[] = [
  ['US', '1', '🇺🇸'], ['ES', '34', '🇪🇸'], ['MX', '52', '🇲🇽'], ['AR', '54', '🇦🇷'], ['CO', '57', '🇨🇴'], ['CL', '56', '🇨🇱'],
  ['PE', '51', '🇵🇪'], ['EC', '593', '🇪🇨'], ['VE', '58', '🇻🇪'], ['UY', '598', '🇺🇾'], ['PY', '595', '🇵🇾'], ['BO', '591', '🇧🇴'],
  ['CR', '506', '🇨🇷'], ['HN', '504', '🇭🇳'], ['NI', '505', '🇳🇮'], ['SV', '503', '🇸🇻'], ['PA', '507', '🇵🇦'], ['GT', '502', '🇬🇹'], ['DO', '1', '🇩🇴'], ['PR', '1', '🇵🇷'], ['CA', '1', '🇨🇦'],
  ['GB', '44', '🇬🇧'], ['IE', '353', '🇮🇪'], ['PT', '351', '🇵🇹'], ['FR', '33', '🇫🇷'], ['IT', '39', '🇮🇹'], ['DE', '49', '🇩🇪'],
  ['NL', '31', '🇳🇱'], ['BE', '32', '🇧🇪'], ['CH', '41', '🇨🇭'], ['AT', '43', '🇦🇹'], ['SE', '46', '🇸🇪'], ['NO', '47', '🇳🇴'],
  ['DK', '45', '🇩🇰'], ['PL', '48', '🇵🇱'], ['AU', '61', '🇦🇺'], ['NZ', '64', '🇳🇿'], ['JP', '81', '🇯🇵'], ['IN', '91', '🇮🇳'],
  ['PH', '63', '🇵🇭'], ['ZA', '27', '🇿🇦'], ['AE', '971', '🇦🇪'], ['IL', '972', '🇮🇱'], ['AO', '244', '🇦🇴'], ['MZ', '258', '🇲🇿'],
  ['BR', '55', '🇧🇷'],
].map(([iso, dial, flag]) => ({ iso, dial, flag }));

/** País inicial do telefone: o do IP (se estiver na lista); senão pelo idioma/moeda escolhidos. */
export function defaultDialCountry(ipCountry: string | null | undefined, lang: string, cur: string): string {
  const ip = (ipCountry ?? '').toUpperCase();
  const byCur = LOCAL_CURRENCIES[cur]?.countries[0]; // pagando em peso mexicano → México…
  // moeda local escolhida (link com ?moeda= ou escolha salva) que não é a do IP: vale o país da moeda
  if (byCur && byCur !== ip && DIAL_COUNTRIES.some((c) => c.iso === byCur)) return byCur;
  if (DIAL_COUNTRIES.some((c) => c.iso === ip)) return ip;
  if (lang === 'es') return cur === 'eur' ? 'ES' : 'MX';
  return cur === 'eur' ? 'GB' : 'US';
}

/** Número completo no formato internacional (+34612345678); sem número: ''. */
export function fullPhone(iso: string, local: string | null | undefined): string {
  const d = String(local ?? '').replace(/\D/g, '').replace(/^0+/, ''); // tira o 0 de discagem nacional (ex.: 07… no Reino Unido)
  const c = DIAL_COUNTRIES.find((x) => x.iso === iso);
  return d && c ? `+${c.dial}${d}` : '';
}

/** Separa um número gravado com "+" (ex.: +34612345678) em país + número local; prefere o país atual quando o código é o mesmo (+1). */
export function splitPhone(full: string, prefer?: string): { iso: string; local: string } | null {
  const d = full.replace(/\D/g, '');
  if (!full.trim().startsWith('+') || !d) return null;
  const hits = DIAL_COUNTRIES.filter((c) => d.startsWith(c.dial)).sort((a, b) => b.dial.length - a.dial.length);
  if (!hits.length) return null;
  const best = hits.find((c) => c.iso === prefer && c.dial === hits[0].dial) ?? hits[0];
  return { iso: best.iso, local: d.slice(best.dial.length) };
}
