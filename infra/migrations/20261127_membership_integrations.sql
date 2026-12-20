create table if not exists public.membership_integrations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  automation_id uuid not null references public.email_automations(id) on delete restrict,
  api_key_hash text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.membership_integration_events (
  id uuid primary key default gen_random_uuid(),
  integration_id uuid not null references public.membership_integrations(id) on delete cascade,
  external_event_id text not null,
  external_membership_id text not null,
  event_type text not null check (event_type in ('membership.enrolled', 'membership.cancelled')),
  event_sequence bigint not null default 0,
  payload_hash text not null default '',
  email text,
  status text not null default 'processing'
    check (status in ('processing', 'processed', 'failed')),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (integration_id, external_event_id)
);

create table if not exists public.membership_enrollments (
  id uuid primary key default gen_random_uuid(),
  integration_id uuid not null references public.membership_integrations(id) on delete cascade,
  external_membership_id text not null,
  email text,
  status text not null check (status in ('pending', 'active', 'cancelled')),
  last_event_sequence bigint not null default 0,
  last_event_id text,
  enrollment_event_sequence bigint not null default 0,
  enrollment_event_id text,
  updated_at timestamptz not null default now(),
  unique (integration_id, external_membership_id)
);

alter table public.membership_integration_events
  add column if not exists event_sequence bigint,
  add column if not exists payload_hash text;
update public.membership_integration_events
set event_sequence = 0
where event_sequence is null;
update public.membership_integration_events
set payload_hash = 'legacy:' || id::text
where payload_hash is null;
alter table public.membership_integration_events
  alter column event_sequence set default 0,
  alter column event_sequence set not null,
  alter column payload_hash set default '',
  alter column payload_hash set not null;

alter table public.membership_enrollments
  add column if not exists last_event_sequence bigint not null default 0,
  add column if not exists last_event_id text,
  add column if not exists enrollment_event_sequence bigint not null default 0,
  add column if not exists enrollment_event_id text;

alter table public.membership_integration_events
  drop constraint if exists membership_integration_events_event_sequence_check;
alter table public.membership_integration_events
  add constraint membership_integration_events_event_sequence_check check (event_sequence >= 0);
alter table public.membership_enrollments
  drop constraint if exists membership_enrollments_last_event_sequence_check;
alter table public.membership_enrollments
  add constraint membership_enrollments_last_event_sequence_check check (last_event_sequence >= 0);

create index if not exists idx_membership_events_status_updated
  on public.membership_integration_events(status, updated_at);
create index if not exists idx_membership_enrollments_integration_status
  on public.membership_enrollments(integration_id, status);

alter table public.membership_integrations enable row level security;
alter table public.membership_integration_events enable row level security;
alter table public.membership_enrollments enable row level security;

drop policy if exists "Service role manages membership integrations" on public.membership_integrations;
create policy "Service role manages membership integrations"
  on public.membership_integrations for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "Service role manages membership integration events" on public.membership_integration_events;
create policy "Service role manages membership integration events"
  on public.membership_integration_events for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "Service role manages membership enrollments" on public.membership_enrollments;
create policy "Service role manages membership enrollments"
  on public.membership_enrollments for all
  to service_role
  using (true)
  with check (true);

revoke all on public.membership_integrations from anon, authenticated;
revoke all on public.membership_integration_events from anon, authenticated;
revoke all on public.membership_enrollments from anon, authenticated;
grant all on public.membership_integrations to service_role;
grant all on public.membership_integration_events to service_role;
grant all on public.membership_enrollments to service_role;

