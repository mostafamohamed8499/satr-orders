-- Satr accounting · 8 · Lock down the functions in the private schema.
-- Migration 1 revoked EXECUTE from PUBLIC on the private functions that existed at that point;
-- functions created later (the trigger functions in 2–5) kept Postgres' default PUBLIC EXECUTE.
-- Trigger functions can't be called directly, so this was not exploitable, but nothing in
-- private should be callable by a client except the four helpers the RLS policies use.
-- Revoking EXECUTE doesn't affect triggers: Postgres checks it only when a trigger is created.

revoke all on all functions in schema private from public, anon, authenticated, service_role;
alter default privileges in schema private revoke execute on functions from public;

grant execute on function private.is_member(uuid) to anon, authenticated, service_role;
grant execute on function private.has_role(uuid, text[]) to anon, authenticated, service_role;
grant execute on function private.is_valid_timezone(text) to anon, authenticated, service_role;
grant execute on function private.caller_kind() to anon, authenticated, service_role;
