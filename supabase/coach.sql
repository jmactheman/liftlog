-- ── LiftLog · coach card (migration liftlog_coach) ──────────────────────────
-- After a workout is finished the app asks for a coach card. A worker on the
-- fleet (coach/worker.py) claims the job, computes the numbers in code, has the
-- cluster model word them, and posts the card back. Workout logging and routine
-- only — never medical, injury, pain, diet or health advice.
--
-- Nothing here is reachable as a table: the `coach` schema is private and every
-- path goes through a SECURITY DEFINER function.
--   App (signed-in user):  coach_request(workout_id), coach_get(workout_ids[])
--   Worker (token-checked): coach_claim(token, max), coach_finish(token, id, result, error)
-- The worker token's sha256 lives in coach.config (key worker_token_sha256);
-- the token itself stays on the fleet Mac.

create schema if not exists coach;
revoke all on schema coach from public, anon, authenticated;

create table if not exists coach.config (key text primary key, value text not null);
alter table coach.config enable row level security;

create table if not exists coach.jobs (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  workout_id  text not null,
  status      text not null default 'queued' check (status in ('queued','working','done','failed')),
  attempts    int  not null default 0,
  result      jsonb,
  error       text,
  created_at  timestamptz not null default now(),
  claimed_at  timestamptz,
  finished_at timestamptz,
  unique (user_id, workout_id)
);
alter table coach.jobs enable row level security;
create index if not exists coach_jobs_queue_idx on coach.jobs (status, created_at);

