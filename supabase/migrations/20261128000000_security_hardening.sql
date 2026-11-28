-- Endurecimento de segurança (complementa 20261126000000_security_hardening.sql).
-- Idempotente: pode rodar mais de uma vez.

-- 1) Funções SECURITY DEFINER não podem ser chamadas pela API pública (/rest/v1/rpc/...).
--    Só o servidor (service_role) as usa. Exceção: is_admin/is_owner/my_org_ids, que as regras de
--    RLS e do Storage usam para quem está logado (retornam só dados do próprio usuário).
--    Antes: qualquer conta logada chamava sales_by_day e via o faturamento de TODOS os produtores.
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.prosecdef
  loop
    execute format('revoke execute on function %s from public, anon', f.sig);
    if f.proname in ('is_admin', 'is_owner', 'my_org_ids') then
      execute format('grant execute on function %s to authenticated', f.sig);
    else
      execute format('revoke execute on function %s from authenticated', f.sig);
    end if;
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

-- 2) search_path fixo nas funções de gatilho (evita sequestro por objetos com o mesmo nome)
do $$
begin
  if to_regprocedure('public.touch_updated_at()') is not null then
    alter function public.touch_updated_at() set search_path = public;
  end if;
  if to_regprocedure('public.tg_ledger_immutable()') is not null then
    alter function public.tg_ledger_immutable() set search_path = public;
  end if;
end $$;

-- 3) Regra do Storage dos produtores (bucket privado "deliverables") estava quebrada: comparava a pasta
--    com o id do próprio arquivo (objects.id) em vez do id da organização. Agora: cada produtor só
--    mexe na pasta da própria organização.
drop policy if exists producer_deliverables_all on storage.objects;
create policy producer_deliverables_all on storage.objects for all to authenticated
  using (bucket_id = 'deliverables' and (storage.foldername(name))[1] in (select m::text from public.my_org_ids() as m))
  with check (bucket_id = 'deliverables' and (storage.foldername(name))[1] in (select m::text from public.my_org_ids() as m));
