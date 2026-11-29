-- Lista de e-mail (Páginas upsell), separada dos contatos do WhatsApp: um contato por e-mail.
create table if not exists public.email_contacts (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text,
  first_name text,
  phone text,
  last_product text,
  products text,
  last_purchase date,
  list_name text not null,
  created_at timestamptz not null default now()
);
create index if not exists email_contacts_list_idx on public.email_contacts (list_name);
create index if not exists email_contacts_purchase_idx on public.email_contacts (last_purchase desc nulls last);
alter table public.email_contacts enable row level security; -- só o servidor acessa (sem políticas)
revoke all on public.email_contacts from anon, authenticated;

-- Traz os e-mails que já estão nos contatos do WhatsApp (sem duplicar)
insert into public.email_contacts (email, name, first_name, phone, last_product, products, last_purchase, list_name, created_at)
select distinct on (lower(email)) lower(email), name, first_name, phone, last_product, products, last_purchase, list_name, created_at
from public.wa_contacts
where email is not null and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
order by lower(email), last_purchase desc nulls last
on conflict (email) do nothing;

-- busca de cliques/aberturas do e-mail por pessoa
create index if not exists events_type_session_idx on public.events (type, session_id);
