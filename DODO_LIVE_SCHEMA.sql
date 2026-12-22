-- Staged only: apply after review, not during sandbox testing.
begin;
create table public.dodo_live_orders (
 id uuid primary key,
 user_id uuid not null references auth.users(id) on delete restrict,
 billing_email text not null check (billing_email=lower(btrim(billing_email)) and length(billing_email)>0),
 checkout_id text unique,
 payment_id text unique,
 subscription_id text unique,
 customer_id text,
 status text not null default 'creating',
 next_billing_at timestamptz,
 cancel_at_period_end boolean not null default false,
 observed_at timestamptz not null default '-infinity',
 created_at timestamptz not null default now(),
 check (status <> 'active' or (checkout_id is not null and payment_id is not null and subscription_id is not null and customer_id is not null and next_billing_at is not null))
);
create unique index dodo_live_one_open_per_owner on public.dodo_live_orders(user_id) where status not in ('cancelled','expired','failed');
create unique index dodo_live_one_open_per_email on public.dodo_live_orders(billing_email) where status not in ('cancelled','expired','failed');
create index dodo_live_owner_lookup on public.dodo_live_orders(user_id,created_at desc);
alter table public.dodo_live_orders enable row level security;
revoke all on public.dodo_live_orders from public, anon, authenticated;
grant select (user_id,status,next_billing_at,payment_id,subscription_id) on public.dodo_live_orders to authenticated;
grant select,insert,update,delete on public.dodo_live_orders to service_role;
create policy dodo_live_own_access on public.dodo_live_orders for select to authenticated using ((select auth.uid())=user_id);
-- Existing Paddle and Ziina policies remain unchanged. PostgreSQL permissive
-- policies combine by OR; each Dodo policy also checks estimate ownership.
create policy estimates_dodo_insert on public.estimates for insert to authenticated
with check ((select auth.uid())=user_id and exists (
 select 1 from public.dodo_live_orders d where d.user_id=(select auth.uid()) and d.status='active' and d.payment_id is not null and d.subscription_id is not null and d.next_billing_at>now()
));
create policy estimates_dodo_update on public.estimates for update to authenticated
using ((select auth.uid())=user_id and exists (
 select 1 from public.dodo_live_orders d where d.user_id=(select auth.uid()) and d.status='active' and d.payment_id is not null and d.subscription_id is not null and d.next_billing_at>now()
))
with check ((select auth.uid())=user_id and exists (
 select 1 from public.dodo_live_orders d where d.user_id=(select auth.uid()) and d.status='active' and d.payment_id is not null and d.subscription_id is not null and d.next_billing_at>now()
));
commit;
