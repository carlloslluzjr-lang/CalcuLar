// Adaptadores bancários oficiais (BB v2, Inter v3 mTLS, Itaú Bolecode mTLS, Asaas v3, Sandbox Simulado).
// TODAS as credenciais, chaves e certificados são lidos exclusivamente de Deno.env via secret_ref.

import {
  BankBoletoAdapter,
  BankIntegrationConfig,
  BankProviderCode,
  BoletoAdapterResult,
  BoletoIssueRequest,
  WebhookNormalizedEvent,
  isoToBrDateDot,
  normalizeSecretPrefix,
  onlyDigits,
} from "./types.ts";

// ============================================================================
// 1. BANCO DO BRASIL — API Cobranças v2 (Sandbox e Produção)
// Docs confirmadas: OAuth2 client_credentials + query ?gw-dev-app-key=...
// ============================================================================
export const bbAdapter: BankBoletoAdapter = {
  provider: "bb",
  supportsApi: true,
  supportsPixHybrid: true,

  async issueBoleto(cfg, req): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("bb", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const appKey = Deno.env.get(`${prefix}_APP_KEY`) ?? "";
    if (!clientId || !clientSecret || !appKey) {
      throw new Error(`Credenciais do Banco do Brasil não configuradas nos Secrets (${prefix}_CLIENT_ID / _CLIENT_SECRET / _APP_KEY).`);
    }

    const oauthUrl = cfg.environment === "production"
      ? "https://oauth.bb.com.br/oauth/token"
      : "https://oauth.sandbox.bb.com.br/oauth/token";
    const apiBase = cfg.environment === "production"
      ? "https://api.bb.com.br/cobrancas/v2"
      : "https://api.sandbox.bb.com.br/cobrancas/v2";

    const basic = btoa(`${clientId}:${clientSecret}`);
    const tokRes = await fetch(oauthUrl, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials&scope=cobrancas.boletos-info cobrancas.boletos-requisicao",
    });
    const tokData = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tokData?.access_token) {
      throw new Error(`Falha OAuth2 Banco do Brasil (HTTP ${tokRes.status}).`);
    }

    const docDigits = onlyDigits(req.payer.document);
    const body: Record<string, unknown> = {
      numeroConvenio: Number(cfg.convenio || 0),
      numeroCarteira: Number(cfg.carteira || 17),
      numeroVariacaoCarteira: Number(cfg.variacao || 35),
      codigoModalidade: 1,
      dataEmissao: isoToBrDateDot(new Date().toISOString().slice(0, 10)),
      dataVencimento: isoToBrDateDot(req.dueDate),
      valorOriginal: Number(req.amount.toFixed(2)),
      numeroTituloBeneficiario: req.seuNumero.slice(0, 15),
      numeroTituloCliente: req.nossoNumero,
      indicadorPix: cfg.pix_hybrid_enabled ? "S" : "N",
      pagador: {
        tipoInscricao: docDigits.length > 11 ? 2 : 1,
        numeroInscricao: docDigits,
        nome: req.payer.name.slice(0, 60),
        endereco: (req.payer.address || "Nao informado").slice(0, 60),
        cep: Number(onlyDigits(req.payer.zipCode || "01001000") || 1001000),
        cidade: (req.payer.city || "Sao Paulo").slice(0, 30),
        uf: (req.payer.state || "SP").slice(0, 2).toUpperCase(),
      },
    };
    if (req.finePct > 0) body.multa = { tipo: 2, porcentagem: req.finePct };
    if (req.interestMonthPct > 0) body.jurosMora = { tipo: 2, porcentagem: req.interestMonthPct };

    const res = await fetch(`${apiBase}/boletos?gw-dev-app-key=${encodeURIComponent(appKey)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokData.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Banco do Brasil rejeitou boleto (HTTP ${res.status}): ${data?.erros?.[0]?.mensagem || data?.message || "Erro na API"}`);
    }

    return {
      externalId: String(data.numero || req.nossoNumero),
      nossoNumero: String(data.numero || req.nossoNumero),
      status: "registrado",
      digitableLine: data.linhaDigitavel || null,
      barcode: data.codigoBarraNumerico || null,
      pixEmv: data.qrCode?.emv || null,
      httpStatus: res.status,
      summary: "Boleto registrado via API Banco do Brasil v2",
      sanitizedMeta: { convenio: cfg.convenio, pix: Boolean(data.qrCode?.emv) },
    };
  },

  async queryBoleto(cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("bb", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const appKey = Deno.env.get(`${prefix}_APP_KEY`) ?? "";
    if (!clientId || !clientSecret || !appKey) {
      throw new Error(`Credenciais BB ausentes (${prefix}).`);
    }
    const oauthUrl = cfg.environment === "production" ? "https://oauth.bb.com.br/oauth/token" : "https://oauth.sandbox.bb.com.br/oauth/token";
    const apiBase = cfg.environment === "production" ? "https://api.bb.com.br/cobrancas/v2" : "https://api.sandbox.bb.com.br/cobrancas/v2";
    const tokRes = await fetch(oauthUrl, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials&scope=cobrancas.boletos-info",
    });
    const tok = await tokRes.json().catch(() => ({}));
    const res = await fetch(`${apiBase}/boletos/${encodeURIComponent(externalId || nossoNumero)}?gw-dev-app-key=${encodeURIComponent(appKey)}&numeroConvenio=${encodeURIComponent(cfg.convenio || "")}`, {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Consulta BB falhou (HTTP ${res.status}).`);
    const estado = Number(data.codigoEstadoTituloCobranca || 0);
    const status = estado === 6 ? "pago" : estado === 7 ? "baixado" : "registrado";
    return {
      externalId: externalId || nossoNumero,
      nossoNumero,
      status,
      paidAmount: estado === 6 ? Number(data.valorPagoSacado || 0) : null,
      httpStatus: res.status,
      summary: `Consulta BB v2 (estado=${estado})`,
    };
  },

  async cancelBoleto(cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("bb", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const appKey = Deno.env.get(`${prefix}_APP_KEY`) ?? "";
    if (!clientId || !clientSecret || !appKey) throw new Error(`Credenciais BB ausentes (${prefix}).`);
    const oauthUrl = cfg.environment === "production" ? "https://oauth.bb.com.br/oauth/token" : "https://oauth.sandbox.bb.com.br/oauth/token";
    const apiBase = cfg.environment === "production" ? "https://api.bb.com.br/cobrancas/v2" : "https://api.sandbox.bb.com.br/cobrancas/v2";
    const tokRes = await fetch(oauthUrl, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials&scope=cobrancas.boletos-requisicao",
    });
    const tok = await tokRes.json().catch(() => ({}));
    const res = await fetch(`${apiBase}/boletos/${encodeURIComponent(externalId || nossoNumero)}/baixar?gw-dev-app-key=${encodeURIComponent(appKey)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ numeroConvenio: Number(cfg.convenio || 0) }),
    });
    if (!res.ok) throw new Error(`Baixa BB falhou (HTTP ${res.status}).`);
    return { externalId: externalId || nossoNumero, nossoNumero, status: "baixado", httpStatus: res.status, summary: "Baixa solicitada no Banco do Brasil v2" };
  },
};

