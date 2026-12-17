-- Hardening de segurança: revoga permissão EXECUTE direta (via PostgREST /rpc)
-- nas funções internas de trigger SECURITY DEFINER.
-- Os triggers continuam executando normalmente com privilégios do definer/owner.

revoke all on function public.audit_accounts_payable_trigger() from public, anon, authenticated;
revoke all on function public.cleanup_development_map_storage_on_delete() from public, anon, authenticated;
revoke all on function public.cleanup_development_media_storage_on_delete() from public, anon, authenticated;
revoke all on function public.enforce_development_reservation_admin_only() from public, anon, authenticated;
revoke all on function public.enforce_org_plan_limit_trg() from public, anon, authenticated;
revoke all on function public.guard_development_docs_config_update() from public, anon, authenticated;
revoke all on function public.guard_unit_reservation_broker_update() from public, anon, authenticated;
revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
revoke all on function public.sync_payable_status_from_payments() from public, anon, authenticated;
revoke all on function public.sync_proposal_to_crm_fn() from public, anon, authenticated;
revoke all on function public.sync_reservation_to_crm_fn() from public, anon, authenticated;
