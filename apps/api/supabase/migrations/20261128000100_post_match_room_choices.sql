-- Players choose what happens to the room after a completed match.
-- The room is only reset after every player from that match has chosen.
create table if not exists public.casino_game_player_decisions (
  game_id uuid not null references public.casino_games(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  choice text not null check (choice in ('rematch', 'exit')),
  created_at timestamptz not null default now(),
  primary key (game_id, user_id)
);

alter table public.casino_game_player_decisions enable row level security;

create or replace function public.casino_choose_post_match(
  p_room_id uuid,
  p_choice text
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_room public.casino_rooms%rowtype;
  v_game public.casino_games%rowtype;
  v_player_count integer;
  v_decision_count integer;
  v_rematch_count integer;
  v_remaining_count integer;
  v_new_host uuid;
begin
  if v_user is null then raise exception 'Sign in is required.'; end if;
  if p_choice not in ('rematch', 'exit') then raise exception 'Choose rematch or exit.'; end if;

  select * into v_room
  from public.casino_rooms
  where id = p_room_id
  for update;

  if not found then raise exception 'Room not found.'; end if;
  if v_room.status <> 'completed' then raise exception 'This room is not waiting for post-match choices.'; end if;

  select * into v_game
  from public.casino_games
  where room_id = p_room_id
  for update;

  if not found or v_game.status <> 'game-complete' then
    raise exception 'This match has not been completed.';
  end if;

  if not exists (
    select 1 from public.casino_room_players
    where room_id = p_room_id and user_id = v_user
  ) then
    raise exception 'Only a player in this match can choose what happens next.';
  end if;

  insert into public.casino_game_player_decisions(game_id, user_id, choice)
  values (v_game.id, v_user, p_choice)
  on conflict (game_id, user_id)
  do update set choice = excluded.choice;

  select count(*) into v_player_count
  from public.casino_room_players
  where room_id = p_room_id;

  select count(*) into v_decision_count
  from public.casino_game_player_decisions d
  join public.casino_room_players rp
    on rp.room_id = p_room_id and rp.user_id = d.user_id
  where d.game_id = v_game.id;

  if v_decision_count < v_player_count then
    return jsonb_build_object(
      'resolved', false,
      'choice', p_choice,
      'decided_players', v_decision_count,
      'total_players', v_player_count
    );
  end if;

  select count(*) into v_rematch_count
  from public.casino_game_player_decisions d
  join public.casino_room_players rp
    on rp.room_id = p_room_id and rp.user_id = d.user_id
  where d.game_id = v_game.id and d.choice = 'rematch';

  delete from public.casino_room_players rp
  where rp.room_id = p_room_id
    and not exists (
      select 1 from public.casino_game_player_decisions d
      where d.game_id = v_game.id
        and d.user_id = rp.user_id
        and d.choice = 'rematch'
    );

  select count(*) into v_remaining_count
  from public.casino_room_players
  where room_id = p_room_id;

  delete from public.casino_games where id = v_game.id;

  if v_remaining_count = 0 or v_rematch_count = 0 then
    update public.casino_rooms
    set status = 'cancelled'
    where id = p_room_id;

    return jsonb_build_object(
      'resolved', true,
      'room_status', 'cancelled',
      'remaining_players', 0
    );
  end if;

  select user_id into v_new_host
  from public.casino_room_players
  where room_id = p_room_id
  order by seat
  limit 1;

  update public.casino_rooms
  set status = 'waiting',
      host_user_id = v_new_host
  where id = p_room_id;

  return jsonb_build_object(
    'resolved', true,
    'room_status', 'waiting',
    'remaining_players', v_remaining_count
  );
end;
$$;

revoke all on function public.casino_choose_post_match(uuid, text)
from public, anon;
grant execute on function public.casino_choose_post_match(uuid, text)
to authenticated;

create or replace function public.casino_get_room(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_room public.casino_rooms%rowtype;
  v_players jsonb;
  v_count integer;
begin
  if v_user is null then raise exception 'Sign in is required.'; end if;
  select * into v_room from public.casino_rooms where id = p_room_id;
  if not found then raise exception 'Room not found.'; end if;
  if not exists (
    select 1 from public.casino_room_players
    where room_id = p_room_id and user_id = v_user
  ) then raise exception 'You are not a member of this room.'; end if;

  select count(*) into v_count
  from public.casino_room_players
  where room_id = p_room_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'seat', rp.seat,
    'display_name', rp.display_name,
    'is_host', rp.user_id = v_room.host_user_id,
    'is_me', rp.user_id = v_user,
    'post_match_choice', d.choice
  ) order by rp.seat), '[]'::jsonb)
  into v_players
  from public.casino_room_players rp
  left join public.casino_games g on g.room_id = rp.room_id
  left join public.casino_game_player_decisions d
    on d.game_id = g.id and d.user_id = rp.user_id
  where rp.room_id = p_room_id;

  return jsonb_build_object(
    'room_id', v_room.id,
    'room_code', v_room.room_code,
    'game_mode', v_room.game_mode,
    'visibility', v_room.visibility,
    'max_players', v_room.max_players,
    'occupied_slots', v_count,
    'status', v_room.status,
    'players', v_players
  );
end;
$$;

revoke all on function public.casino_get_room(uuid) from public;
grant execute on function public.casino_get_room(uuid) to authenticated;

do $$
begin
  alter publication supabase_realtime add table public.casino_game_player_decisions;
exception when duplicate_object then null;
when undefined_object then null;
end $$;