// ============================================================================
// 2. BANCO INTER — API Cobrança v3 (Boleto com Pix + mTLS obrigatório)
// Docs confirmadas: cdpj-sandbox.partners.uatinter.co / cdpj.partners.bancointer.com.br
// ============================================================================
export const interAdapter: BankBoletoAdapter = {
  provider: "inter",
  supportsApi: true,
  supportsPixHybrid: true,

  async issueBoleto(cfg, req): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("inter", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const cert = Deno.env.get(`${prefix}_MTLS_CERT_PEM`) ?? "";
    const key = Deno.env.get(`${prefix}_MTLS_KEY_PEM`) ?? "";
    const conta = Deno.env.get(`${prefix}_CONTA_CORRENTE`) ?? "";
    if (!clientId || !clientSecret || !cert || !key) {
      throw new Error(`Credenciais/mTLS do Banco Inter não configuradas nos Secrets (${prefix}_CLIENT_ID / _CLIENT_SECRET / _MTLS_CERT_PEM / _MTLS_KEY_PEM).`);
    }

    const base = cfg.environment === "production"
      ? "https://cdpj.partners.bancointer.com.br"
      : "https://cdpj-sandbox.partners.uatinter.co";

    const httpClient = Deno.createHttpClient({ cert, key });
    try {
      const tokRes = await fetch(`${base}/oauth/v2/token`, {
        client: httpClient,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          scope: "boleto-cobranca.write boleto-cobranca.read",
          grant_type: "client_credentials",
        }),
      } as RequestInit);
      const tok = await tokRes.json().catch(() => ({}));
      if (!tokRes.ok || !tok?.access_token) throw new Error(`OAuth2 Banco Inter falhou (HTTP ${tokRes.status}).`);

      const docDigits = onlyDigits(req.payer.document);
      const cobBody: Record<string, unknown> = {
        seuNumero: req.seuNumero.slice(0, 15),
        valorNominal: Number(req.amount.toFixed(2)),
        dataVencimento: req.dueDate,
        numDiasAgenda: 30,
        pagador: {
          cpfCnpj: docDigits,
          tipoPessoa: docDigits.length > 11 ? "JURIDICA" : "FISICA",
          nome: req.payer.name.slice(0, 100),
          endereco: (req.payer.address || "Nao informado").slice(0, 100),
          cidade: (req.payer.city || "Sao Paulo").slice(0, 60),
          uf: (req.payer.state || "SP").slice(0, 2).toUpperCase(),
          cep: onlyDigits(req.payer.zipCode || "01001000").padStart(8, "0").slice(0, 8),
        },
        formasRecebimento: cfg.pix_hybrid_enabled ? ["BOLETO", "PIX"] : ["BOLETO"],
      };
      if (req.finePct > 0) cobBody.multa = { codigo: "PERCENTUAL", taxa: req.finePct };
      if (req.interestMonthPct > 0) cobBody.mora = { codigo: "TAXAMENSAL", taxa: req.interestMonthPct };

      const reqHeaders: Record<string, string> = {
        Authorization: `Bearer ${tok.access_token}`,
        "Content-Type": "application/json",
      };
      if (conta) reqHeaders["x-conta-corrente"] = conta;

      const res = await fetch(`${base}/cobranca/v3/cobrancas`, {
        client: httpClient,
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(cobBody),
      } as RequestInit);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Banco Inter v3 rejeitou cobrança (HTTP ${res.status}): ${data?.detail || data?.title || "Erro"}`);

      return {
        externalId: String(data.codigoSolicitacao || req.nossoNumero),
        nossoNumero: req.nossoNumero,
        status: "emitido", // Inter v3 é assíncrono; retorna codigoSolicitacao e confirma via webhook/consulta
        httpStatus: res.status,
        summary: "Cobrança enviada ao Banco Inter v3 (processamento assíncrono com Pix híbrido)",
        sanitizedMeta: { codigoSolicitacao: data.codigoSolicitacao },
      };
    } finally {
      httpClient.close();
    }
  },

  async queryBoleto(cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("inter", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const cert = Deno.env.get(`${prefix}_MTLS_CERT_PEM`) ?? "";
    const key = Deno.env.get(`${prefix}_MTLS_KEY_PEM`) ?? "";
    if (!clientId || !clientSecret || !cert || !key) throw new Error(`Credenciais/mTLS Inter ausentes (${prefix}).`);
    const base = cfg.environment === "production" ? "https://cdpj.partners.bancointer.com.br" : "https://cdpj-sandbox.partners.uatinter.co";
    const httpClient = Deno.createHttpClient({ cert, key });
    try {
      const tokRes = await fetch(`${base}/oauth/v2/token`, {
        client: httpClient,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, scope: "boleto-cobranca.read", grant_type: "client_credentials" }),
      } as RequestInit);
      const tok = await tokRes.json().catch(() => ({}));
      const res = await fetch(`${base}/cobranca/v3/cobrancas/${encodeURIComponent(externalId)}`, {
        client: httpClient,
        headers: { Authorization: `Bearer ${tok.access_token}` },
      } as RequestInit);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Consulta Inter v3 falhou (HTTP ${res.status}).`);
      const sit = String(data?.cobranca?.situacao || "");
      const status = sit === "RECEBIDO" ? "pago" : sit === "CANCELADO" ? "cancelado" : sit === "ATRASADO" ? "vencido" : "registrado";
      return {
        externalId,
        nossoNumero: String(data?.boleto?.nossoNumero || nossoNumero),
        status,
        digitableLine: data?.boleto?.linhaDigitavel || null,
        barcode: data?.boleto?.codigoBarras || null,
        pixEmv: data?.pix?.pixCopiaECola || null,
        paidAmount: sit === "RECEBIDO" ? Number(data?.cobranca?.valorTotalRecebido || 0) : null,
        httpStatus: res.status,
        summary: `Consulta Inter v3 (situacao=${sit})`,
      };
    } finally {
      httpClient.close();
    }
  },

  async cancelBoleto(cfg, externalId, nossoNumero, reason = "Cancelamento solicitado"): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("inter", cfg.secret_ref);
    const clientId = Deno.env.get(`${prefix}_CLIENT_ID`) ?? "";
    const clientSecret = Deno.env.get(`${prefix}_CLIENT_SECRET`) ?? "";
    const cert = Deno.env.get(`${prefix}_MTLS_CERT_PEM`) ?? "";
    const key = Deno.env.get(`${prefix}_MTLS_KEY_PEM`) ?? "";
    if (!clientId || !clientSecret || !cert || !key) throw new Error(`Credenciais/mTLS Inter ausentes (${prefix}).`);
    const base = cfg.environment === "production" ? "https://cdpj.partners.bancointer.com.br" : "https://cdpj-sandbox.partners.uatinter.co";
    const httpClient = Deno.createHttpClient({ cert, key });
    try {
      const tokRes = await fetch(`${base}/oauth/v2/token`, {
        client: httpClient,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, scope: "boleto-cobranca.write", grant_type: "client_credentials" }),
      } as RequestInit);
      const tok = await tokRes.json().catch(() => ({}));
      const res = await fetch(`${base}/cobranca/v3/cobrancas/${encodeURIComponent(externalId)}/cancelar`, {
        client: httpClient,
        method: "POST",
        headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ motivoCancelamento: reason.slice(0, 50) }),
      } as RequestInit);
      if (!res.ok) throw new Error(`Cancelamento Inter v3 falhou (HTTP ${res.status}).`);
      return { externalId, nossoNumero, status: "cancelado", httpStatus: res.status, summary: "Cobrança cancelada no Banco Inter v3" };
    } finally {
      httpClient.close();
    }
  },
};

