-- Desfaz a loja (os produtos continuam; só somem os campos da loja e os nichos).
alter table public.products drop column if exists store_visible, drop column if exists store_slug, drop column if exists category_id,
  drop column if exists short_description, drop column if exists long_description, drop column if exists gallery,
  drop column if exists store_featured, drop column if exists store_sort;
drop table if exists public.store_categories;
notify pgrst, 'reload schema';
