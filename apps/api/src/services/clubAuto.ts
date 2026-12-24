import { z } from 'zod';
import { logger, supabase } from '../lib/core.js';

/**
 * Clube automático: os nichos da loja escolhidos alimentam a área de membros do Clube.
 * Cada nicho vira uma seção e cada produto do nicho (com link de entrega) vira um módulo, com a foto do produto
 * de capa e uma aula "Acessar o material" com o link. A sincronização cria, atualiza e remove só o que ela mesma
 * criou (guardado em settings.club_auto); as seções feitas à mão no Clube não são tocadas.
 */
const KEY = 'club_auto';
export const clubAutoSchema = z.object({
  product_id: z.string().uuid().nullable().default(null),
  category_ids: z.array(z.string().uuid()).max(50).default([]),
});
type Mapping = {
  sections: Record<string, string>; // nicho → seção
  modules: Record<string, { module_id: string; lesson_id: string }>; // produto → módulo + aula
};
export type ClubAuto = z.infer<typeof clubAutoSchema> & { map: Mapping; last_sync: { at: string; added: number; updated: number; removed: number; skipped: string[] } | null };

export async function getClubAuto(): Promise<ClubAuto> {
  const { data } = await supabase.from('settings').select('value').eq('key', KEY).maybeSingle();
  const v = ((data as any)?.value ?? {}) as Partial<ClubAuto>;
  const base = clubAutoSchema.parse({ product_id: v.product_id ?? null, category_ids: v.category_ids ?? [] });
  return { ...base, map: { sections: v.map?.sections ?? {}, modules: v.map?.modules ?? {} }, last_sync: v.last_sync ?? null };
}
async function save(v: ClubAuto) {
  await supabase.from('settings').upsert({ key: KEY, value: v, updated_at: new Date().toISOString() });
}
export async function setClubAuto(input: unknown) {
  const cur = await getClubAuto();
  const b = clubAutoSchema.parse(input);
  await save({ ...cur, ...b });
  return syncClubAuto();
}

const MATERIAL = 'Acessar o material';
const isHttp = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim());

/** Sincroniza o Clube com os nichos escolhidos. Seguro rodar quantas vezes quiser. */
export async function syncClubAuto() {
  const cfg = await getClubAuto();
  const result = { added: 0, updated: 0, removed: 0, skipped: [] as string[] };
  if (!cfg.product_id) return { ...cfg, last_sync: null };
  const club = cfg.product_id;
  const [{ data: cats }, { data: prods }] = await Promise.all([
    supabase.from('store_categories').select('id, name, emoji, sort').in('id', cfg.category_ids.length ? cfg.category_ids : ['00000000-0000-0000-0000-000000000000']),
    cfg.category_ids.length
      ? supabase.from('products').select('id, name, image_url, delivery_type, delivery_url, category_id, active, club').in('category_id', cfg.category_ids).eq('active', true)
      : Promise.resolve({ data: [] as any[] }),
  ]);
  const catList = ((cats ?? []) as any[]).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
  const map = cfg.map;

  // seções (uma por nicho), depois das seções feitas à mão
  const { data: lastSec } = await supabase.from('member_sections').select('sort').eq('product_id', club).order('sort', { ascending: false }).limit(1);
  let nextSort = (((lastSec?.[0] as any)?.sort ?? -1) as number) + 1;
  for (const c of catList) {
    const title = `${c.emoji ? `${c.emoji} ` : ''}${c.name}`;
    const id = map.sections[c.id];
    const { data: exists } = id ? await supabase.from('member_sections').select('id').eq('id', id).maybeSingle() : { data: null };
    if (exists) await supabase.from('member_sections').update({ title }).eq('id', id);
    else {
      const { data: s, error } = await supabase.from('member_sections').insert({ product_id: club, title, sort: nextSort++ }).select('id').single();
      if (error || !s) {
        logger.warn({ err: error?.message }, 'Clube automático: seção não criada');
        continue;
      }
      map.sections[c.id] = (s as any).id;
    }
  }

  // módulos (um por produto com link de entrega)
  const wanted = new Set<string>();
  const sortInSection: Record<string, number> = {};
  for (const p of ((prods ?? []) as any[]).filter((x) => x.id !== club && !x.club).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'))) {
    const sectionId = map.sections[p.category_id];
    if (!sectionId) continue;
    if (p.delivery_type !== 'link' || !isHttp(p.delivery_url) || String(p.delivery_url).includes('{pedido}')) {
      result.skipped.push(p.name); // sem link: entra quando o link for cadastrado
      continue;
    }
    wanted.add(p.id);
    const sort = (sortInSection[sectionId] = (sortInSection[sectionId] ?? -1) + 1);
    const lessonData = { title: MATERIAL, description: `Material completo do ${p.name}. Toque no botão abaixo para abrir.`, attachments: [{ name: `Abrir ${p.name}`, url: p.delivery_url.trim() }] };
    const cur = map.modules[p.id];
    const { data: mod } = cur ? await supabase.from('member_modules').select('id').eq('id', cur.module_id).maybeSingle() : { data: null };
    if (mod) {
      await supabase.from('member_modules').update({ title: p.name.slice(0, 80), cover_url: p.image_url ?? null, section_id: sectionId, sort }).eq('id', cur!.module_id);
      const { data: les } = await supabase.from('member_lessons').select('id').eq('id', cur!.lesson_id).maybeSingle();
      if (les) await supabase.from('member_lessons').update(lessonData).eq('id', cur!.lesson_id);
      else {
        const { data: l } = await supabase.from('member_lessons').insert({ ...lessonData, module_id: cur!.module_id, product_id: club, sort: 0 }).select('id').single();
        if (l) map.modules[p.id] = { module_id: cur!.module_id, lesson_id: (l as any).id };
      }
      result.updated++;
    } else {
      const { data: m, error } = await supabase.from('member_modules').insert({ product_id: club, section_id: sectionId, title: p.name.slice(0, 80), subtitle: null, cover_url: p.image_url ?? null, sort }).select('id').single();
      if (error || !m) {
        logger.warn({ err: error?.message }, 'Clube automático: módulo não criado');
        continue;
      }
      const { data: l } = await supabase.from('member_lessons').insert({ ...lessonData, module_id: (m as any).id, product_id: club, sort: 0 }).select('id').single();
      map.modules[p.id] = { module_id: (m as any).id, lesson_id: (l as any)?.id ?? '' };
      result.added++;
    }
  }

  // tira o que saiu: produto fora do nicho/inativo/sem link, e nichos desmarcados
  for (const [pid, m] of Object.entries(map.modules)) {
    if (wanted.has(pid)) continue;
    await supabase.from('member_modules').delete().eq('id', m.module_id); // as aulas saem junto (cascade)
    delete map.modules[pid];
    result.removed++;
  }
  for (const [cid, sid] of Object.entries(map.sections)) {
    if (cfg.category_ids.includes(cid)) continue;
    await supabase.from('member_sections').delete().eq('id', sid);
    delete map.sections[cid];
  }
  const last_sync = { at: new Date().toISOString(), ...result };
  await save({ ...cfg, map, last_sync });
  return { ...cfg, map, last_sync };
}
