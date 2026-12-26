export interface BuyerRoleData {
  required_kg: number;
  on_hand_kg: number;
  cap_vnd_per_kg: number;
  allow_moq_surplus: boolean;
  material_code: string;
  material_label: string;
  zone: string;
  grade: string;
  standard: string;
  deadline: string;
}

export interface SellerRoleData {
  seller_id: string;
  material_code: string;
  zone: string;
  grade: string;
  standard: string;
  ttl_seconds: number;
  unit_price_vnd: number;
  moq_kg: number;
  eta: string;
  initial_available_kg: number;
}

export interface SellerHoldSummary {
  hold_id: string;
  quote_id: string;
  locked_qty_kg: number;
  unit_price_vnd: number;
  total_vnd: number;
  eta: string;
  lot_no: string;
  coa_status: "VALID" | "INVALID" | "EXPIRED";
  issued_at: string;
  expires_at: string;
  state: HoldState;
  po_number?: string;
  slot_restored: boolean;
  error_code?: string;
}

export interface SellerSessionSnapshot {
  seller_id: string;
  origin: string;
  session_id: string;
  available_kg: number;
  initial_available_kg: number;
  unit_price_vnd: number;
  moq_kg: number;
  eta: string;
  coa_fail_on_confirm: boolean;
  drop_next_hold_response?: boolean;
  drop_next_confirm_response?: boolean;
  drop_next_release_response?: boolean;
  offline_mode?: boolean;
  disruption_log?: Array<{ time: string; event: string }>;
  holds: SellerHoldSummary[];
}

export interface RequiredQc {
  grade: string;
  standard: string;
  coa_required: boolean;
}

export interface RfqPayload {
  rfq_id: string;
  material_code: string;
  qty_kg: number;
  delivery_deadline: string;
  delivery_zone: string;
  required_qc: RequiredQc;
}

export interface CoaRecord {
  cert_id: string;
  lot_no: string;
  status: "VALID" | "INVALID" | "EXPIRED";
  expires_at: string;
}

export interface QuoteResponse {
  quote_id: string;
  seller_id: string;
  material_code: string;
  raw_description: string;
  raw_unit: string;
  available_kg: number;
  moq_kg: number;
  unit_price_vnd: number;
  eta: string;
  zone: string;
  grade: string;
  standard: string;
  lot_no: string;
  coa: CoaRecord;
}

export type HoldState = "HOLD" | "CONFIRMED" | "ROLLED_BACK" | "EXPIRED";

export interface HoldRequest {
  quote_id: string;
  qty_kg: number;
  requested_ttl_seconds: number;
  idempotency_key: string;
}

export interface HoldResponse {
  hold_id: string;
  hold_token: string;
  seller_id?: string;
  quote_id?: string;
  issued_at: string;
  expires_at: string;
  locked_qty_kg: number;
  unit_price_vnd: number;
  total_vnd: number;
  eta: string;
  lot_no: string;
  coa: CoaRecord;
  state: HoldState;
  available_kg?: number;
}

export interface ConfirmRequest {
  hold_id: string;
  hold_token: string;
  idempotency_key: string;
}

export interface ConfirmResponse {
  hold_id: string;
  state: HoldState;
  po_number?: string;
  error_code?: string;
  slot_restored?: boolean;
  available_kg?: number;
}

export interface ReleaseRequest {
  hold_id: string;
  hold_token: string;
  idempotency_key: string;
}

export interface ReleaseResponse {
  hold_id: string;
  state: HoldState;
  slot_restored: boolean;
  error_code?: string;
  available_kg?: number;
}

export interface StatusResponse {
  hold_id?: string;
  state: HoldState | "NOT_FOUND";
  po_number?: string;
  slot_restored: boolean;
  available_kg: number;
}

export interface OtariNormalization {
  offer_id: string;
  normalized_name: string;
  normalized_unit: string;
  unit_price_vnd?: number;
  qty_kg?: number;
  reason: string;
}

export interface AgentManifestNetwork {
  name: string;
  front_man: string;
  hocon: string;
  description: string;
  tags: string[];
  sample_queries: string[];
}

