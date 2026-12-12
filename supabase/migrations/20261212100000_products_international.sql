-- Produto internacional: checkout no idioma do comprador (pt/en/es) e pagamento pela Stripe.
-- Desligado por padrão: nenhum produto existente muda.
alter table public.products add column if not exists international boolean not null default false;
comment on column public.products.international is 'Produto internacional: checkout no idioma do comprador e pagamento pela Stripe';
