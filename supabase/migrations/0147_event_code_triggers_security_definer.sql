-- Fix: "permission denied for function _random_code" when creating or saving
-- an event without a rep code (or a private event without a link code).
--
-- 0139 revoked EXECUTE on _random_code from signed-in users, but the two
-- triggers that call it ran with the signed-in user's rights, so they were
-- refused too. They now run as their owner (SECURITY DEFINER). They only fill
-- in codes on the row being saved; _random_code itself stays locked down.
-- As a side effect, the private-link uniqueness check now sees every event,
-- not only the ones the user's RLS lets them read.

alter function public.ensure_event_access_codes() security definer;
alter function public.ensure_event_private_code() security definer;

revoke all on function public.ensure_event_access_codes() from public, anon, authenticated;
revoke all on function public.ensure_event_private_code() from public, anon, authenticated;
