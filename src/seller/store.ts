import { randomBytes } from "node:crypto";
import {
  formatIsoVietnam,
  getVietnamDateString,
  parseConfirmRequest,
  parseHoldRequest,
  parseReleaseRequest,
  parseRfqPayload,
  toVietnamTimestamp,
  type ConfirmResponse,
  type HoldResponse,
  type HoldState,
  type QuoteResponse,
  type ReleaseResponse,
  type SellerHoldSummary,
  type SellerRoleData,
  type SellerSessionSnapshot,
  type StatusResponse,
} from "../shared/contracts.js";

export class SellerError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

interface InternalHoldRecord {
  hold_id: string;
  hold_token: string;
  session_id: string;
  seller_id: string;
  quote_id: string;
  hold_request_id: string;
  issued_at: string;
  expires_at: string;
  expires_at_ms: number;
  locked_qty_kg: number;
  unit_price_vnd: number;
  total_vnd: number;
  eta: string;
  lot_no: string;
  coa: QuoteResponse["coa"];
  state: HoldState;
  po_number?: string;
  slot_restored: boolean;
  error_code?: string;
}

interface IdempotencyEntry {
  payloadSignature: string;
  response: HoldResponse | ConfirmResponse | ReleaseResponse;
}

interface SellerSessionState {
  session_id: string;
  available_kg: number;
  unitPriceVnd: number;
  moqKg: number;
  etaHhmm: string;
  quoteSeq: number;
  holdSeq: number;
  poSeq: number;
  quotes: Map<string, QuoteResponse>;
  holds: Map<string, InternalHoldRecord>;
  holdsByRequestId: Map<string, string>;
  idempotency: Map<string, IdempotencyEntry>;
  coaFailOnConfirm: boolean;
  dropNextHoldResponse: boolean;
  dropNextConfirmResponse: boolean;
  dropNextReleaseResponse: boolean;
  offlineMode: boolean;
  activity: string[];
  disruptionLog: Array<{ time: string; event: string }>;
}

const RAW_DESCRIPTION_BY_SELLER: Record<string, string> = {
  A: "Bot mi banh mi so 13 (Grade A1) - dong bao 20kg, giao chuyen chieu Q7",
  B: "Bread Flour A1 ISO-22000 - wholesale pallet MOQ 50kg (morning slot)",
  C: "Bột mì làm bánh mì loại A1 chuẩn ISO-22000 · quy cách bao 20kg · kèm COA lô mới",
};

export class SellerStore {
  private readonly config: SellerRoleData;
  private readonly origin: string;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SellerSessionState>();

  constructor(config: SellerRoleData, origin: string, clock: () => number = () => Date.now()) {
    this.config = config;
    this.origin = origin;
    this.now = clock;
  }

  private shouldPresetCoaFail(sessionId: string): boolean {
    if (this.config.seller_id !== "C") {
      return false;
    }
    if (/^demo-2(\b|-|$)/i.test(sessionId)) {
      return true;
    }
    const configured = process.env.COA_FAIL_SESSIONS ?? "";
    if (configured.trim().length === 0) {
      return false;
    }
    return configured
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .includes(sessionId);
  }

  private createInitialSession(clean: string): SellerSessionState {
    const presetCoa = this.shouldPresetCoaFail(clean);
    const log: Array<{ time: string; event: string }> = [];
    if (presetCoa) {
      log.push({
        time: formatIsoVietnam(this.now()).slice(11, 19),
        event: "Preset: coa_fail_on_confirm=true",
      });
    }
    return {
      session_id: clean,
      available_kg: this.config.initial_available_kg,
      unitPriceVnd: this.config.unit_price_vnd,
      moqKg: this.config.moq_kg,
      etaHhmm: this.config.eta,
      quoteSeq: 0,
      holdSeq: 0,
      poSeq: 0,
      quotes: new Map(),
      holds: new Map(),
      holdsByRequestId: new Map(),
      idempotency: new Map(),
      coaFailOnConfirm: presetCoa,
      dropNextHoldResponse: false,
      dropNextConfirmResponse: false,
      dropNextReleaseResponse: false,
      offlineMode: false,
      activity: [],
      disruptionLog: log,
    };
  }

