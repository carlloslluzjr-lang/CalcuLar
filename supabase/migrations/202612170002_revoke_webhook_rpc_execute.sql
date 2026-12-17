-- Hardening de segurança: revoga EXECUTE direto de public/anon/authenticated
-- no RPC interno de baixa de webhook bancário (chamado apenas por Edge Functions via service_role).

revoke all on function public.process_boleto_webhook_event(
  uuid, uuid, text, text, text, date, numeric, numeric, text, jsonb
) from public, anon, authenticated;
