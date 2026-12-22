-- All new writers use compare-and-swap against the existing versioned commit
-- function. Keep the old RPC available to already-installed app versions.
create or replace function public.todoay_write_snapshot_commit_checked(
  p_expected_revision bigint,
  p_state jsonb,
  p_source jsonb,
  p_reason text default 'sync',
  p_restored_from_revision bigint default null,
  p_task_count integer default 0,
  p_note_count integer default 0,
  p_thread_count integer default 0,
  p_created_at timestamptz default timezone('utc', now())
)
returns table (
  snapshot_revision bigint,
  snapshot_updated_at timestamptz
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_current_revision bigint;
begin
  if v_user_id is null then
    raise exception 'Todoay snapshot writes require an authenticated user.';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'Expected snapshot revision is required.';
  end if;

  -- Same transaction-scoped advisory lock as the original commit RPC.
  perform pg_advisory_xact_lock(hashtext(v_user_id::text));
  select coalesce((
    select revision from public.todoay_snapshots where user_id = v_user_id
  ), 0) into v_current_revision;
  if v_current_revision <> p_expected_revision then
    raise exception 'Todoay snapshot revision conflict: expected %, current %.',
      p_expected_revision, v_current_revision using errcode = '40001';
  end if;

  return query select * from public.todoay_write_snapshot_commit(
    p_state, p_source, p_reason, p_restored_from_revision,
    p_task_count, p_note_count, p_thread_count, p_created_at
  );
end;
$$;

revoke all on function public.todoay_write_snapshot_commit_checked(
  bigint, jsonb, jsonb, text, bigint, integer, integer, integer, timestamptz
) from public, anon;
grant execute on function public.todoay_write_snapshot_commit_checked(
  bigint, jsonb, jsonb, text, bigint, integer, integer, integer, timestamptz
) to authenticated;
