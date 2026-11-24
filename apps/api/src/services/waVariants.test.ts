import { describe, expect, it, vi } from 'vitest';
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
process.env.PUBLIC_URL = 'https://example.com';
process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key-test-key-test-key';
process.env.NODE_ENV = 'test';
const { pickVariant, rememberVariant, variantKey, fillText, saudacao, waAudioSchema, OPENER_SUGGESTIONS } = await import('./waAudio.js');

describe('variações da 1ª mensagem (rodízio por número)', () => {
  const frases = ['Oi {nome}, tudo bem? Posso falar com você um segundo?', 'Oi {nome}! Tem um minutinho?', '{saudacao}, {nome}! Posso te contar uma novidade?', 'E aí {nome}, consegue falar comigo rapidinho?', 'Olá {nome}, tudo certo? Posso te mandar uma mensagem?'];

  it('o mesmo número nunca repete nenhuma das últimas 3 frases e usa todas', () => {
    const usadas: string[] = [];
    for (let i = 0; i < 50; i++) {
      const f = pickVariant('numeroA', frases);
      expect(usadas.slice(-3)).not.toContain(f);
      usadas.push(f);
      rememberVariant('numeroA', variantKey(f));
    }
    const conta = frases.map((f) => usadas.filter((u) => u === f).length);
    for (const n of conta) expect(n).toBeGreaterThanOrEqual(7); // ~10 de cada (todas entram no rodízio)
  });

  it('cada número tem o seu histórico (o que um usou não limita o outro)', () => {
    for (const f of frases.slice(0, 3)) rememberVariant('numeroB', variantKey(f));
    const proximaB = pickVariant('numeroB', frases);
    expect(frases.slice(3)).toContain(proximaB);
    expect(frases).toContain(pickVariant('numeroNovo', frases));
  });

  it('com 1 ou 2 frases continua enviando (sem travar)', () => {
    expect(pickVariant('numeroC', [frases[0]])).toBe(frases[0]);
    rememberVariant('numeroD', variantKey(frases[0]));
    expect(pickVariant('numeroD', frases.slice(0, 2))).toBe(frases[1]);
  });

  it('{saudacao} vira bom dia / boa tarde / boa noite pelo horário de Brasília', () => {
    expect(saudacao(Date.parse('2026-11-24T12:00:00Z'))).toBe('Bom dia'); // 9h
    expect(saudacao(Date.parse('2026-11-24T18:00:00Z'))).toBe('Boa tarde'); // 15h
    expect(saudacao(Date.parse('2026-11-24T23:30:00Z'))).toBe('Boa noite'); // 20h30
    expect(fillText('{saudacao}, {nome}!', { nome: 'Ana' })).toMatch(/^(Bom dia|Boa tarde|Boa noite), Ana!$/);
  });

  it('sugestões prontas: várias frases em cada etapa, todas diferentes', () => {
    for (const lista of Object.values(OPENER_SUGGESTIONS)) {
      expect(lista.length).toBeGreaterThanOrEqual(4);
      expect(new Set(lista).size).toBe(lista.length);
    }
    // config antiga (só "opener"): continua válida
    expect(waAudioSchema.parse({ upsell: { opener: 'Oi {nome}' } }).upsell.openers).toBeUndefined();
  });
});