  private record(session: SellerSessionState, action: string): void {
    session.activity.unshift(formatIsoVietnam(this.now()).slice(11,19) + "   " + action);
    if (session.activity.length > 40) session.activity.pop();
  }

  getActivity(id: string): readonly string[] {
    return this.getOrCreateSession(id).activity;
  }

  private getOrCreateSession(sessionId: string): SellerSessionState {
    const clean = sessionId.trim() || "default";
    let session = this.sessions.get(clean);
    if (!session) {
      session = this.createInitialSession(clean);
      this.sessions.set(clean, session);
    }
    return session;
  }

  resetSession(sessionId: string): SellerSessionSnapshot {
    const clean = sessionId.trim() || "default";
    this.sessions.delete(clean);
    return this.getStatusSnapshot(clean);
  }

  // Runs synchronously before EVERY read or write operation so expiry is always accurate.
  private expireDueHolds(session: SellerSessionState, nowMs: number): void {
    for (const hold of session.holds.values()) {
      if (hold.state === "HOLD" && nowMs >= hold.expires_at_ms) {
        hold.state = "EXPIRED";
        this.record(session, "EXPIRED · " + hold.hold_id);
        if (!hold.slot_restored) {
          session.available_kg += hold.locked_qty_kg;
          hold.slot_restored = true;
        }
      }
    }
  }

  private cloneHoldResponse(hold: InternalHoldRecord, availableKg: number): HoldResponse {
    return {
      hold_id: hold.hold_id,
      hold_token: hold.hold_token,
      seller_id: hold.seller_id,
      quote_id: hold.quote_id,
      issued_at: hold.issued_at,
      expires_at: hold.expires_at,
      locked_qty_kg: hold.locked_qty_kg,
      unit_price_vnd: hold.unit_price_vnd,
      total_vnd: hold.total_vnd,
      eta: hold.eta,
      lot_no: hold.lot_no,
      coa: { ...hold.coa },
      state: hold.state,
      available_kg: availableKg,
    };
  }

  configureSession(
    sessionId: string,
    opts: {
      available_kg?: number;
      unit_price_vnd?: number;
      moq_kg?: number;
      eta?: string;
      coa_fail_on_confirm?: boolean;
      drop_next_hold_response?: boolean;
      drop_next_confirm_response?: boolean;
      drop_next_release_response?: boolean;
      offline_mode?: boolean;
    },
  ): void {
    const session = this.getOrCreateSession(sessionId);
    const ts = formatIsoVietnam(this.now()).slice(11, 19);
    const changes: string[] = [];

    if (typeof opts.available_kg === "number" && Number.isFinite(opts.available_kg) && opts.available_kg >= 0) {
      session.available_kg = Math.floor(opts.available_kg);
      changes.push(`available_kg=${session.available_kg}`);
    }
    if (typeof opts.unit_price_vnd === "number" && Number.isFinite(opts.unit_price_vnd) && opts.unit_price_vnd > 0) {
      session.unitPriceVnd = Math.round(opts.unit_price_vnd);
      changes.push(`unit_price_vnd=${session.unitPriceVnd}`);
    }
    if (typeof opts.moq_kg === "number" && Number.isFinite(opts.moq_kg) && opts.moq_kg > 0) {
      session.moqKg = Math.round(opts.moq_kg);
      changes.push(`moq_kg=${session.moqKg}`);
    }
    if (typeof opts.eta === "string" && /^\d{2}:\d{2}$/.test(opts.eta.trim())) {
      session.etaHhmm = opts.eta.trim();
      changes.push(`eta=${session.etaHhmm}`);
    }
    if (typeof opts.coa_fail_on_confirm === "boolean") {
      session.coaFailOnConfirm = opts.coa_fail_on_confirm;
      changes.push(`coa_fail_on_confirm=${opts.coa_fail_on_confirm}`);
    }
    if (typeof opts.drop_next_hold_response === "boolean") {
      session.dropNextHoldResponse = opts.drop_next_hold_response;
      changes.push(`drop_next_hold_response=${opts.drop_next_hold_response}`);
    }
    if (typeof opts.drop_next_confirm_response === "boolean") {
      session.dropNextConfirmResponse = opts.drop_next_confirm_response;
      changes.push(`drop_next_confirm_response=${opts.drop_next_confirm_response}`);
    }
    if (typeof opts.drop_next_release_response === "boolean") {
      session.dropNextReleaseResponse = opts.drop_next_release_response;
      changes.push(`drop_next_release_response=${opts.drop_next_release_response}`);
    }
    if (typeof opts.offline_mode === "boolean") {
      session.offlineMode = opts.offline_mode;
      changes.push(`offline_mode=${opts.offline_mode}`);
    }

    if (changes.length > 0) {
      session.disruptionLog.unshift({ time: ts, event: changes.join(", ") });
      if (session.disruptionLog.length > 20) {
        session.disruptionLog.length = 20;
      }
    }
  }

