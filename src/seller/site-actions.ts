import { parseHoldResponse, parseQuoteResponse } from "../shared/contracts.js";

interface ActionRegistrar {
  register(definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    effect: "read" | "write" | "irreversible";
    availability: "local-only" | "bridge" | "top-level";
    callerOrigins: string[];
    slyData?: { reads?: string[]; writes?: string[] };
    execute(
      args: Record<string, unknown>,
      context: { requestId: string; callerOrigin: string; slyData: Record<string, unknown> },
    ): Promise<Record<string, unknown>>;
  }): void;
}

export function registerActions(actions: ActionRegistrar): void {
  actions.register({
    name: "quote",
    description: "Request a live simulated quote using only the 6-field RFQ allowlist.",
    effect: "read",
    availability: "bridge",
    callerOrigins: ["*"],
    slyData: { reads: ["session_id"] },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "rfq_id",
        "material_code",
        "qty_kg",
        "delivery_deadline",
        "delivery_zone",
        "required_qc",
      ],
      properties: {
        rfq_id: { type: "string", minLength: 1 },
        material_code: { type: "string", minLength: 1 },
        qty_kg: { type: "number", minimum: 0.01 },
        delivery_deadline: { type: "string", minLength: 10 },
        delivery_zone: { type: "string", minLength: 1 },
        required_qc: {
          type: "object",
          additionalProperties: false,
          required: ["grade", "standard", "coa_required"],
          properties: {
            grade: { type: "string", minLength: 1 },
            standard: { type: "string", minLength: 1 },
            coa_required: { type: "boolean" },
          },
        },
      },
    },
    async execute(args, context) {
      const sessionId = typeof context.slyData.session_id === "string" ? context.slyData.session_id : "default";
      const res = await fetch(`/api/actions/quote?session=${encodeURIComponent(sessionId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const body: unknown = await res.json();
      if (!res.ok) {
        return { ok: false, status: res.status, error: body };
      }
      const quote = parseQuoteResponse(body);
      return { ok: true, quote };
    },
  });

  actions.register({
    name: "hold",
    description: "Reserve stock for a quoted offer after explicit user approval.",
    effect: "irreversible",
    availability: "top-level",
    callerOrigins: ["*"],
    slyData: { reads: ["session_id"], writes: ["hold_token"] },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["quote_id", "qty_kg", "requested_ttl_seconds", "idempotency_key"],
      properties: {
        quote_id: { type: "string", minLength: 1 },
        qty_kg: { type: "number", minimum: 0.01 },
        requested_ttl_seconds: { type: "integer", minimum: 1, maximum: 300 },
        idempotency_key: { type: "string", minLength: 1 },
      },
    },
    async execute(args, context) {
      const sessionId = typeof context.slyData.session_id === "string" ? context.slyData.session_id : "default";
      const res = await fetch(`/api/actions/hold?session=${encodeURIComponent(sessionId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      const body: unknown = await res.json();
      if (!res.ok) {
        return { ok: false, status: res.status, error: body };
      }
      const hold = parseHoldResponse(body);
      // Put hold_token in sly_data so it never enters LLM messages or transcripts.
      return {
        ok: true,
        hold_id: hold.hold_id,
        issued_at: hold.issued_at,
        expires_at: hold.expires_at,
        locked_qty_kg: hold.locked_qty_kg,
        unit_price_vnd: hold.unit_price_vnd,
        total_vnd: hold.total_vnd,
        eta: hold.eta,
        lot_no: hold.lot_no,
        coa: hold.coa,
        state: hold.state,
        sly_data: { hold_token: hold.hold_token },
      };
    },
  });
}
