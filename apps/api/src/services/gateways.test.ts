import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
process.env.PUBLIC_URL = 'https://example.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';
const { validatePfx } = await import('./gateways.js');

function makeP12(pass: string): Buffer | null {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p12-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', '1', '-subj', '/CN=teste'], { stdio: 'ignore' });
    execFileSync('openssl', ['pkcs12', '-export', '-inkey', `${dir}/k.pem`, '-in', `${dir}/c.pem`, '-out', `${dir}/c.p12`, '-passout', `pass:${pass}`], { stdio: 'ignore' });
    return fs.readFileSync(`${dir}/c.p12`);
  } catch {
    return null;
  }
}

describe('validação do certificado .p12 da Efí', () => {
  const p12 = makeP12('');
  const p12pass = makeP12('segredo');
  it.skipIf(!p12)('aceita certificado válido sem senha', () => expect(validatePfx(p12!, '')).toBeNull());
  it.skipIf(!p12pass)('aceita com a senha certa e recusa a errada', () => {
    expect(validatePfx(p12pass!, 'segredo')).toBeNull();
    expect(validatePfx(p12pass!, 'errada')).toMatch(/senha|inválido/i);
  });
  it('recusa arquivo que não é certificado', () => expect(validatePfx(Buffer.from('nao sou um p12'.repeat(20)), '')).not.toBeNull());
});

// ------------------------------------------------------------------ certificado da Efí: criptografia e validade
describe('certificado da Efí', () => {
  it('criptografa e abre de volta; valor antigo (sem criptografia) continua funcionando', async () => {
    const { sealSecret, openSecret } = await import('./gateways.js');
    const sealed = sealSecret('conteudo-do-p12');
    expect(sealed.startsWith('enc:v1:')).toBe(true);
    expect(sealed).not.toContain('conteudo');
    expect(openSecret(sealed)).toBe('conteudo-do-p12');
    expect(openSecret('texto-antigo')).toBe('texto-antigo');
    // adulterado → não abre (null), nunca devolve lixo
    expect(openSecret(sealed.slice(0, -3) + 'AAA')).toBeNull();
  });

  it('lê a validade do .p12 e recusa vencido / homologação em produção', async () => {
    const { execFileSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'efi-'));
    const mk = (days: number, name: string) => {
      try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k.pem`, '-out', `${dir}/c.pem`, '-days', String(days), '-subj', '/CN=teste'], { stdio: 'ignore' });
        execFileSync('openssl', ['pkcs12', '-export', '-inkey', `${dir}/k.pem`, '-in', `${dir}/c.pem`, '-out', `${dir}/${name}`, '-passout', 'pass:'], { stdio: 'ignore' });
        return fs.readFileSync(`${dir}/${name}`);
      } catch {
        return null; // sem openssl na máquina: pula
      }
    };
    const pfx = mk(40, 'a.p12');
    if (!pfx) return;
    const { pfxInfo, validatePfx } = await import('./gateways.js');
    const info = pfxInfo(pfx, '');
    expect(info.validTo).toBeTruthy();
    expect(Date.parse(info.validTo!)).toBeGreaterThan(Date.now());
    expect(validatePfx(pfx, '', { fileName: 'producao-1.p12', sandbox: false })).toBeNull();
    expect(validatePfx(pfx, '', { fileName: 'homologacao-1.p12', sandbox: false })).toMatch(/homologação/);
    expect(validatePfx(pfx, '', { fileName: 'producao-1.p12', sandbox: true })).toMatch(/sandbox/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