  consumeDropNextHold(sessionId: string): boolean {
    const session = this.getOrCreateSession(sessionId);
    if (!session.dropNextHoldResponse) {
      return false;
    }
    session.dropNextHoldResponse = false;
    return true;
  }

  consumeDropNextConfirm(sessionId: string): boolean {
    const session = this.getOrCreateSession(sessionId);
    if (!session.dropNextConfirmResponse) {
      return false;
    }
    session.dropNextConfirmResponse = false;
    return true;
  }

  consumeDropNextRelease(sessionId: string): boolean {
    const session = this.getOrCreateSession(sessionId);
    if (!session.dropNextReleaseResponse) {
      return false;
    }
    session.dropNextReleaseResponse = false;
    return true;
  }

  getStatusSnapshot(sessionId: string): SellerSessionSnapshot {
    const session = this.getOrCreateSession(sessionId);
    this.expireDueHolds(session, this.now());

    const holds: SellerHoldSummary[] = [];
    for (const h of session.holds.values()) {
      const summary: SellerHoldSummary = {
        hold_id: h.hold_id,
        quote_id: h.quote_id,
        locked_qty_kg: h.locked_qty_kg,
        unit_price_vnd: h.unit_price_vnd,
        total_vnd: h.total_vnd,
        eta: h.eta,
        lot_no: h.lot_no,
        coa_status: h.coa.status,
        issued_at: h.issued_at,
        expires_at: h.expires_at,
        state: h.state,
        slot_restored: h.slot_restored,
      };
      if (h.po_number) summary.po_number = h.po_number;
      if (h.error_code) summary.error_code = h.error_code;
      holds.push(summary);
    }

    return {
      seller_id: this.config.seller_id,
      origin: this.origin,
      session_id: session.session_id,
      available_kg: session.available_kg,
      initial_available_kg: this.config.initial_available_kg,
      unit_price_vnd: session.unitPriceVnd,
      moq_kg: session.moqKg,
      eta: session.etaHhmm,
      coa_fail_on_confirm: session.coaFailOnConfirm,
      drop_next_hold_response: session.dropNextHoldResponse,
      drop_next_confirm_response: session.dropNextConfirmResponse,
      drop_next_release_response: session.dropNextReleaseResponse,
      offline_mode: session.offlineMode,
      disruption_log: [...session.disruptionLog],
      holds,
    };
  }

