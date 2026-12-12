-- Fiesta · Votaciones — pegar entero en Supabase > SQL Editor > Run.
-- CAMBIA el PIN (sección "settings") por uno largo y aleatorio (10+ letras/números) antes de ejecutar.
-- Si ya lo ejecutaste: update settings set pin = '<nuevo>' where id = 1;

-- ── Tablas ────────────────────────────────────────────────────────────────
create table if not exists participants (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (char_length(trim(name)) between 1 and 30),
  token      uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now()
);
create unique index if not exists participants_name_uq on participants (lower(trim(name)));

create table if not exists votes (
  voter_id   uuid not null references participants(id) on delete cascade,
  target_id  uuid not null references participants(id) on delete cascade,
  category   text not null check (category in ('presentacion', 'postre', 'disfraz')),
  score      int  not null check (score between 1 and 10),
  updated_at timestamptz not null default now(),
  primary key (voter_id, target_id, category),
  check (voter_id <> target_id)
);

create table if not exists settings (
  id       int primary key check (id = 1),
  revealed boolean not null default false,
  pin      text not null
);
insert into settings (id, pin) values (1, 'CAMBIA-ESTE-PIN')   -- <── TU PIN AQUÍ (largo y aleatorio)
on conflict (id) do nothing;

-- Nadie lee ni escribe las tablas directamente: solo a través de las funciones.
alter table participants enable row level security;
alter table votes        enable row level security;
alter table settings     enable row level security;
revoke all on participants, votes, settings from anon, authenticated;

-- ── Funciones públicas (security definer) ─────────────────────────────────
create or replace function join_party(p_name text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
declare v json;
begin
  if (select s.revealed from settings s where s.id = 1) then
    raise exception 'VOTACION_CERRADA';
  end if;
  insert into participants (name) values (trim(p_name))
    returning json_build_object('id', participants.id, 'name', participants.name, 'token', participants.token) into v;
  return v;
exception
  when unique_violation then raise exception 'NOMBRE_OCUPADO';
  when check_violation  then raise exception 'NOMBRE_INVALIDO';
  when not_null_violation then raise exception 'NOMBRE_INVALIDO';
end $$;

create or replace function whoami(p_token uuid) returns json
language sql security definer set search_path = public, pg_temp stable as $$
  select json_build_object('id', p.id, 'name', p.name) from participants p where p.token = p_token;
$$;

create or replace function list_participants() returns json
language sql security definer set search_path = public, pg_temp stable as $$
  select coalesce(json_agg(json_build_object('id', p.id, 'name', p.name) order by p.created_at), '[]'::json)
  from participants p;
$$;

create or replace function my_votes(p_token uuid) returns json
language sql security definer set search_path = public, pg_temp stable as $$
  select coalesce(json_agg(json_build_object('target_id', v.target_id, 'category', v.category, 'score', v.score)), '[]'::json)
  from votes v join participants p on p.id = v.voter_id
  where p.token = p_token;
$$;

create or replace function cast_vote(p_token uuid, p_target uuid, p_category text, p_score int) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_voter uuid;
begin
  -- Bloqueo compartido: si reveal_party está cerrando a la vez, espera y ve el cierre.
  perform 1 from settings s where s.id = 1 and not s.revealed for share;
  if not found then
    raise exception 'VOTACION_CERRADA';
  end if;
  select p.id into v_voter from participants p where p.token = p_token;
  if v_voter is null then
    raise exception 'PARTICIPANTE_DESCONOCIDO';
  end if;
  insert into votes (voter_id, target_id, category, score)
  values (v_voter, p_target, p_category, p_score)
  on conflict (voter_id, target_id, category)
  do update set score = excluded.score, updated_at = now();
end $$;

create or replace function party_status() returns json
language sql security definer set search_path = public, pg_temp stable as $$
  select json_build_object(
    'participants', (select count(*) from participants),
    'votes',        (select count(*) from votes),
    'revealed',     (select s.revealed from settings s where s.id = 1)
  );
$$;

-- Medias por persona y categoría. Devuelve null hasta que se revela.
create or replace function party_results() returns json
language sql security definer set search_path = public, pg_temp stable as $$
  select case when (select s.revealed from settings s where s.id = 1) then (
    select coalesce(json_agg(r order by r.name), '[]'::json) from (
      select p.id, p.name,
        (select json_object_agg(c.cat, json_build_object('avg', a.avg, 'n', a.n))
           from unnest(array['presentacion', 'postre', 'disfraz']) as c(cat)
           cross join lateral (
             select round(avg(v.score)::numeric, 2) as avg, count(*) as n
             from votes v where v.target_id = p.id and v.category = c.cat
           ) a
        ) as scores
      from participants p
    ) r
  ) end;
$$;

create or replace function reveal_party(p_pin text) returns json
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from settings s where s.id = 1 and s.pin = p_pin) then
    perform pg_sleep(1);
    raise exception 'PIN_INCORRECTO';
  end if;
  update settings set revealed = true where id = 1;
  return party_results();
end $$;

create or replace function reset_party(p_pin text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not exists (select 1 from settings s where s.id = 1 and s.pin = p_pin) then
    perform pg_sleep(1);
    raise exception 'PIN_INCORRECTO';
  end if;
  delete from votes where true;
  delete from participants where true;
  update settings set revealed = false where id = 1;
end $$;

grant execute on function
  join_party(text), whoami(uuid), list_participants(), my_votes(uuid),
  cast_vote(uuid, uuid, text, int), party_status(), party_results(),
  reveal_party(text), reset_party(text)
to anon, authenticated;
