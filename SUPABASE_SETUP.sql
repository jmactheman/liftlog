-- ── LiftLog · Supabase schema ────────────────────────────────────────────────
-- Run this once in your Supabase project's SQL editor (Dashboard → SQL Editor →
-- New query → paste → Run). It creates one table per data store, each scoped to
-- the signed-in user via Row-Level Security. Safe to re-run (idempotent).
--
-- Model: (user_id, id) primary key; the record itself lives in `data` (jsonb);
-- `updated_at` drives last-write-wins; `deleted` marks tombstones.

do $$
declare t text;
begin
  foreach t in array array['exercises','workouts','sets','templates','settings']
  loop
    execute format($f$
      create table if not exists public.%I (
        user_id    uuid        not null references auth.users(id) on delete cascade,
        id         text        not null,
        data       jsonb       not null default '{}'::jsonb,
        updated_at timestamptz not null default now(),
        deleted    boolean     not null default false,
        primary key (user_id, id)
      );
    $f$, t);

    execute format('alter table public.%I enable row level security;', t);

    -- One policy: a user can do anything to their own rows, nothing to others'.
    execute format('drop policy if exists own_rows on public.%I;', t);
    execute format($p$
      create policy own_rows on public.%I
        for all
        using (user_id = auth.uid())
        with check (user_id = auth.uid());
    $p$, t);

    -- Helps the (future) incremental pull-by-cursor.
    execute format('create index if not exists %I on public.%I (user_id, updated_at);',
      t || '_uid_updated_idx', t);
  end loop;
end $$;

-- ── 2026-12-01 · server-set change stamp (migration liftlog_server_at) ──────
-- updated_at is the client's clock (last-write-wins); server_at is set by the
-- database on every write and drives the incremental pull cursor.
create or replace function public.liftlog_stamp_server_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.server_at := clock_timestamp();
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['exercises','workouts','sets','templates','settings']
  loop
    execute format('alter table public.%I add column if not exists server_at timestamptz not null default clock_timestamp();', t);
    execute format('drop trigger if exists stamp_server_at on public.%I;', t);
    execute format('create trigger stamp_server_at before insert or update on public.%I for each row execute function public.liftlog_stamp_server_at();', t);
    execute format('create index if not exists %I on public.%I (user_id, server_at);', t || '_uid_server_at_idx', t);
  end loop;
end $$;