  quote(sessionId: string, rawRfq: unknown): QuoteResponse {
    const session = this.getOrCreateSession(sessionId);
    this.expireDueHolds(session, this.now());

    if (session.offlineMode) {
      throw new SellerError(
        "SELLER_OFFLINE",
        `Seller ${this.config.seller_id} is temporarily offline (simulated F03).`,
        503,
      );
    }

    let rfq;
    try {
      rfq = parseRfqPayload(rawRfq);
    } catch (err) {
      throw new SellerError("INVALID_RFQ", err instanceof Error ? err.message : String(err), 400);
    }

    const sessionDate = /^\d{4}-\d{2}-\d{2}/.test(rfq.delivery_deadline)
      ? rfq.delivery_deadline.slice(0, 10)
      : getVietnamDateString(new Date(this.now()));

    session.quoteSeq += 1;
    const quoteId = `Q-${this.config.seller_id}-${session.quoteSeq}`;
    const lotNo = `LOT-${this.config.seller_id}-2026A`;
    const quote: QuoteResponse = {
      quote_id: quoteId,
      seller_id: this.config.seller_id,
      material_code: this.config.material_code,
      raw_description:
        RAW_DESCRIPTION_BY_SELLER[this.config.seller_id] ?? `Bột mì ${this.config.material_code}`,
      raw_unit: "kg",
      available_kg: session.available_kg,
      moq_kg: session.moqKg,
      unit_price_vnd: session.unitPriceVnd,
      eta: toVietnamTimestamp(sessionDate, session.etaHhmm),
      zone: this.config.zone,
      grade: this.config.grade,
      standard: this.config.standard,
      lot_no: lotNo,
      coa: {
        cert_id: `COA-${this.config.seller_id}-001`,
        lot_no: lotNo,
        status: "VALID",
        expires_at: toVietnamTimestamp(sessionDate, "23:59"),
      },
    };

    session.quotes.set(quoteId, quote);
    this.record(session, "QUOTE · " + quoteId);
    return { ...quote, coa: { ...quote.coa } };
  }

  hold(sessionId: string, rawReq: unknown): HoldResponse {
    const session = this.getOrCreateSession(sessionId);
    const nowMs = this.now();
    this.expireDueHolds(session, nowMs);

    if (session.offlineMode) {
      throw new SellerError(
        "SELLER_OFFLINE",
        `Seller ${this.config.seller_id} is temporarily offline (simulated F03).`,
        503,
      );
    }

    let req;
    try {
      req = parseHoldRequest(rawReq);
    } catch (err) {
      throw new SellerError("INVALID_HOLD_REQUEST", err instanceof Error ? err.message : String(err), 400);
    }

    const idemKey = `hold:${req.idempotency_key}`;
    const payloadSignature = JSON.stringify({
      quote_id: req.quote_id,
      qty_kg: req.qty_kg,
      requested_ttl_seconds: req.requested_ttl_seconds,
    });
    const existing = session.idempotency.get(idemKey);
    if (existing) {
      if (existing.payloadSignature !== payloadSignature) {
        throw new SellerError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key reused with a different hold payload.",
          409,
        );
      }
      return { ...(existing.response as HoldResponse) };
    }

    const quote = session.quotes.get(req.quote_id);
    if (!quote) {
      throw new SellerError("QUOTE_NOT_FOUND", `Unknown quote_id: ${req.quote_id}`, 404);
    }
    if (req.qty_kg < quote.moq_kg) {
      throw new SellerError(
        "MOQ_VIOLATION",
        `Requested ${req.qty_kg} kg is below MOQ ${quote.moq_kg} kg.`,
        409,
      );
    }
    if (req.qty_kg > session.available_kg) {
      throw new SellerError(
        "INSUFFICIENT_STOCK",
        `Requested ${req.qty_kg} kg exceeds available ${session.available_kg} kg.`,
        409,
      );
    }

    // Synchronous atomic deduction on single Node.js event loop (no await).
    session.available_kg -= req.qty_kg;
    session.holdSeq += 1;