create or replace function coach._check(p_token text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(length(p_token) between 20 and 200
     and exists (select 1 from coach.config c
                 where c.key = 'worker_token_sha256'
                   and c.value = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')), false);
$$;
revoke all on function coach._check(text) from public, anon, authenticated;

-- ── App side ──────────────────────────────────────────────────────────────────
-- Queue a card for one of the caller's finished workouts. Idempotent: a workout
-- that already has a card (or one on the way) is left alone; a failed one is
-- retried. At most 30 requests per user per 24 h.
create or replace function public.coach_request(p_workout_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  w jsonb;
  j coach.jobs;
begin
  if uid is null then raise exception 'sign in first' using errcode = '42501'; end if;
  if p_workout_id is null or p_workout_id !~ '^[A-Za-z0-9_-]{1,64}$' then
    raise exception 'bad workout id' using errcode = '22023';
  end if;
  select data into w from public.workouts
   where user_id = uid and id = p_workout_id and not deleted;
  if w is null or coalesce(w->>'finishedAt', '') = '' then
    raise exception 'workout not found or not finished' using errcode = 'P0002';
  end if;
  select * into j from coach.jobs where user_id = uid and workout_id = p_workout_id;
  if found and j.status <> 'failed' then
    return jsonb_build_object('workout_id', j.workout_id, 'status', j.status);
  end if;
  if (select count(*) from coach.jobs where user_id = uid and created_at > now() - interval '24 hours') >= 30 then
    raise exception 'daily coach limit reached' using errcode = '54000';
  end if;
  insert into coach.jobs (user_id, workout_id) values (uid, p_workout_id)
  on conflict (user_id, workout_id) do update
    set status = 'queued', attempts = 0, result = null, error = null,
        created_at = now(), claimed_at = null, finished_at = null
  returning * into j;
  return jsonb_build_object('workout_id', j.workout_id, 'status', j.status);
end $$;

-- The caller's cards for the given workouts (up to 200 ids).
create or replace function public.coach_get(p_workout_ids text[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'workout_id', j.workout_id, 'status', j.status,
           'result', case when j.status = 'done' then j.result end,
           'finished_at', j.finished_at)), '[]'::jsonb)
    from coach.jobs j
   where auth.uid() is not null
     and j.user_id = auth.uid()
     and j.workout_id = any (p_workout_ids[1:200]);
$$;

-- ── Worker side ───────────────────────────────────────────────────────────────
-- Claim up to p_max queued jobs (max 10) and return each with what the worker
-- needs: the workout, its sets, the exercises in it, and those exercises'
-- sets from the 4 most recent earlier workouts that had them.
-- Jobs stuck in 'working' for 10 min go back to the queue; after 3 tries, failed.
create or replace function public.coach_claim(p_token text, p_max int default 5)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  out jsonb := '[]'::jsonb;
  j coach.jobs;
  w jsonb;
  fin text;
begin
  if not coach._check(p_token) then raise exception 'not allowed' using errcode = '42501'; end if;

  update coach.jobs set status = 'failed', error = 'gave up after 3 tries', finished_at = now()
   where status = 'working' and claimed_at < now() - interval '10 minutes' and attempts >= 3;
  update coach.jobs set status = 'queued'
   where status = 'working' and claimed_at < now() - interval '10 minutes';

  for j in
    update coach.jobs set status = 'working', claimed_at = now(), attempts = attempts + 1
     where id in (select id from coach.jobs where status = 'queued'
                   order by created_at limit least(greatest(coalesce(p_max, 5), 1), 10)
                   for update skip locked)
    returning *
  loop
    select data into w from public.workouts
     where user_id = j.user_id and id = j.workout_id and not deleted;
    if w is null then
      update coach.jobs set status = 'failed', error = 'workout gone', finished_at = now() where id = j.id;
      continue;
    end if;
    fin := w->>'finishedAt';
    out := out || jsonb_build_array(jsonb_build_object(
      'job_id', j.id,
      'workout', w,
      'sets', coalesce((select jsonb_agg(s.data order by (s.data->>'seq')::numeric nulls last)
                          from public.sets s
                         where s.user_id = j.user_id and not s.deleted
                           and s.data->>'workoutId' = j.workout_id), '[]'::jsonb),
      'exercises', coalesce((select jsonb_agg(jsonb_build_object(
                                'id', e.data->>'id', 'name', e.data->>'name', 'type', e.data->>'type',
                                'bodyPart', e.data->>'bodyPart', 'category', e.data->>'category'))
                          from public.exercises e
                         where e.user_id = j.user_id
                           and e.id in (select s.data->>'exerciseId' from public.sets s
                                         where s.user_id = j.user_id and not s.deleted
                                           and s.data->>'workoutId' = j.workout_id)), '[]'::jsonb),
      'history', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'exerciseId', h.ex, 'workoutId', h.wid, 'date', h.wdate, 'location', h.loc,
                 'weight', h.d->'weight', 'reps', h.d->'reps',
                 'distance', h.d->'distance', 'duration', h.d->'duration')
                 order by h.ex, h.fin desc, (h.d->>'seq')::numeric)
          from (
            select s.data->>'exerciseId' ex, s.data d, pw.id wid, pw.data->>'date' wdate,
                   pw.data->>'location' loc, pw.data->>'finishedAt' fin,
                   dense_rank() over (partition by s.data->>'exerciseId' order by pw.data->>'finishedAt' desc, pw.id) rk
              from public.sets s
              join public.workouts pw on pw.user_id = s.user_id and pw.id = s.data->>'workoutId'
             where s.user_id = j.user_id and not s.deleted and not pw.deleted
               and coalesce((s.data->>'done')::boolean, false)
               and pw.data->>'finishedAt' < fin
               and s.data->>'exerciseId' in (select s2.data->>'exerciseId' from public.sets s2
                                              where s2.user_id = j.user_id and not s2.deleted
                                                and s2.data->>'workoutId' = j.workout_id)
          ) h
         where h.rk <= 4), '[]'::jsonb)
    ));
  end loop;
  return out;
end $$;

-- Post a finished card (p_error null) or a failure. Only a job in 'working'.
create or replace function public.coach_finish(p_token text, p_job_id bigint, p_result jsonb, p_error text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not coach._check(p_token) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_result is not null and length(p_result::text) > 20000 then
    raise exception 'result too large' using errcode = '22001';
  end if;
  update coach.jobs
     set status = case when p_error is null then 'done' else 'failed' end,
         result = case when p_error is null then p_result end,
         error = left(p_error, 500),
         finished_at = now()
   where id = p_job_id and status = 'working';
  return found;
end $$;

revoke all on function public.coach_request(text)               from public, anon;
revoke all on function public.coach_get(text[])                 from public, anon;
revoke all on function public.coach_claim(text, int)            from public, authenticated;
revoke all on function public.coach_finish(text, bigint, jsonb, text) from public, authenticated;
grant execute on function public.coach_request(text)            to authenticated;
grant execute on function public.coach_get(text[])              to authenticated;
grant execute on function public.coach_claim(text, int)         to anon;
grant execute on function public.coach_finish(text, bigint, jsonb, text) to anon;
