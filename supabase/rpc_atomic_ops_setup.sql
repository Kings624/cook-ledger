-- Fixes a remaining "entries silently disappear" bug.
--
-- rpc_merge_setup.sql (merge_cook_ledger_data) already stops two saves to
-- DIFFERENT top-level fields from clobbering each other (e.g. someone
-- confirming a payment while someone else adds an expense). But if two
-- saves touch the SAME array field close together -- e.g. registering
-- three catch-up bills back to back, or one payment being marked while
-- another is confirmed in the same list -- each save still sent a full
-- replacement copy of that whole array, built from whatever that browser
-- last saw. Whichever save's network request happened to reach the
-- database last would win with its own stale copy, quietly dropping
-- whatever the other save had just added. That's what showed up as a
-- "duplicate" entry vanishing when catching up several months of the
-- same bill.
--
-- These three functions read-modify-write one array, found at an
-- arbitrary JSON path, directly in the database under a single row lock
-- (`for update`). Two near-simultaneous calls are forced to run one after
-- another at the database, and each one always starts from the other's
-- already-committed result -- so appending, removing, or updating one
-- item can never lose a concurrent change, no matter which request's
-- network round-trip happens to finish last.
--
-- `path` is the array's location in the JSON, e.g. array['bills'] for a
-- top-level array, or array['settlements', '2026-09-07', 'payments'] for
-- an array nested inside an object keyed by week/month.
--
-- Run this once in the Supabase SQL Editor, in addition to
-- rpc_merge_setup.sql (which is still used for simpler fields like
-- roommates/dinnerAbsent).

create or replace function append_cook_ledger_item(row_id text, path text[], item jsonb)
returns void
language plpgsql
as $$
declare
  cur jsonb;
  i int;
  sub_path text[];
begin
  select data into cur from cook_ledger where id = row_id for update;
  if not found then
    insert into cook_ledger (id, data, updated_at) values (row_id, '{}'::jsonb, now());
    cur := '{}'::jsonb;
  end if;
  if cur is null then
    cur := '{}'::jsonb;
  end if;

  -- make sure every intermediate container along the path exists, otherwise
  -- jsonb_set silently does nothing when the final key's parent is missing.
  for i in 1 .. (array_length(path, 1) - 1) loop
    sub_path := path[1:i];
    if cur #> sub_path is null then
      cur := jsonb_set(cur, sub_path, '{}'::jsonb, true);
    end if;
  end loop;

  cur := jsonb_set(cur, path, coalesce(cur #> path, '[]'::jsonb) || jsonb_build_array(item), true);

  update cook_ledger set data = cur, updated_at = now() where id = row_id;
end;
$$;

create or replace function remove_cook_ledger_item(row_id text, path text[], item_id text)
returns void
language plpgsql
as $$
declare
  cur jsonb;
  filtered jsonb;
begin
  select data into cur from cook_ledger where id = row_id for update;
  if not found or cur is null then
    return;
  end if;

  select coalesce(jsonb_agg(elem), '[]'::jsonb) into filtered
  from jsonb_array_elements(coalesce(cur #> path, '[]'::jsonb)) elem
  where elem->>'id' <> item_id;

  cur := jsonb_set(cur, path, filtered, true);
  update cook_ledger set data = cur, updated_at = now() where id = row_id;
end;
$$;

create or replace function update_cook_ledger_item(row_id text, path text[], item_id text, patch jsonb)
returns void
language plpgsql
as $$
declare
  cur jsonb;
  updated jsonb;
begin
  select data into cur from cook_ledger where id = row_id for update;
  if not found or cur is null then
    return;
  end if;

  select coalesce(
    jsonb_agg(case when elem->>'id' = item_id then elem || patch else elem end),
    '[]'::jsonb
  ) into updated
  from jsonb_array_elements(coalesce(cur #> path, '[]'::jsonb)) elem;

  cur := jsonb_set(cur, path, updated, true);
  update cook_ledger set data = cur, updated_at = now() where id = row_id;
end;
$$;

grant execute on function append_cook_ledger_item(text, text[], jsonb) to anon, authenticated;
grant execute on function remove_cook_ledger_item(text, text[], text) to anon, authenticated;
grant execute on function update_cook_ledger_item(text, text[], text, jsonb) to anon, authenticated;