    const ttlSeconds = Math.min(Math.max(1, Math.floor(req.requested_ttl_seconds)), this.config.ttl_seconds);
    const expiresAtMs = nowMs + ttlSeconds * 1000;
    const holdId = `H-${this.config.seller_id}-${session.holdSeq}`;
    const holdToken = randomBytes(16).toString("hex");

    const record: InternalHoldRecord = {
      hold_id: holdId,
      hold_token: holdToken,
      session_id: session.session_id,
      seller_id: this.config.seller_id,
      quote_id: quote.quote_id,
      hold_request_id: req.idempotency_key,
      issued_at: formatIsoVietnam(nowMs),
      expires_at: formatIsoVietnam(expiresAtMs),
      expires_at_ms: expiresAtMs,
      locked_qty_kg: req.qty_kg,
      unit_price_vnd: quote.unit_price_vnd,
      total_vnd: req.qty_kg * quote.unit_price_vnd,
      eta: quote.eta,
      lot_no: quote.lot_no,
      coa: { ...quote.coa },
      state: "HOLD",
      slot_restored: false,
    };

    session.holds.set(holdId, record);
    this.record(session, "HOLD · " + holdId);
    session.holdsByRequestId.set(req.idempotency_key, holdId);

    const response = this.cloneHoldResponse(record, session.available_kg);
    session.idempotency.set(idemKey, { payloadSignature, response });
    return { ...response, coa: { ...response.coa } };
  }

  confirm(sessionId: string, rawReq: unknown): ConfirmResponse {
    const session = this.getOrCreateSession(sessionId);
    const nowMs = this.now();
    this.expireDueHolds(session, nowMs);

    let req;
    try {
      req = parseConfirmRequest(rawReq);
    } catch (err) {
      throw new SellerError(
        "INVALID_CONFIRM_REQUEST",
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    const idemKey = `confirm:${req.idempotency_key}`;
    const payloadSignature = JSON.stringify({
      hold_id: req.hold_id,
      hold_token: req.hold_token,
    });
    const existing = session.idempotency.get(idemKey);
    if (existing) {
      if (existing.payloadSignature !== payloadSignature) {
        throw new SellerError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key reused with a different confirm payload.",
          409,
        );
      }
      return { ...(existing.response as ConfirmResponse) };
    }

    const hold = session.holds.get(req.hold_id);
    if (!hold) {
      throw new SellerError("HOLD_NOT_FOUND", `Unknown hold_id: ${req.hold_id}`, 404);
    }
    if (hold.hold_token !== req.hold_token) {
      throw new SellerError("INVALID_HOLD_TOKEN", "Invalid hold token.", 403);
    }

    if (hold.state === "EXPIRED") {
      throw new SellerError("HOLD_EXPIRED", "Hold expired before confirmation.", 409);
    }
    if (hold.state === "ROLLED_BACK") {
      throw new SellerError("HOLD_ROLLED_BACK", "Hold has already been rolled back.", 409);
    }
    if (hold.state === "CONFIRMED") {
      const response: ConfirmResponse = {
        hold_id: hold.hold_id,
        state: "CONFIRMED",
        po_number: hold.po_number,
        slot_restored: false,
        available_kg: session.available_kg,
      };
      session.idempotency.set(idemKey, { payloadSignature, response });
      return { ...response };
    }

    // Re-check COA at confirm time (AC07). On failure, auto-rollback & restore stock once.
    if (session.coaFailOnConfirm || hold.coa.status !== "VALID") {
      hold.coa = { ...hold.coa, status: "INVALID" };
      hold.state = "ROLLED_BACK";
      this.record(session, "ROLLED_BACK · " + hold.hold_id);
      hold.error_code = "COA_INVALID_AT_CONFIRM";
      if (!hold.slot_restored) {
        session.available_kg += hold.locked_qty_kg;
        hold.slot_restored = true;
      }
      const response: ConfirmResponse = {
        hold_id: hold.hold_id,
        state: "ROLLED_BACK",
        error_code: "COA_INVALID_AT_CONFIRM",
        slot_restored: true,
        available_kg: session.available_kg,
      };
      session.idempotency.set(idemKey, { payloadSignature, response });
      return { ...response };
    }

    // Confirm: create exactly one PO and do NOT deduct stock a second time.
    session.poSeq += 1;
    hold.state = "CONFIRMED";
    this.record(session, "CONFIRMED · " + hold.hold_id);
    hold.po_number = `PO-${this.config.seller_id}-${String(session.poSeq).padStart(4, "0")}`;

    const response: ConfirmResponse = {
      hold_id: hold.hold_id,
      state: "CONFIRMED",
      po_number: hold.po_number,
      slot_restored: false,
      available_kg: session.available_kg,
    };
    session.idempotency.set(idemKey, { payloadSignature, response });
    return { ...response };
  }

  release(sessionId: string, rawReq: unknown): ReleaseResponse {
    const session = this.getOrCreateSession(sessionId);
    const nowMs = this.now();
    this.expireDueHolds(session, nowMs);

    let req;
    try {
      req = parseReleaseRequest(rawReq);
    } catch (err) {
      throw new SellerError(
        "INVALID_RELEASE_REQUEST",
        err instanceof Error ? err.message : String(err),
        400,
      );
    }

    const idemKey = `release:${req.idempotency_key}`;
    const payloadSignature = JSON.stringify({
      hold_id: req.hold_id,
      hold_token: req.hold_token,
    });
    const existing = session.idempotency.get(idemKey);
    if (existing) {
      if (existing.payloadSignature !== payloadSignature) {
        throw new SellerError(
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key reused with a different release payload.",
          409,
        );
      }
      return { ...(existing.response as ReleaseResponse) };
    }

    const hold = session.holds.get(req.hold_id);
    if (!hold) {
      throw new SellerError("HOLD_NOT_FOUND", `Unknown hold_id: ${req.hold_id}`, 404);
    }
    if (hold.hold_token !== req.hold_token) {
      throw new SellerError("INVALID_HOLD_TOKEN", "Invalid hold token.", 403);
    }
    if (hold.state === "CONFIRMED") {
      throw new SellerError(
        "CANNOT_RELEASE_CONFIRMED_PO",
        "Cannot release a hold that has already been confirmed as a PO.",
        409,
      );
    }

    if (hold.state === "HOLD") {
      hold.state = "ROLLED_BACK";
      this.record(session, "ROLLED_BACK · " + hold.hold_id);
      if (!hold.slot_restored) {
        session.available_kg += hold.locked_qty_kg;
        hold.slot_restored = true;
      }
    }

    const response: ReleaseResponse = {
      hold_id: hold.hold_id,
      state: hold.state,
      slot_restored: hold.slot_restored,
      available_kg: session.available_kg,
    };
    session.idempotency.set(idemKey, { payloadSignature, response });
    return { ...response };
  }

  status(sessionId: string, query: { hold_id?: string; hold_request_id?: string }): StatusResponse {
    const session = this.getOrCreateSession(sessionId);
    this.expireDueHolds(session, this.now());

    let hold: InternalHoldRecord | undefined;
    if (query.hold_id) {
      hold = session.holds.get(query.hold_id);
    } else if (query.hold_request_id) {
      const mappedId = session.holdsByRequestId.get(query.hold_request_id);
      if (mappedId) {
        hold = session.holds.get(mappedId);
      }
    }

    if (!hold) {
      return {
        state: "NOT_FOUND",
        slot_restored: false,
        available_kg: session.available_kg,
      };
    }

    const out: StatusResponse = {
      hold_id: hold.hold_id,
      state: hold.state,
      slot_restored: hold.slot_restored,
      available_kg: session.available_kg,
    };
    if (hold.po_number) out.po_number = hold.po_number;
    return out;
  }
}
