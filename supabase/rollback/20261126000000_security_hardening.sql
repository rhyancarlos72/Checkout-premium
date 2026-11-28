-- Desfaz 20261126000000_security_hardening.sql
grant execute on function public.sales_by_day(timestamptz, timestamptz) to authenticated;
update storage.buckets set allowed_mime_types = null where id = 'media';
