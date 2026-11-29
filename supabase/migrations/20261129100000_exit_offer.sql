-- Cupom de saída: popup com X% OFF quando a pessoa tenta sair do checkout (configurado em cada checkout)
alter table public.checkouts add column if not exists exit_offer jsonb;
notify pgrst, 'reload schema';