// ============================================================================
// 3. ASAAS — API v3 (Boleto + Pix QRCode + Webhook token)
// Docs confirmadas: https://api-sandbox.asaas.com/v3 / https://api.asaas.com/v3
// ============================================================================
export const asaasAdapter: BankBoletoAdapter = {
  provider: "asaas",
  supportsApi: true,
  supportsPixHybrid: true,

  async issueBoleto(cfg, req): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("asaas", cfg.secret_ref);
    const apiKey = Deno.env.get(`${prefix}_API_KEY`) ?? "";
    if (!apiKey) throw new Error(`API Key Asaas não configurada nos Secrets (${prefix}_API_KEY).`);
    const base = cfg.environment === "production" ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3";
    const hdrs = { "Content-Type": "application/json", access_token: apiKey, "User-Agent": "CalcuLar-Finance/1.0" };

    // 1. Garante cliente no Asaas pelo CPF/CNPJ
    const doc = onlyDigits(req.payer.document);
    let customerId = "";
    if (doc) {
      const findRes = await fetch(`${base}/customers?cpfCnpj=${encodeURIComponent(doc)}`, { headers: hdrs });
      const findData = await findRes.json().catch(() => ({}));
      customerId = findData?.data?.[0]?.id || "";
    }
    if (!customerId) {
      const custRes = await fetch(`${base}/customers`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          name: req.payer.name,
          cpfCnpj: doc || undefined,
          email: req.payer.email || undefined,
          mobilePhone: onlyDigits(req.payer.phone) || undefined,
        }),
      });
      const custData = await custRes.json().catch(() => ({}));
      if (!custRes.ok || !custData?.id) throw new Error(`Falha ao cadastrar pagador no Asaas (HTTP ${custRes.status}).`);
      customerId = custData.id;
    }

    // 2. Cria cobrança BOLETO
    const payRes = await fetch(`${base}/payments`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        customer: customerId,
        billingType: "BOLETO",
        dueDate: req.dueDate,
        value: Number(req.amount.toFixed(2)),
        description: req.instructions || `Parcela ${req.seuNumero}`,
        externalReference: req.seuNumero,
        fine: req.finePct > 0 ? { value: req.finePct, type: "PERCENTAGE" } : undefined,
        interest: req.interestMonthPct > 0 ? { value: req.interestMonthPct } : undefined,
        discount: req.discountAmount > 0 ? { value: req.discountAmount, type: "FIXED" } : undefined,
      }),
    });
    const payData = await payRes.json().catch(() => ({}));
    if (!payRes.ok || !payData?.id) {
      throw new Error(`Asaas rejeitou cobrança (HTTP ${payRes.status}): ${payData?.errors?.[0]?.description || "Erro"}`);
    }

    // 3. Busca linha digitável e Pix QRCode (quando disponível)
    let digitableLine: string | null = null;
    let barcode: string | null = null;
    let pixEmv: string | null = null;
    try {
      const idfRes = await fetch(`${base}/payments/${payData.id}/identificationField`, { headers: hdrs });
      if (idfRes.ok) {
        const idf = await idfRes.json();
        digitableLine = idf?.identificationField || null;
        barcode = idf?.barCode || null;
      }
    } catch {}
    if (cfg.pix_hybrid_enabled) {
      try {
        const pxRes = await fetch(`${base}/payments/${payData.id}/pixQrCode`, { headers: hdrs });
        if (pxRes.ok) {
          const px = await pxRes.json();
          pixEmv = px?.payload || null;
        }
      } catch {}
    }

    return {
      externalId: payData.id,
      nossoNumero: String(payData.nossoNumero || req.nossoNumero),
      status: "registrado",
      digitableLine,
      barcode,
      pixEmv,
      pdfUrl: payData.bankSlipUrl || payData.invoiceUrl || null,
      httpStatus: payRes.status,
      summary: "Boleto registrado via Asaas API v3",
      sanitizedMeta: { billingType: payData.billingType, hasPix: Boolean(pixEmv) },
    };
  },

  async queryBoleto(cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("asaas", cfg.secret_ref);
    const apiKey = Deno.env.get(`${prefix}_API_KEY`) ?? "";
    if (!apiKey) throw new Error(`API Key Asaas ausente (${prefix}_API_KEY).`);
    const base = cfg.environment === "production" ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3";
    const res = await fetch(`${base}/payments/${encodeURIComponent(externalId)}`, {
      headers: { access_token: apiKey, "User-Agent": "CalcuLar-Finance/1.0" },
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Consulta Asaas falhou (HTTP ${res.status}).`);
    const stMap: Record<string, BoletoAdapterResult["status"]> = {
      RECEIVED: "pago",
      CONFIRMED: "pago",
      RECEIVED_IN_CASH: "pago",
      OVERDUE: "vencido",
      REFUNDED: "baixado",
    };
    return {
      externalId,
      nossoNumero: String(d.nossoNumero || nossoNumero),
      status: stMap[d.status] || "registrado",
      paidAt: d.paymentDate || d.confirmedDate || null,
      paidAmount: ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"].includes(d.status) ? Number(d.value || 0) : null,
      pdfUrl: d.bankSlipUrl || null,
      httpStatus: res.status,
      summary: `Consulta Asaas v3 (status=${d.status})`,
    };
  },

  async cancelBoleto(cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("asaas", cfg.secret_ref);
    const apiKey = Deno.env.get(`${prefix}_API_KEY`) ?? "";
    if (!apiKey) throw new Error(`API Key Asaas ausente (${prefix}_API_KEY).`);
    const base = cfg.environment === "production" ? "https://api.asaas.com/v3" : "https://api-sandbox.asaas.com/v3";
    const res = await fetch(`${base}/payments/${encodeURIComponent(externalId)}`, {
      method: "DELETE",
      headers: { access_token: apiKey, "User-Agent": "CalcuLar-Finance/1.0" },
    });
    if (!res.ok) throw new Error(`Cancelamento Asaas falhou (HTTP ${res.status}).`);
    return { externalId, nossoNumero, status: "cancelado", httpStatus: res.status, summary: "Cobrança removida no Asaas v3" };
  },

  async parseAndVerifyWebhook(req, rawBody, secretRef): Promise<WebhookNormalizedEvent> {
    const prefix = normalizeSecretPrefix("asaas", secretRef);
    const expectedToken = Deno.env.get(`${prefix}_WEBHOOK_TOKEN`) ?? "";
    const incoming = req.headers.get("asaas-access-token") ?? "";
    if (!expectedToken || incoming !== expectedToken) {
      return { valid: false, eventType: "webhook", idempotencyKey: `invalid:${Date.now()}`, summary: "Assinatura Asaas inválida", sanitizedPayload: {} };
    }
    const body = JSON.parse(rawBody || "{}");
    const ev = String(body?.event || "");
    const pay = body?.payment || {};
    const typeMap: Record<string, WebhookNormalizedEvent["eventType"]> = {
      PAYMENT_RECEIVED: "paid",
      PAYMENT_CONFIRMED: "paid",
      PAYMENT_OVERDUE: "overdue",
      PAYMENT_DELETED: "cancel",
    };
    return {
      valid: true,
      externalId: String(pay.id || ""),
      nossoNumero: String(pay.nossoNumero || ""),
      eventType: typeMap[ev] || "webhook",
      idempotencyKey: `asaas:${body.id || `${ev}:${pay.id}`}`,
      paidDate: pay.paymentDate || pay.confirmedDate || null,
      paidAmount: pay.value ? Number(pay.value) : null,
      feeAmount: pay.value && pay.netValue ? Math.max(0, Number(pay.value) - Number(pay.netValue)) : 0,
      summary: `Webhook Asaas: ${ev}`,
      sanitizedPayload: { event: ev, payment_id: pay.id, status: pay.status },
    };
  },
};

// ============================================================================
// 4. ITAÚ — API Cobrança / Bolecode (mTLS + OAuth2)
// Pendência documentada: URLs exatas de gateway/sandbox são provisionadas por
// aplicativo no Portal Itaú for Developers e lidas de Secrets dedicados.
// ============================================================================
export const itauAdapter: BankBoletoAdapter = {
  provider: "itau",
  supportsApi: true,
  supportsPixHybrid: true,

  async issueBoleto(cfg, _req): Promise<BoletoAdapterResult> {
    const prefix = normalizeSecretPrefix("itau", cfg.secret_ref);
    const tokenUrl = Deno.env.get(`${prefix}_TOKEN_URL`) ?? "";
    const apiBase = Deno.env.get(`${prefix}_API_BASE_URL`) ?? "";
    const cert = Deno.env.get(`${prefix}_MTLS_CERT_PEM`) ?? "";
    const key = Deno.env.get(`${prefix}_MTLS_KEY_PEM`) ?? "";
    if (!tokenUrl || !apiBase || !cert || !key) {
      throw new Error(
        `Integração Itaú Bolecode requer credenciais mTLS e URLs provisionadas no Portal Itaú for Developers (${prefix}_TOKEN_URL, _API_BASE_URL, _MTLS_CERT_PEM, _MTLS_KEY_PEM). Para operar imediatamente sem API, utilize o adaptador CNAB 240/400.`
      );
    }
    throw new Error("Conector Itaú Bolecode pronto para homologação mTLS — complete o mapeamento de campos específicos após provisionamento do contrato no Portal Itaú for Developers.");
  },

  async queryBoleto(_cfg, _ext, _nn): Promise<BoletoAdapterResult> {
    throw new Error("Consulta Itaú Bolecode pendente de homologação mTLS no Portal Itaú for Developers.");
  },

  async cancelBoleto(_cfg, _ext, _nn): Promise<BoletoAdapterResult> {
    throw new Error("Baixa Itaú Bolecode pendente de homologação mTLS no Portal Itaú for Developers.");
  },
};

// ============================================================================
// 5. SANDBOX SIMULADO (SEGURO — NUNCA EMITE BOLETO REAL)
// ============================================================================
export const sandboxSimAdapter: BankBoletoAdapter = {
  provider: "sandbox_sim",
  supportsApi: true,
  supportsPixHybrid: true,

  async issueBoleto(cfg, req): Promise<BoletoAdapterResult> {
    const nn = req.nossoNumero.replace(/\D/g, "").padStart(11, "0").slice(-11);
    const amtStr = String(Math.round(req.amount * 100)).padStart(10, "0");
    const barcode = `001999999${amtStr}000000${nn}17`.slice(0, 44);
    const line = `00190.00009 0${nn.slice(0, 4)}.${nn.slice(4, 10)} 00000.000175 9 ${amtStr}`;
    const pixEmv = cfg.pix_hybrid_enabled
      ? `00020126580014br.gov.bcb.pix0136sandbox-calcular-${nn}52040000530398654${String(req.amount.toFixed(2)).length.toString().padStart(2, "0")}${req.amount.toFixed(2)}5802BR5915CALCULAR SANDBX6009SAO PAULO62070503***6304ABCD`
      : null;

    return {
      externalId: `sbx_${Date.now()}_${nn}`,
      nossoNumero: nn,
      status: "registrado",
      digitableLine: line,
      barcode,
      pixEmv,
      httpStatus: 201,
      summary: "Boleto emitido em ambiente SANDBOX SIMULADO (sem cobrança real)",
      sanitizedMeta: { sandbox: true, pixHybrid: Boolean(pixEmv) },
    };
  },

  async queryBoleto(_cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    return { externalId, nossoNumero, status: "registrado", httpStatus: 200, summary: "Consulta Sandbox: título registrado em aberto" };
  },

  async cancelBoleto(_cfg, externalId, nossoNumero): Promise<BoletoAdapterResult> {
    return { externalId, nossoNumero, status: "baixado", httpStatus: 200, summary: "Baixa confirmada em ambiente Sandbox" };
  },
};

export function getBankAdapter(provider: BankProviderCode): BankBoletoAdapter | null {
  const map: Partial<Record<BankProviderCode, BankBoletoAdapter>> = {
    bb: bbAdapter,
    inter: interAdapter,
    itau: itauAdapter,
    asaas: asaasAdapter,
    sandbox_sim: sandboxSimAdapter,
  };
  return map[provider] || null;
}
