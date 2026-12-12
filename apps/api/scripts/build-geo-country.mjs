#!/usr/bin/env node
/**
 * Gera apps/api/data/geo-country.bin: PAÍS por faixa de IP (mundo inteiro), a partir do
 * "IP to Country Lite" da DB-IP (CC BY 4.0 — IP Geolocation by DB-IP, https://db-ip.com).
 * Serve para as vendas de fora do Brasil (a base geo-br.bin só tem IPs brasileiros).
 * O servidor lê o arquivo sem nenhuma consulta externa.
 *
 * Atualizar (mensal, opcional):
 *   cd /tmp && npm pack @ip-location-db/dbip-country && tar xzf ip-location-db-dbip-country-*.tgz
 *   cd apps/api && npm run geo:country -- /tmp/package/dbip-country-ipv4-num.csv /tmp/package/dbip-country-ipv6-num.csv
 *
 * Formato (little-endian):
 *   "GEOCC1" | u32 tamanho do JSON | JSON { codes: ["AD","AE",...], v4: n, v6: n, source }
 *   v4: n × u32 início da faixa, n × u8 índice do país (255 = desconhecido)
 *   v6: n × u64 início da faixa (/64), n × u8 índice do país
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [v4File, v6File] = process.argv.slice(2);
if (!v4File || !v6File) {
  console.error('uso: node scripts/build-geo-country.mjs <dbip-country-ipv4-num.csv> <dbip-country-ipv6-num.csv>');
  process.exit(1);
}
const NONE = 255;
const codes = [];
const codeIdx = new Map();
const idxOf = (c) => {
  if (!/^[A-Z]{2}$/.test(c) || c === 'ZZ') return NONE;
  if (!codeIdx.has(c)) {
    codeIdx.set(c, codes.length);
    codes.push(c);
  }
  return codeIdx.get(c);
};

/** Lê "início,fim,PAÍS" (números) e devolve faixas contínuas: buracos viram "desconhecido", vizinhos iguais se juntam. */
function ranges(file, shift) {
  const out = []; // [início, índice]
  let lastEnd = -1n;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const [a, b, c] = line.trim().split(',');
    if (!a || !b || !c) continue;
    let start = BigInt(a) >> shift;
    const end = BigInt(b) >> shift;
    if (start <= lastEnd) start = lastEnd + 1n; // faixa menor que /64 já coberta
    if (start > end) continue;
    if (lastEnd >= 0n && start > lastEnd + 1n) out.push([lastEnd + 1n, NONE]);
    else if (lastEnd < 0n && start > 0n) out.push([0n, NONE]);
    const i = idxOf(c);
    if (!out.length || out[out.length - 1][1] !== i) out.push([start, i]);
    lastEnd = end;
  }
  out.push([lastEnd + 1n, NONE]);
  return out;
}

const v4 = ranges(v4File, 0n).filter(([s]) => s <= 0xffffffffn);
const v6 = ranges(v6File, 64n).filter(([s]) => s <= 0xffffffffffffffffn);
const meta = Buffer.from(JSON.stringify({ codes, v4: v4.length, v6: v6.length, source: 'IP to Country Lite — IP Geolocation by DB-IP (https://db-ip.com), CC BY 4.0' }));
const buf = Buffer.alloc(6 + 4 + meta.length + v4.length * 5 + v6.length * 9);
let off = buf.write('GEOCC1', 0, 'ascii');
off = buf.writeUInt32LE(meta.length, off);
off += meta.copy(buf, off);
for (const [s] of v4) off = buf.writeUInt32LE(Number(s), off);
for (const [, i] of v4) off = buf.writeUInt8(i, off);
for (const [s] of v6) off = buf.writeBigUInt64LE(s, off);
for (const [, i] of v6) off = buf.writeUInt8(i, off);

const here = path.dirname(fileURLToPath(import.meta.url));
const dest = path.resolve(here, '../data/geo-country.bin');
fs.writeFileSync(dest, buf);
console.log(`ok: ${dest} · ${codes.length} países · ${v4.length} faixas IPv4 · ${v6.length} faixas IPv6 · ${(buf.length / 1024 / 1024).toFixed(1)} MB`);