export interface AgentManifest {
  brand: string;
  networks: AgentManifestNetwork[];
  llm_router: {
    base_url: string;
    mock: boolean;
    publisher_funded?: boolean;
    byok_router: string;
  };
  allowed_peers: string[];
  peer_policy:
    | { mode: "closed"; deny_origins: string[]; note: string }
    | { mode: "allowlist"; allow_origins: string[] };
  deployment: {
    mode: "static";
    self_contained_runtime: boolean;
    browser_mock: boolean;
    direct_byok: boolean;
  };
  agent_facts?: {
    seller_id: string;
    origin: string;
    capabilities: string[];
    self_declared: boolean;
  };
  actions?: {
    version: number;
    module?: string;
    bridge?: string;
    agentTools: string[];
  };
}

export interface AgentLinksFile {
  version: number;
  networks: Record<string, Record<string, string>>;
}

export interface NeuroSanToolFunction {
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description: string }>;
    required: string[];
  };
}

export type NeuroSanToolNode =
  | {
      name: string;
      function: NeuroSanToolFunction;
      instructions: string;
      tools: string[];
    }
  | {
      name: string;
      toolbox: string;
    };

export interface NeuroSanNetworkGraph {
  metadata: {
    description: string;
    sample_queries: string[];
  };
  llm_config: {
    model_name: string;
  };
  max_steps: number;
  link_labels?: Record<string, string>;
  tools: NeuroSanToolNode[];
}

export const RFQ_ALLOWLIST_KEYS = [
  "rfq_id",
  "material_code",
  "qty_kg",
  "delivery_deadline",
  "delivery_zone",
  "required_qc",
] as const;

const VIETNAM_OFFSET_MS = 7 * 60 * 60 * 1000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function getVietnamDateString(now: Date = new Date()): string {
  const vn = new Date(now.getTime() + VIETNAM_OFFSET_MS);
  return `${vn.getUTCFullYear()}-${pad2(vn.getUTCMonth() + 1)}-${pad2(vn.getUTCDate())}`;
}

export function toVietnamTimestamp(sessionDate: string, hhmm: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new Error(`Invalid session date: ${sessionDate}`);
  }
  if (!/^\d{2}:\d{2}$/.test(hhmm)) {
    throw new Error(`Invalid HH:MM time: ${hhmm}`);
  }
  return `${sessionDate}T${hhmm}:00+07:00`;
}

export function formatIsoVietnam(epochMs: number): string {
  const vn = new Date(epochMs + VIETNAM_OFFSET_MS);
  const yyyy = vn.getUTCFullYear();
  const mm = pad2(vn.getUTCMonth() + 1);
  const dd = pad2(vn.getUTCDate());
  const hh = pad2(vn.getUTCHours());
  const mi = pad2(vn.getUTCMinutes());
  const ss = pad2(vn.getUTCSeconds());
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+07:00`;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid or missing string field: ${key}`);
  }
  return value;
}

function requireFiniteNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid or missing number field: ${key}`);
  }
  return value;
}

function requireBoolean(obj: Record<string, unknown>, key: string): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new Error(`Invalid or missing boolean field: ${key}`);
  }
  return value;
}

function requireIsoTimestamp(obj: Record<string, unknown>, key: string): string {
  const value = requireString(obj, key);
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error(`Invalid ISO timestamp field: ${key}`);
  }
  return value;
}

function parseHoldState(value: unknown): HoldState {
  if (value === "HOLD" || value === "CONFIRMED" || value === "ROLLED_BACK" || value === "EXPIRED") {
    return value;
  }
  throw new Error(`Invalid hold state: ${String(value)}`);
}

export function parseCoaRecord(raw: unknown): CoaRecord {
  if (!isRecord(raw)) {
    throw new Error("Invalid coa object");
  }
  const cert_id = requireString(raw, "cert_id");
  const lot_no = requireString(raw, "lot_no");
  const status = raw.status;
  if (status !== "VALID" && status !== "INVALID" && status !== "EXPIRED") {
    throw new Error(`Invalid coa.status: ${String(status)}`);
  }
  const expires_at = requireIsoTimestamp(raw, "expires_at");
  return { cert_id, lot_no, status, expires_at };
}

export function parseRfqPayload(raw: unknown): RfqPayload {
  if (!isRecord(raw)) {
    throw new Error("Invalid RFQ payload");
  }
  const allowed = new Set<string>(RFQ_ALLOWLIST_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`Disallowed field in RFQ allowlist: ${key}`);
    }
  }
  const rfq_id = requireString(raw, "rfq_id");
  const material_code = requireString(raw, "material_code");
  const qty_kg = requireFiniteNumber(raw, "qty_kg");
  if (qty_kg <= 0) {
    throw new Error("RFQ qty_kg must be greater than 0");
  }
  const delivery_deadline = requireIsoTimestamp(raw, "delivery_deadline");
  const delivery_zone = requireString(raw, "delivery_zone");

  const qcRaw = raw.required_qc;
  if (!isRecord(qcRaw)) {
    throw new Error("Invalid required_qc object");
  }
  const qcAllowed = new Set(["grade", "standard", "coa_required"]);
  for (const key of Object.keys(qcRaw)) {
    if (!qcAllowed.has(key)) {
      throw new Error(`Disallowed field in RFQ required_qc: ${key}`);
    }
  }
  const required_qc: RequiredQc = {
    grade: requireString(qcRaw, "grade"),
    standard: requireString(qcRaw, "standard"),
    coa_required: requireBoolean(qcRaw, "coa_required"),
  };

  return {
    rfq_id,
    material_code,
    qty_kg,
    delivery_deadline,
    delivery_zone,
    required_qc,
  };
}

export function parseQuoteResponse(raw: unknown): QuoteResponse {
  if (!isRecord(raw)) {
    throw new Error("Invalid quote response");
  }
  const available_kg = requireFiniteNumber(raw, "available_kg");
  if (available_kg < 0) {
    throw new Error("Quote available_kg must be non-negative");
  }
  const moq_kg = requireFiniteNumber(raw, "moq_kg");
  if (moq_kg <= 0) {
    throw new Error("Quote moq_kg must be greater than 0");
  }
  const unit_price_vnd = requireFiniteNumber(raw, "unit_price_vnd");
  if (unit_price_vnd <= 0) {
    throw new Error("Quote unit_price_vnd must be greater than 0");
  }
  return {
    quote_id: requireString(raw, "quote_id"),
    seller_id: requireString(raw, "seller_id"),
    material_code: requireString(raw, "material_code"),
    raw_description: requireString(raw, "raw_description"),
    raw_unit: requireString(raw, "raw_unit"),
    available_kg,
    moq_kg,
    unit_price_vnd,
    eta: requireIsoTimestamp(raw, "eta"),
    zone: requireString(raw, "zone"),
    grade: requireString(raw, "grade"),
    standard: requireString(raw, "standard"),
    lot_no: requireString(raw, "lot_no"),
    coa: parseCoaRecord(raw.coa),
  };
}

export function parseHoldRequest(raw: unknown): HoldRequest {
  if (!isRecord(raw)) {
    throw new Error("Invalid hold request");
  }
  const qty_kg = requireFiniteNumber(raw, "qty_kg");
  if (qty_kg <= 0) {
    throw new Error("qty_kg must be greater than 0");
  }
  const requested_ttl_seconds = requireFiniteNumber(raw, "requested_ttl_seconds");
  if (requested_ttl_seconds <= 0) {
    throw new Error("requested_ttl_seconds must be greater than 0");
  }
  return {
    quote_id: requireString(raw, "quote_id"),
    qty_kg,
    requested_ttl_seconds,
    idempotency_key: requireString(raw, "idempotency_key"),
  };
}

function parseOptionalAvailableKg(raw: Record<string, unknown>): number | undefined {
  if (raw.available_kg === undefined) {
    return undefined;
  }
  const value = raw.available_kg;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid available_kg field: must be a non-negative finite number");
  }
  return value;
}

export function parseHoldResponse(raw: unknown): HoldResponse {
  if (!isRecord(raw)) {
    throw new Error("Invalid hold response");
  }
  const locked_qty_kg = requireFiniteNumber(raw, "locked_qty_kg");
  if (locked_qty_kg <= 0) {
    throw new Error("Hold locked_qty_kg must be greater than 0");
  }
  const unit_price_vnd = requireFiniteNumber(raw, "unit_price_vnd");
  if (unit_price_vnd <= 0) {
    throw new Error("Hold unit_price_vnd must be greater than 0");
  }
  const total_vnd = requireFiniteNumber(raw, "total_vnd");
  if (total_vnd <= 0) {
    throw new Error("Hold total_vnd must be greater than 0");
  }
  const out: HoldResponse = {
    hold_id: requireString(raw, "hold_id"),
    hold_token: requireString(raw, "hold_token"),
    issued_at: requireIsoTimestamp(raw, "issued_at"),
    expires_at: requireIsoTimestamp(raw, "expires_at"),
    locked_qty_kg,
    unit_price_vnd,
    total_vnd,
    eta: requireIsoTimestamp(raw, "eta"),
    lot_no: requireString(raw, "lot_no"),
    coa: parseCoaRecord(raw.coa),
    state: parseHoldState(raw.state),
  };
  if (typeof raw.seller_id === "string" && raw.seller_id.trim().length > 0) {
    out.seller_id = raw.seller_id;
  }
  if (typeof raw.quote_id === "string" && raw.quote_id.trim().length > 0) {
    out.quote_id = raw.quote_id;
  }
  const available_kg = parseOptionalAvailableKg(raw);
  if (available_kg !== undefined) {
    out.available_kg = available_kg;
  }
  return out;
}

export function parseConfirmRequest(raw: unknown): ConfirmRequest {
  if (!isRecord(raw)) {
    throw new Error("Invalid confirm request");
  }
  return {
    hold_id: requireString(raw, "hold_id"),
    hold_token: requireString(raw, "hold_token"),
    idempotency_key: requireString(raw, "idempotency_key"),
  };
}

export function parseConfirmResponse(raw: unknown): ConfirmResponse {
  if (!isRecord(raw)) {
    throw new Error("Invalid confirm response");
  }
  const out: ConfirmResponse = {
    hold_id: requireString(raw, "hold_id"),
    state: parseHoldState(raw.state),
  };
  if (typeof raw.po_number === "string") out.po_number = raw.po_number;
  if (typeof raw.error_code === "string") out.error_code = raw.error_code;
  if (typeof raw.slot_restored === "boolean") out.slot_restored = raw.slot_restored;
  const available_kg = parseOptionalAvailableKg(raw);
  if (available_kg !== undefined) out.available_kg = available_kg;
  return out;
}

export function parseReleaseRequest(raw: unknown): ReleaseRequest {
  if (!isRecord(raw)) {
    throw new Error("Invalid release request");
  }
  return {
    hold_id: requireString(raw, "hold_id"),
    hold_token: requireString(raw, "hold_token"),
    idempotency_key: requireString(raw, "idempotency_key"),
  };
}

export function parseReleaseResponse(raw: unknown): ReleaseResponse {
  if (!isRecord(raw)) {
    throw new Error("Invalid release response");
  }
  const out: ReleaseResponse = {
    hold_id: requireString(raw, "hold_id"),
    state: parseHoldState(raw.state),
    slot_restored: requireBoolean(raw, "slot_restored"),
  };
  if (typeof raw.error_code === "string") out.error_code = raw.error_code;
  const available_kg = parseOptionalAvailableKg(raw);
  if (available_kg !== undefined) out.available_kg = available_kg;
  return out;
}

export function parseStatusResponse(raw: unknown): StatusResponse {
  if (!isRecord(raw)) {
    throw new Error("Invalid status response");
  }
  const state = raw.state === "NOT_FOUND" ? "NOT_FOUND" : parseHoldState(raw.state);
  const out: StatusResponse = {
    state,
    slot_restored: requireBoolean(raw, "slot_restored"),
    available_kg: requireFiniteNumber(raw, "available_kg"),
  };
  if (typeof raw.hold_id === "string") out.hold_id = raw.hold_id;
  if (typeof raw.po_number === "string") out.po_number = raw.po_number;
  return out;
}