create or replace function public.claim_membership_integration_event(
  p_integration_id uuid,
  p_external_event_id text,
  p_external_membership_id text,
  p_event_type text,
  p_email text,
  p_event_sequence bigint,
  p_payload_hash text
)
returns table(event_id uuid, disposition text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_event public.membership_integration_events%rowtype;
  v_enrollment public.membership_enrollments%rowtype;
  v_user_id uuid;
  v_inserted_id uuid;
  v_is_new boolean;
begin
  if p_event_sequence is null or p_event_sequence < 1 then
    raise exception 'event sequence must be a positive integer';
  end if;

  select mi.user_id
  into v_user_id
  from public.membership_integrations mi
  where mi.id = p_integration_id
    and mi.active = true;
  if v_user_id is null then
    raise exception 'active membership integration not found';
  end if;

  insert into public.membership_integration_events (
    integration_id,
    external_event_id,
    external_membership_id,
    event_type,
    event_sequence,
    payload_hash,
    email,
    status
  )
  values (
    p_integration_id,
    p_external_event_id,
    p_external_membership_id,
    p_event_type,
    p_event_sequence,
    p_payload_hash,
    p_email,
    'processing'
  )
  on conflict (integration_id, external_event_id) do nothing
  returning id into v_inserted_id;

  v_is_new := v_inserted_id is not null;
  if v_is_new then
    select *
    into v_event
    from public.membership_integration_events e
    where e.id = v_inserted_id;
  else
    select *
    into v_event
    from public.membership_integration_events e
    where e.integration_id = p_integration_id
      and e.external_event_id = p_external_event_id
    for update;
  end if;

  if v_event.payload_hash <> p_payload_hash
    or v_event.external_membership_id <> p_external_membership_id
    or v_event.event_type <> p_event_type
    or v_event.event_sequence <> p_event_sequence then
    return query select v_event.id, 'conflict'::text;
    return;
  end if;

  if not v_is_new then
    if v_event.status = 'processed' then
      return query select v_event.id, 'duplicate'::text;
      return;
    end if;
    if v_event.status = 'processing' and v_event.updated_at > now() - interval '5 minutes' then
      return query select v_event.id, 'in_progress'::text;
      return;
    end if;
  end if;

  insert into public.membership_enrollments (
    integration_id, external_membership_id, email, status
  )
  values (p_integration_id, p_external_membership_id, p_email, 'pending')
  on conflict (integration_id, external_membership_id) do nothing;

  select *
  into v_enrollment
  from public.membership_enrollments me
  where me.integration_id = p_integration_id
    and me.external_membership_id = p_external_membership_id
  for update;

  if v_is_new then
    if p_event_sequence <= v_enrollment.last_event_sequence then
      if p_event_sequence = v_enrollment.last_event_sequence then
        update public.membership_integration_events
        set status = 'failed', updated_at = now()
        where id = v_event.id;
        return query select v_event.id, 'conflict'::text;
      else
        update public.membership_integration_events
        set status = 'processed', processed_at = now(), updated_at = now()
        where id = v_event.id;
        return query select v_event.id, 'stale'::text;
      end if;
      return;
    end if;

    if p_event_type = 'membership.enrolled' and v_enrollment.status = 'active' then
      update public.membership_enrollments
      set email = coalesce(p_email, email),
          last_event_sequence = p_event_sequence,
          last_event_id = p_external_event_id,
          updated_at = now()
      where id = v_enrollment.id;
      update public.membership_integration_events
      set status = 'processed', processed_at = now(), updated_at = now()
      where id = v_event.id;
      return query select v_event.id, 'active'::text;
      return;
    end if;

    update public.membership_enrollments
    set email = coalesce(p_email, email),
        status = case when p_event_type = 'membership.cancelled' then 'cancelled' else 'pending' end,
        last_event_sequence = p_event_sequence,
        last_event_id = p_external_event_id,
        updated_at = now()
    where id = v_enrollment.id;

    if p_event_type = 'membership.cancelled' then
      update public.email_autoresponder_jobs
      set status = 'cancelled',
          last_error = 'Membership cancelled before delivery',
          updated_at = now()
      where user_id = v_user_id
        and status = 'queued'
        and metadata ->> 'integration_id' = p_integration_id::text
        and metadata ->> 'membership_id' = p_external_membership_id;
    end if;

    return query select v_event.id, 'process'::text;
    return;
  end if;

  if v_enrollment.last_event_sequence <> p_event_sequence
    or v_enrollment.last_event_id <> p_external_event_id then
    update public.membership_integration_events
    set status = 'processed', processed_at = now(), updated_at = now()
    where id = v_event.id;
    return query select v_event.id, 'stale'::text;
    return;
  end if;

  update public.membership_integration_events
  set status = 'processing', updated_at = now()
  where id = v_event.id;
  return query select v_event.id, 'process'::text;
end;
$$;

create or replace function public.activate_membership_integration_enrollment(
  p_integration_id uuid,
  p_external_membership_id text,
  p_external_event_id text,
  p_event_sequence bigint
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_updated integer;
begin
  update public.membership_enrollments
  set status = 'active',
      enrollment_event_sequence = p_event_sequence,
      enrollment_event_id = p_external_event_id,
      updated_at = now()
  where integration_id = p_integration_id
    and external_membership_id = p_external_membership_id
    and last_event_id = p_external_event_id
    and last_event_sequence = p_event_sequence
    and status in ('pending', 'active')
    and exists (
      select 1
      from public.membership_integrations mi
      where mi.id = p_integration_id
        and mi.active = true
    );
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

drop function if exists public.claim_membership_integration_event(uuid, text, text, text, text);

revoke all on function public.claim_membership_integration_event(uuid, text, text, text, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.claim_membership_integration_event(uuid, text, text, text, text, bigint, text)
  to service_role;
revoke all on function public.activate_membership_integration_enrollment(uuid, text, text, bigint)
  from public, anon, authenticated;
grant execute on function public.activate_membership_integration_enrollment(uuid, text, text, bigint)
  to service_role;
