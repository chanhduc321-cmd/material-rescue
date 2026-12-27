import {
  getLang,
  isEnglish,
  mountFlow,
  progressBi,
  renderActivityFeed,
  t,
} from "./flow.js";
import { workspace, dial } from "../shared/workspace.js";
import type {
  AgenticEngineModule,
  PeerConsentInfo,
  TraceEventDetail,
} from "./runtime-types.js";
import {
  executeQuoteDiscovery,
  type CallLlmFn,
  type PeerDescriptor,
  type PeerGateState,
  type ProxyChatMessage,
  type ProxyToolDef,
  type RunVerificationStatus,
  type SellerId,
  type UnavailableSellerRecord,
} from "./otari-agent.js";
import {
  buildDecisionExplanation,
  buildMinimalRfq,
  computePitchBMetrics,
  computeShortageKg,
  createSafeAuditEntry,
  evaluateQuote,
  rankEvaluatedOffers,
  validateHoldMatchesApproval,
  type AuditEntry,
  type EvaluatedOffer,
  type OtariValidationResult,
} from "./rules.js";
import {
  clearSessionSummary,
  formatConfirmedStockChange,
  getSessionStorageKey,
  isPolicyStale,
  loadSessionSummary,
  reconcileStatusOutcome,
  saveSessionSummary,
  type ConfirmedOrderSummary,
  type PolicySnapshot,
  type PolicyStaleReason,
  type UnknownTxRecord,
} from "./session-state.js";
import {
  getVietnamDateString,
  isRecord,
  parseConfirmResponse,
  parseHoldResponse,
  parseReleaseResponse,
  parseStatusResponse,
  type BuyerRoleData,
  type HoldResponse,
} from "../shared/contracts.js";

interface OtariPublicStatusClient {
  configured: boolean;
  mode: "OTARI_PROXY" | "FALLBACK";
  model: string;
  region: "US" | "EU" | "CUSTOM";
}

interface ActiveHoldState {
  sellerId: SellerId;
  sellerOrigin: string;
  offer: EvaluatedOffer;
  hold: HoldResponse;
  sellerAvailableKg: number | null;
  confirmKey: string;
  releaseKey: string;
  mismatchReasons: string[] | null;
  expired: boolean;
}

interface RolledBackOutcome {
  sellerId: SellerId;
  sellerOrigin: string;
  reasonCode: string;
  availableKg: number | null;
  slotRestored: boolean;
  isManualRelease: boolean;
}

type AppPhase =
  | "IDLE"
  | "QUOTES_READY"
  | "ACTIVE_HOLD"
  | "UNKNOWN"
  | "CONFIRMED"
  | "ROLLED_BACK"
  | "EXPIRED"
  | "DECLINED"
  | "ENOUGH_STOCK";

const DEFAULT_FETCH_TIMEOUT_MS = 12000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

const callOtariProxyTool: CallLlmFn = async (
  sessionId: string,
  model: string,
  messages: ProxyChatMessage[],
  tools: ProxyToolDef[],
  toolChoice: "auto" | { type: "function"; function: { name: string } },
) => {
  const res = await fetchWithTimeout(
    "/api/llm/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Session-Id": sessionId,
      },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: toolChoice,
        max_tokens: 384,
        stream: false,
      }),
    },
    20000,
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Otari proxy HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  if (!isRecord(data)) throw new Error("Invalid Otari response JSON");
  const respModel = typeof data.model === "string" ? data.model : model;
  const usageText = isRecord(data.usage)
    ? `in=${String(data.usage.prompt_tokens ?? "?")},out=${String(data.usage.completion_tokens ?? "?")}`
    : "usage=?";
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const first = choices[0];
  const msg = isRecord(first) && isRecord(first.message) ? first.message : null;
  const content = msg && typeof msg.content === "string" ? msg.content : "";
  const rawCalls = msg && Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  for (const tc of rawCalls) {
    if (!isRecord(tc) || !isRecord(tc.function) || typeof tc.function.name !== "string") continue;
    const id: string =
      typeof tc.id === "string" && tc.id.length > 0 ? tc.id : `call_${calls.length + 1}`;
    let args: Record<string, unknown> = {};
    if (typeof tc.function.arguments === "string") {
      try {
        const parsed: unknown = JSON.parse(tc.function.arguments);
        if (isRecord(parsed)) args = parsed;
      } catch {
        args = {};
      }
    }
    calls.push({ id, name: tc.function.name, args });
  }
  return { calls, rawToolCalls: rawCalls, content, usageText, respModel };
};

const RUNTIME_ENGINE_URL: string = "/runtime/engine.js";

async function loadRuntimeEngine(): Promise<AgenticEngineModule> {
  return (await import(RUNTIME_ENGINE_URL)) as AgenticEngineModule;
}

interface BuyerConfigPayload {
  buyer: BuyerRoleData;
  seller_origins: Record<SellerId, string>;
}

function parseBuyerConfig(raw: unknown): BuyerConfigPayload {
  if (!isRecord(raw) || !isRecord(raw.buyer)) {
    throw new Error("Invalid buyer config payload");
  }
  const b = raw.buyer;
  if (
    typeof b.required_kg !== "number" ||
    typeof b.on_hand_kg !== "number" ||
    typeof b.cap_vnd_per_kg !== "number" ||
    typeof b.allow_moq_surplus !== "boolean" ||
    typeof b.material_code !== "string" ||
    typeof b.material_label !== "string" ||
    typeof b.zone !== "string" ||
    typeof b.grade !== "string" ||
    typeof b.standard !== "string" ||
    typeof b.deadline !== "string"
  ) {
    throw new Error("Missing or invalid fields in buyer config");
  }

  let sellerA = "http://127.0.0.1:4001";
  let sellerB = "http://127.0.0.1:4002";
  let sellerC = "http://127.0.0.1:4003";
  if (isRecord(raw.seller_origins)) {
    if (typeof raw.seller_origins.A === "string") sellerA = raw.seller_origins.A;
    if (typeof raw.seller_origins.B === "string") sellerB = raw.seller_origins.B;
    if (typeof raw.seller_origins.C === "string") sellerC = raw.seller_origins.C;
  } else if (typeof raw.seller_c_origin === "string") {
    sellerC = raw.seller_c_origin;
  }

  return {
    buyer: {
      required_kg: b.required_kg,
      on_hand_kg: b.on_hand_kg,
      cap_vnd_per_kg: b.cap_vnd_per_kg,
      allow_moq_surplus: b.allow_moq_surplus,
      material_code: b.material_code,
      material_label: b.material_label,
      zone: b.zone,
      grade: b.grade,
      standard: b.standard,
      deadline: b.deadline,
    },
    seller_origins: { A: sellerA, B: sellerB, C: sellerC },
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatMoney(vnd: number): string {
  return isEnglish()
    ? `VND ${vnd.toLocaleString("en-US")}`
    : `${vnd.toLocaleString("vi-VN")}đ`;
}

function timeNowShort(): string {
  return new Date().toLocaleTimeString("en-GB", {
    timeZone: "Asia/Ho_Chi_Minh",
  });
}

function sanitizeTraceLine(ev: TraceEventDetail): string {
  const ts =
    typeof ev.wall === "number" ? new Date(ev.wall).toISOString().slice(11, 23) : "--:--:--";
  const parts: string[] = [`[${ts}]`, `${ev.phase.toUpperCase()}`, ev.kind];
  if (typeof ev.status === "string") parts.push(`status=${ev.status}`);
  if (typeof ev.origin === "string") parts.push(`origin=${ev.origin}`);
  if (typeof ev.peerOrigin === "string") parts.push(`peerOrigin=${ev.peerOrigin}`);
  if (typeof ev.network === "string") parts.push(`network=${ev.network}`);
  if (typeof ev.frontMan === "string") parts.push(`frontMan=${ev.frontMan}`);
  if (typeof ev.reason === "string") parts.push(`reason=${ev.reason}`);
  if (typeof ev.error === "string") parts.push(`error=${ev.error}`);
  return parts.join(" | ");
}

function formatHhMm(iso: string): string {
  const match = /T(\d{2}:\d{2})/.exec(iso);
  return match?.[1] ?? iso;
}

function formatUnknownReason(reason: string): string {
  if (reason === "HOLD_ACTIVE_TOKEN_LOST") {
    return t(
      "Seller đang giữ hàng nhưng trình duyệt đã mất hold_token. Không tự cấp lại token và không giữ Seller khác. Hãy chờ hết hạn TTL hoặc kiểm tra trạng thái lại.",
      "Seller holds the stock, but this tab does not have the hold_token. Tokens are never re-issued and other sellers stay locked. Wait for TTL expiry or check status again.",
    );
  }
  if (reason === "HOLD_STILL_ACTIVE") {
    return t(
      "Phiếu vẫn ở trạng thái HOLD trên Seller. Giữ khóa thao tác ghi và kiểm tra lại sau.",
      "The reservation is still HOLD on the Seller. Write actions remain locked; check status again.",
    );
  }
  if (reason === "RECORD_NOT_FOUND_OR_PROCESS_LOST") {
    return t(
      "Không tìm thấy phiếu trên Seller (có thể tiến trình in-memory đã khởi động lại). Giữ trạng thái chưa xác định và khóa mua trùng.",
      "Reservation not found on Seller (the in-memory process may have restarted). State remains unknown and duplicate purchases stay blocked.",
    );
  }
  if (reason === "CONFIRMED_MISSING_PO") {
    return t(
      "Seller báo CONFIRMED nhưng thiếu số PO. Giữ khóa ghi để đối soát.",
      "Seller reported CONFIRMED without a PO number. Keep write actions locked for reconciliation.",
    );
  }
  if (reason === "RELOADED_WITHOUT_TOKEN") {
    return t(
      "Phiên đã tải lại hoặc mở ở tab khác nên không có hold_token trong bộ nhớ. Chỉ tra cứu trạng thái (không tự gọi Seller trước khi bạn bấm).",
      "Session reloaded or opened in another tab without the in-memory hold_token. Only manual status checks are enabled.",
    );
  }
  return reason;
}

function isDeterministicHttpError(status: number, parsedBody: unknown): boolean {
  if (status !== 400 && status !== 403 && status !== 404 && status !== 409 && status !== 503) {
    return false;
  }
  return isRecord(parsedBody) && typeof parsedBody.error_code === "string";
}

function askMultiPeerConsent(peerList: PeerDescriptor[]): Promise<"allow" | "decline"> {
  const card = document.getElementById("consent-card");
  const listEl = document.getElementById("consent-peer-list");
  const allowBtn = document.getElementById("btn-consent-allow") as HTMLButtonElement | null;
  const declineBtn = document.getElementById("btn-consent-decline") as HTMLButtonElement | null;

  if (!card || !listEl || !allowBtn || !declineBtn) {
    return Promise.resolve("decline");
  }

  listEl.innerHTML = peerList
    .map(
      (p) =>
        `<li>Seller ${escapeHtml(p.id)}: ${escapeHtml(p.origin)}/${escapeHtml(p.network)}</li>`,
    )
    .join("");
  card.classList.remove("hidden");

  return new Promise((resolve) => {
    const finish = (decision: "allow" | "decline"): void => {
      card.classList.add("hidden");
      allowBtn.removeEventListener("click", onAllow);
      declineBtn.removeEventListener("click", onDecline);
      resolve(decision);
    };
    const onAllow = (): void => finish("allow");
    const onDecline = (): void => finish("decline");
    allowBtn.addEventListener("click", onAllow);
    declineBtn.addEventListener("click", onDecline);
  });
}

async function boot(): Promise<void> {
  const originEl = document.getElementById("buyer-origin");
  const sessionEl = document.getElementById("session-id");
  const materialEl = document.getElementById("material-info");
  const summaryEl = document.getElementById("shortage-summary");
  const loavesEl = document.getElementById("loaves-summary");
  const noteEl = document.getElementById("buyer-private-note");
  const topStatusEl = document.getElementById("buyer-top-status");
  const sellerLinksEl = document.getElementById("seller-links");
  const findBtn = document.getElementById("btn-find-supply") as HTMLButtonElement | null;
  const chkEnoughStock = document.getElementById("chk-enough-stock") as HTMLInputElement | null;
  const chkAllowSurplus = document.getElementById("chk-allow-surplus") as HTMLInputElement | null;
  const chkDisableOtari = document.getElementById("chk-disable-otari") as HTMLInputElement | null;
  const chkMismatch = document.getElementById("chk-simulate-mismatch") as HTMLInputElement | null;
  const otariBadgeEl = document.getElementById("otari-mode-badge");
  const btnArmDrop = document.getElementById("btn-arm-drop-confirm") as HTMLButtonElement | null;
  const testToolNote = document.getElementById("test-tool-note");

  const offersSection = document.getElementById("offers-section");
  const offersBadge = document.getElementById("offers-status-badge");
  const explainBox = document.getElementById("explain-box");
  const agentReplyEl = document.getElementById("agent-reply");
  const sellersGrid = document.getElementById("sellers-grid");

  const holdApprovalCard = document.getElementById("hold-approval-card");
  const holdApprovalTitle = document.getElementById("hold-approval-title");
  const holdApprovalDetails = document.getElementById("hold-approval-details");
  const approveHoldBtn = document.getElementById("btn-approve-hold") as HTMLButtonElement | null;
  const cancelHoldBtn = document.getElementById("btn-cancel-hold") as HTMLButtonElement | null;

  const activeHoldCard = document.getElementById("active-hold-card");
  const holdTtlEl = document.getElementById("hold-ttl-countdown");
  const activeHoldTitle = document.getElementById("active-hold-title");
  const activeHoldDetails = document.getElementById("active-hold-details");
  const confirmHoldBtn = document.getElementById("btn-confirm-hold") as HTMLButtonElement | null;
  const releaseHoldBtn = document.getElementById("btn-release-hold") as HTMLButtonElement | null;
  const activeHoldSellerLink = document.getElementById(
    "active-hold-seller-link",
  ) as HTMLAnchorElement | null;

  const outcomeCard = document.getElementById("outcome-card");
  const outcomeContent = document.getElementById("outcome-content");
  const auditBody = document.getElementById("audit-body");
  const traceEl = document.getElementById("runtime-trace");

  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get("session")?.trim() || "demo-1-morning";
  const sessionDate = getVietnamDateString();

  document.body.insertAdjacentHTML("afterbegin", workspace("Buyer", isEnglish()));
  document
    .querySelector(".clock")
    ?.insertAdjacentHTML("afterbegin", dial(t("Nhận trước", "Due before")));

  if (originEl) originEl.textContent = window.location.origin;
  if (sessionEl) sessionEl.textContent = sessionId;

  // All mutable session state lives in memory; only token-free summaries persist.
  let phase: AppPhase = "IDLE";
  let activeHold: ActiveHoldState | null = null;
  let pendingApprovalOffer: EvaluatedOffer | null = null;
  let confirmedOrder: ConfirmedOrderSummary | null = null;
  let rolledBackOutcome: RolledBackOutcome | null = null;
  let unknownTx: UnknownTxRecord | null = null;
  let ttlTimer: number | null = null;
  let lastOffers: EvaluatedOffer[] = [];
  let lastUnavailableSellers: UnavailableSellerRecord[] = [];
  let lastOtariResults = new Map<string, OtariValidationResult>();
  let lastVerificationStatus: RunVerificationStatus = "FALLBACK";
  let lastBlockedCode: "DATA_MISMATCH" | "FALLBACK_MISSING_FIELDS" | null = null;
  let lastAgentReply = "";
  let policySnapshot: PolicySnapshot | null = null;
  let quotesStaleReason: PolicyStaleReason = null;
  let holdRequestInFlight = false;
  let statusCheckInFlight = false;
  let configuredPeerCount = 0;

  const auditEntries: AuditEntry[] = [];
  const traceLines: string[] = [];

  const renderAudit = (): void => {
    renderActivityFeed(auditEntries);
    if (!auditBody) return;
    if (auditEntries.length === 0) {
      auditBody.innerHTML = `<tr><td colspan="7" class="muted">${escapeHtml(t("Chưa có thao tác nào.", "No actions yet."))}</td></tr>`;
      return;
    }
    auditBody.innerHTML = auditEntries
      .map(
        (a) => `<tr>
          <td class="mono">${escapeHtml(a.time)}</td>
          <td><strong>${escapeHtml(a.seller_id)}</strong></td>
          <td class="mono">${escapeHtml(a.action)}</td>
          <td class="mono">${escapeHtml(a.reason_code)}</td>
          <td class="mono">${escapeHtml(a.request_id)}</td>
          <td>${escapeHtml(a.state)}</td>
          <td class="mono">${escapeHtml(a.stock_before_after)}</td>
        </tr>`,
      )
      .join("");
  };

  const pushAudit = (entry: AuditEntry): void => {
    const safe = createSafeAuditEntry(entry);
    auditEntries.push(safe);
    renderAudit();
  };

  const appendTrace = (ev: TraceEventDetail): void => {
    traceLines.push(sanitizeTraceLine(ev));
    if (traceEl) {
      traceEl.textContent = traceLines.join("\n");
    }
  };

  const persistCurrentState = (): void => {
    try {
      if (phase === "CONFIRMED" && confirmedOrder) {
        saveSessionSummary(window.localStorage, window.location.origin, {
          version: 1,
          sessionId,
          phase: "CONFIRMED",
          updatedAt: Date.now(),
          confirmedOrder,
          auditEntries,
        });
      } else if (phase === "ACTIVE_HOLD" && activeHold) {
        saveSessionSummary(window.localStorage, window.location.origin, {
          version: 1,
          sessionId,
          phase: "ACTIVE_HOLD",
          updatedAt: Date.now(),
          unknownTx: {
            sellerId: activeHold.sellerId,
            sellerOrigin: activeHold.sellerOrigin,
            action: "hold",
            holdId: activeHold.hold.hold_id,
            requestId: activeHold.confirmKey,
            lockedQtyKg: activeHold.hold.locked_qty_kg,
            tokenLost: true,
            reason: "RELOADED_WITHOUT_TOKEN",
            lastStatusState: "HOLD",
            lastAvailableKg: activeHold.sellerAvailableKg,
          },
          auditEntries,
        });
      } else if (phase === "UNKNOWN" && unknownTx) {
        saveSessionSummary(window.localStorage, window.location.origin, {
          version: 1,
          sessionId,
          phase: "UNKNOWN",
          updatedAt: Date.now(),
          unknownTx,
          auditEntries,
        });
      } else if (phase === "ROLLED_BACK" || phase === "EXPIRED") {
        clearSessionSummary(window.localStorage, window.location.origin, sessionId);
      }
    } catch {
      // Storage unavailable or blocked; keep in-memory guardrails active.
    }
  };

  const stopTtlTimer = (): void => {
    if (ttlTimer !== null) {
      window.clearInterval(ttlTimer);
      ttlTimer = null;
    }
  };

  const updateTtlLabel = (): void => {
    if (!holdTtlEl || !activeHold) return;
    const remainSec = Math.max(0, Math.ceil((Date.parse(activeHold.hold.expires_at) - Date.now()) / 1000));
    holdTtlEl.textContent =
      remainSec > 0
        ? `${t("TTL còn lại", "Time left")}: ${remainSec}s`
        : t("TTL: HẾT HẠN", "TTL: EXPIRED");
    if (remainSec <= 0 && !activeHold.expired) {
      activeHold.expired = true;
      stopTtlTimer();
      if (confirmHoldBtn) confirmHoldBtn.disabled = true;
      if (releaseHoldBtn) releaseHoldBtn.disabled = true;
      // Query Seller status once to confirm EXPIRED & authoritative stock.
      void checkStatusOnly({
        sellerId: activeHold.sellerId,
        sellerOrigin: activeHold.sellerOrigin,
        action: "release",
        holdId: activeHold.hold.hold_id,
        requestId: activeHold.hold.hold_id,
        lockedQtyKg: activeHold.hold.locked_qty_kg,
        tokenLost: false,
        reason: "TTL_EXPIRED",
      });
    }
  };

  const startTtlTimer = (): void => {
    stopTtlTimer();
    updateTtlLabel();
    if (activeHold && !activeHold.expired) {
      ttlTimer = window.setInterval(updateTtlLabel, 1000);
    }
  };

  const res = await fetchWithTimeout("/api/buyer-config");
  if (!res.ok) {
    progressBi(1, "Lỗi cấu hình", "Configuration error");
    if (summaryEl) {
      summaryEl.textContent = `${t("Lỗi tải cấu hình Buyer", "Configuration unavailable")} (${res.status})`;
    }
    return;
  }

  const raw: unknown = await res.json();
  const { buyer: baseBuyer, seller_origins } = parseBuyerConfig(raw);
  let otariStatus: OtariPublicStatusClient = {
    configured: false,
    mode: "FALLBACK",
    model: "alibaba/qwen3.8-flash",
    region: "US",
  };
  try {
    const llmRes = await fetchWithTimeout("/api/llm/status", {}, 5000);
    if (llmRes.ok) {
      const llmRaw: unknown = await llmRes.json();
      if (isRecord(llmRaw) && typeof llmRaw.configured === "boolean") {
        otariStatus = {
          configured: llmRaw.configured,
          mode: llmRaw.configured ? "OTARI_PROXY" : "FALLBACK",
          model: typeof llmRaw.model === "string" ? llmRaw.model : "alibaba/qwen3.8-flash",
          region: llmRaw.region === "EU" || llmRaw.region === "CUSTOM" ? llmRaw.region : "US",
        };
      }
    }
  } catch {
    // Keep fallback status.
  }

  const peerList: PeerDescriptor[] = [
    { id: "A", origin: seller_origins.A, network: "seller_a_supply" },
    { id: "B", origin: seller_origins.B, network: "seller_b_supply" },
    { id: "C", origin: seller_origins.C, network: "seller_c_supply" },
  ];

  const getActiveBuyer = (): BuyerRoleData => ({
    ...baseBuyer,
    on_hand_kg: chkEnoughStock?.checked ? baseBuyer.required_kg : baseBuyer.on_hand_kg,
    allow_moq_surplus: chkAllowSurplus ? chkAllowSurplus.checked : baseBuyer.allow_moq_surplus,
  });

  // R02: Proxy badge only reflects server configuration, never run verification.
  const refreshProxyBadge = (): void => {
    if (!otariBadgeEl) return;
    if (otariStatus.configured && !chkDisableOtari?.checked) {
      otariBadgeEl.className = "badge badge-ok";
      otariBadgeEl.textContent = t("Proxy: Sẵn sàng", "Proxy: Ready");
    } else if (otariStatus.configured && chkDisableOtari?.checked) {
      otariBadgeEl.className = "badge badge-warn";
      otariBadgeEl.textContent = t("Proxy: Đang tắt (AC10)", "Proxy: Disabled (AC10)");
    } else {
      otariBadgeEl.className = "badge badge-warn";
      otariBadgeEl.textContent = t("Proxy: Không có key", "Proxy: Not configured");
    }
  };

  const renderSellerLinks = (): void => {
    if (!sellerLinksEl) return;
    const lang = getLang();
    sellerLinksEl.innerHTML = peerList
      .map(
        (p) =>
          `<a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(p.origin)}/?lang=${lang}&session=${encodeURIComponent(sessionId)}"><svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2 21V8L12 3L22 8V21ZM6 21V11H18V21M6 15H18M6 18H18"/></svg>Seller ${p.id}</a>`,
      )
      .join("");
  };

  const renderSummaryHeader = (): void => {
    const active = getActiveBuyer();
    const shortageKg = computeShortageKg(active.required_kg, active.on_hand_kg);
    const pitch = computePitchBMetrics(shortageKg, 0, 0);
    if (materialEl) {
      materialEl.textContent = t(active.material_label, "Bread flour · Grade A1");
      const clockTime = document.getElementById("clock-time");
      if (clockTime) clockTime.textContent = active.deadline;
    }
    const stockLabel = document.getElementById("stock-label");
    if (stockLabel) {
      stockLabel.textContent = shortageKg
        ? t("Cần bổ sung", "Shortfall")
        : t("Đủ nguyên liệu", "Fully stocked");
    }
    if (summaryEl) {
      summaryEl.textContent = `${shortageKg} kg`;
    }
    const meter = document.querySelector<HTMLProgressElement>("#stock-meter");
    if (meter) {
      meter.max = active.required_kg;
      meter.value = active.on_hand_kg;
    }
    const caption = document.getElementById("stock-caption");
    if (caption) {
      caption.innerHTML = `<span>${t("Tồn ", "In stock ")}${active.on_hand_kg} kg</span><span>${t("Cần ", "Required ")}${active.required_kg} kg</span>`;
    }
    if (loavesEl) {
      loavesEl.textContent =
        shortageKg > 0
          ? `≈ ${pitch.estimated_loaves} ${t("ổ bánh mì có nguy cơ giao thiếu", "loaves at risk")}`
          : t("Đủ nguyên liệu cho ca 16:00 (0 ổ bị ảnh hưởng)", "Enough flour for the 16:00 delivery");
    }
    if (noteEl) {
      noteEl.textContent = `${t("Thông tin riêng của Buyer (không gửi sang Seller): trần", "Private price cap")} ${formatMoney(active.cap_vnd_per_kg)}/kg · ${t("cho phép mua dư", "allow surplus")}: ${active.allow_moq_surplus ? t("có", "yes") : t("không", "no")}.`;
    }
    if (topStatusEl && configuredPeerCount > 0) {
      topStatusEl.textContent = `${configuredPeerCount} ${t("nhà cung cấp đã cấu hình", "suppliers configured")}`;
    }
  };

  const renderHoldApprovalModalContent = (): void => {
    const offer = pendingApprovalOffer;
    if (!offer || !holdApprovalTitle || !holdApprovalDetails) return;
    const sId = offer.quote.seller_id as SellerId;
    const sOrigin = seller_origins[sId];
    const pitch = computePitchBMetrics(offer.order_qty_kg, offer.total_vnd, offer.delta_vnd_vs_top);
    const surplusNote =
      offer.surplus_kg > 0
        ? `<p style="margin:8px 0 0;color:#92400e;"><strong>${t("Cảnh báo mua dư", "Surplus approval")}:</strong> MOQ ${offer.quote.moq_kg} kg ${t("tạo lượng dư", "requires an extra")} <strong>${offer.surplus_kg} kg</strong>, ${t("tổng", "total")} <strong>${formatMoney(offer.total_vnd)} (≈ $${pitch.usd_approx})</strong>. ${t("Chỉ giữ khi bạn chấp nhận mua dư.", "Reserve only if you accept the surplus.")}</p>`
        : "";

    holdApprovalTitle.textContent =
      offer.surplus_kg > 0
        ? `${t("Duyệt mua dư", "Approve surplus purchase of")} ${offer.order_qty_kg} kg ${t("tại Seller", "at Seller")} ${sId}`
        : `${t("Duyệt giữ", "Reserve")} ${offer.order_qty_kg} kg ${t("tại Seller", "at Seller")} ${sId}`;

    holdApprovalDetails.innerHTML = `
      <ul>
        <li><strong>${t("Đích", "Supplier")}:</strong> Seller ${escapeHtml(sId)} (<span class="mono">${escapeHtml(sOrigin)}</span>)</li>
        <li><strong>${t("Lượng", "Quantity")}:</strong> ${offer.order_qty_kg} kg · <strong>${t("Đơn giá", "Unit price")}:</strong> ${formatMoney(offer.quote.unit_price_vnd)}/kg</li>
        <li><strong>${t("Tổng tiền", "Total")}:</strong> <strong>${formatMoney(offer.total_vnd)}</strong> (≈ $${pitch.usd_approx})</li>
        <li><strong>ETA:</strong> <span class="mono">${escapeHtml(formatHhMm(offer.quote.eta))}</span> · <strong>${t("Lô / COA", "Lot / COA")}:</strong> <span class="mono">${escapeHtml(offer.quote.lot_no)}</span> (${escapeHtml(offer.quote.coa.status)})</li>
        <li><strong>${t("TTL yêu cầu", "Requested hold")}:</strong> ${t("300 giây", "5 minutes")}</li>
      </ul>
      ${surplusNote}
    `;
    if (approveHoldBtn && !holdRequestInFlight) {
      approveHoldBtn.textContent = t("Giữ hàng", "Reserve");
    }
    if (cancelHoldBtn) {
      cancelHoldBtn.textContent = t("Hủy", "Cancel");
    }
  };

  const renderOffersView = (): void => {
    if (!offersSection || !sellersGrid) return;
    const showOffers =
      phase === "QUOTES_READY" ||
      phase === "ROLLED_BACK" ||
      phase === "EXPIRED" ||
      (phase === "UNKNOWN" && (lastOffers.length > 0 || lastUnavailableSellers.length > 0));
    if (!showOffers) {
      offersSection.classList.add("hidden");
      return;
    }

    offersSection.classList.remove("hidden");

    const validationBlocked =
      lastVerificationStatus === "VALIDATION_BLOCKED" || lastBlockedCode !== null;

    if (offersBadge) {
      if (quotesStaleReason === "ENOUGH_STOCK") {
        offersBadge.className = "badge badge-ok";
        offersBadge.textContent = t("ĐỦ TỒN · Hủy báo giá cũ", "ENOUGH STOCK · Quotes invalidated");
      } else if (quotesStaleReason === "POLICY_CHANGED") {
        offersBadge.className = "badge badge-warn";
        offersBadge.textContent = t("BÁO GIÁ CŨ · Hãy tìm lại", "STALE QUOTES · Re-fetch required");
      } else if (validationBlocked) {
        offersBadge.className = "badge badge-err";
        offersBadge.textContent = `${lastBlockedCode ?? "DATA_MISMATCH"} (${t("chặn duyệt", "approval blocked")})`;
      } else if (lastVerificationStatus === "OTARI_VERIFIED") {
        offersBadge.className = "badge badge-ok";
        offersBadge.textContent = t("OTARI VERIFIED · Đã xếp hạng", "OTARI VERIFIED · Ranked");
      } else if (lastVerificationStatus === "PARTIAL_FALLBACK") {
        offersBadge.className = "badge badge-warn";
        offersBadge.textContent = t("PARTIAL FALLBACK · Đã xếp hạng", "PARTIAL FALLBACK · Ranked");
      } else {
        offersBadge.className = "badge badge-warn";
        offersBadge.textContent = t("FALLBACK · Đã xếp hạng", "FALLBACK · Ranked");
      }
    }

    const rolledBackSellerId = rolledBackOutcome?.sellerId;
    const rolledBackReason = rolledBackOutcome?.reasonCode;

    if (explainBox) {
      let lines: string[] = [];
      if (quotesStaleReason === "ENOUGH_STOCK") {
        lines = [
          t(
            "Kho đã đủ 100 kg (thiếu 0 kg). Các báo giá trước đó đã hết hiệu lực — không gửi RFQ hay giữ hàng.",
            "Stock is now full (0 kg shortage). Previous quotes are invalidated — no new RFQ or reservation allowed.",
          ),
        ];
      } else if (quotesStaleReason === "POLICY_CHANGED") {
        lines = [
          t(
            "Chính sách mua hoặc tồn kho đã thay đổi sau khi nhận báo giá. Bấm Tìm nguồn cung để cập nhật trước khi giữ hàng.",
            "Inventory or surplus policy changed after quotes were fetched. Run Find supply again before reserving.",
          ),
        ];
      } else if (validationBlocked) {
        lines = [
          t(
            `Phát hiện lỗi xác minh dữ liệu (${lastBlockedCode ?? "DATA_MISMATCH"}). Đã chặn toàn bộ thao tác duyệt giữ hàng.`,
            `Validation failed (${lastBlockedCode ?? "DATA_MISMATCH"}). All reservations are blocked.`,
          ),
        ];
      } else if (phase === "ROLLED_BACK" && rolledBackOutcome && !rolledBackOutcome.isManualRelease) {
        // Outcome card immediately above already renders the rollback & alternative summary.
        lines = [];
      } else {
        lines = buildDecisionExplanation(lastOffers, {
          allowMoqSurplus: getActiveBuyer().allow_moq_surplus,
          rolledBackSellerId,
          rollbackReason: rolledBackReason,
          unavailableSellers: lastUnavailableSellers,
          lang: getLang(),
        });
      }

      if (lines.length > 0) {
        explainBox.classList.remove("hidden");
        explainBox.innerHTML = lines
          .map((line) => `<div><strong>•</strong> ${escapeHtml(line)}</div>`)
          .join("");
      } else {
        explainBox.classList.add("hidden");
      }
    }

    if (agentReplyEl) {
      if (lastAgentReply) {
        agentReplyEl.textContent = lastAgentReply;
        agentReplyEl.classList.remove("hidden");
      } else {
        agentReplyEl.classList.add("hidden");
        agentReplyEl.textContent = "";
      }
    }

    const highlightSellerId =
      rolledBackOutcome &&
      lastOffers.some((o) => o.quote.seller_id === "B" && o.decision === "REQUIRES_APPROVAL")
        ? "B"
        : undefined;

    const lockedByUnknown = phase === "UNKNOWN";
    const lockedByStale = quotesStaleReason !== null;

    const offerCardsHtml = lastOffers
      .map((o) => {
        const sId = o.quote.seller_id;
        const pitch = computePitchBMetrics(o.order_qty_kg, o.total_vnd, o.delta_vnd_vs_top);
        const cardClass =
          o.decision === "RECOMMENDED"
            ? "seller-card recommended"
            : o.decision === "REQUIRES_APPROVAL"
              ? "seller-card approval"
              : "seller-card rejected";
        const badgeClass =
          o.decision === "RECOMMENDED"
            ? "badge badge-ok"
            : o.decision === "REQUIRES_APPROVAL"
              ? "badge badge-warn"
              : "badge badge-err";
        const isHighlighted = highlightSellerId === sId && !lockedByUnknown && !lockedByStale;
        const blockedByRollback = rolledBackSellerId === sId;
        const otariCheck = lastOtariResults.get(o.quote.quote_id);
        const offerInvalid = otariCheck ? !otariCheck.ok : false;
        const canHold =
          !validationBlocked &&
          !offerInvalid &&
          !lockedByUnknown &&
          !lockedByStale &&
          !blockedByRollback &&
          !activeHold &&
          (o.decision === "RECOMMENDED" || o.decision === "REQUIRES_APPROVAL");

        const shortReason =
          o.reason_code === "DEADLINE_EXCEEDED"
            ? t("Không kịp hạn giao", "Misses deadline")
            : o.decision === "RECOMMENDED"
              ? `${t("Đủ lượng · Sớm", "Exact quantity · Early by")} ${o.early_minutes} ${t("phút", "min")}`
              : o.decision === "REQUIRES_APPROVAL"
                ? `${t("Mua dư", "Surplus")} ${o.surplus_kg} kg`
                : isEnglish()
                  ? o.reason_code
                  : o.reason_text;

        const buttonLabel =
          o.decision === "RECOMMENDED"
            ? `${t("Giữ ", "Reserve ")}${o.order_qty_kg} kg`
            : `${t("Duyệt mua ", "Approve ")}${o.order_qty_kg} kg`;

        const otariLineHtml = otariCheck
          ? otariCheck.mode === "OTARI" && otariCheck.ok
            ? `<div style="margin-top:6px;font-size:12px;color:#065f46;background:#ecfdf5;padding:4px 7px;border-radius:5px;"><strong>${t("Otari chuẩn hóa", "Normalized by Otari")}:</strong> ${escapeHtml(otariCheck.normalized_name)} (${escapeHtml(otariCheck.normalized_unit)}) — ${escapeHtml(otariCheck.reason)}</div>`
            : !otariCheck.ok
              ? `<div style="margin-top:6px;font-size:12px;color:#991b1b;background:#fef2f2;padding:4px 7px;border-radius:5px;"><strong>${escapeHtml(otariCheck.error_code ?? "DATA_MISMATCH")}:</strong> ${escapeHtml(otariCheck.reason)}</div>`
              : `<div class="muted" style="margin-top:6px;font-size:12px;"><strong>FALLBACK:</strong> ${t("dùng trường cấu trúc gốc", "original structured fields")} (${escapeHtml(o.quote.material_code)} · ${escapeHtml(o.quote.raw_unit)}).</div>`
          : "";

        const statusTag = validationBlocked
          ? lastBlockedCode ?? "DATA_MISMATCH"
          : lockedByStale
            ? t("Hết hiệu lực", "Stale")
            : blockedByRollback
              ? t("Đã hoàn tồn", "Restored")
              : o.decision === "RECOMMENDED"
                ? t("Đề xuất", "Recommended")
                : o.decision === "REQUIRES_APPROVAL"
                  ? t("Cần duyệt", "Approval required")
                  : t("Loại", "Rejected");

        const footerNote = lockedByUnknown
          ? t("Đang khóa để đối soát UNKNOWN", "Locked pending status reconciliation")
          : lockedByStale
            ? t("Cần tìm nguồn cung lại", "Re-run Find supply")
            : validationBlocked
              ? `${t("Bị chặn", "Blocked")} (${lastBlockedCode ?? "DATA_MISMATCH"})`
              : blockedByRollback
                ? t("Đã hoàn tồn (không PO)", "Restored (no PO)")
                : t("Không đủ điều kiện", "Ineligible");

        return `
          <div class="${cardClass}" style="${isHighlighted ? "box-shadow:0 0 0 3px #f59e0b;" : ""}">
            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong>Seller ${escapeHtml(sId)}</strong>
                <span class="${badgeClass}">${escapeHtml(statusTag)}</span>
              </div>
              <div class="price-big" style="margin-top:6px;">
                ${formatMoney(o.quote.unit_price_vnd)}/kg
              </div>
              <div class="muted">
                MOQ: <strong>${o.quote.moq_kg} kg</strong> · ETA: <strong>${escapeHtml(formatHhMm(o.quote.eta))}</strong> · ${t("Tồn báo giá:", "Quoted stock:")} <strong>${o.quote.available_kg} kg</strong>
              </div>
              <div style="margin-top:6px;font-size:14px;">
                ${t("Tổng", "Total")} (${o.order_qty_kg} kg): <strong>${formatMoney(o.total_vnd)}</strong>
                <span class="muted">(≈ $${pitch.usd_approx})</span>
              </div>
              <details><summary>${t("Chi tiết", "Details")}</summary>
              <div class="muted">${escapeHtml(isEnglish() ? o.reason_code : o.reason_text)}</div>
              <div class="muted" style="margin-top:4px;">
                ${t("Lô", "Lot")} <span class="mono">${escapeHtml(o.quote.lot_no)}</span> · COA: <strong>${escapeHtml(o.quote.coa.status)}</strong>
              </div>
              <div class="muted" style="margin-top:4px;font-size:12px;">
                ${t("Mô tả gốc", "Source description")}: <em>"${escapeHtml(o.quote.raw_description)}"</em>
              </div>
              ${otariLineHtml}</details>
              <div style="margin-top:6px;font-size:13px;">
                ${escapeHtml(
                  validationBlocked
                    ? t("Dữ liệu không hợp lệ. Đã chặn duyệt.", "Invalid data. Approval blocked.")
                    : blockedByRollback
                      ? `${t("Chốt thất bại", "Confirmation failed")} (${rolledBackReason ?? "ROLLED_BACK"}) — ${t("đã hoàn tồn", "stock restored")}.`
                      : shortReason,
                )}
              </div>
            </div>
            <div style="margin-top:8px;">
              ${
                canHold
                  ? `<button type="button" class="${o.decision === "RECOMMENDED" ? "primary" : ""}" data-hold-seller="${escapeHtml(sId)}">${escapeHtml(buttonLabel)}</button>`
                  : `<span class="muted">${escapeHtml(footerNote)}</span>`
              }
            </div>
          </div>
        `;
      })
      .join("");

    const unavailableHtml = lastUnavailableSellers
      .map(
        (u) => `
          <div class="seller-card rejected">
            <div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <strong>Seller ${escapeHtml(u.seller_id)}</strong>
                <span class="badge badge-err">${escapeHtml(u.code === "OFFLINE" ? "OFFLINE" : u.code)}</span>
              </div>
              <div style="margin-top:8px;font-size:13px;">${t("Không gọi báo giá", "Quote unavailable")}: ${escapeHtml(u.reason)}</div>
            </div>
            <div class="muted">${t("Không đủ điều kiện", "Ineligible")}</div>
          </div>
        `,
      )
      .join("");

    sellersGrid.innerHTML = offerCardsHtml + unavailableHtml;

    for (const btn of Array.from(
      sellersGrid.querySelectorAll<HTMLButtonElement>("button[data-hold-seller]"),
    )) {
      btn.addEventListener("click", () => {
        const sId = btn.dataset.holdSeller;
        const found = lastOffers.find((o) => o.quote.seller_id === sId);
        if (found) openHoldApproval(found);
      });
    }
  };

  const renderActiveHoldCard = (): void => {
    if (!activeHoldCard || !activeHoldDetails) return;
    if (phase !== "ACTIVE_HOLD" || !activeHold) {
      activeHoldCard.classList.add("hidden");
      return;
    }

    const { sellerId, sellerOrigin, hold, mismatchReasons, sellerAvailableKg, expired } = activeHold;
    const pitch = computePitchBMetrics(hold.locked_qty_kg, hold.total_vnd, 0);
    const stockText =
      sellerAvailableKg !== null
        ? `${sellerAvailableKg} kg`
        : t("Chưa xác định", "Unknown");

    const mismatchHtml = mismatchReasons
      ? `<div style="margin-top:10px;padding:10px;border-radius:7px;background:#fef2f2;color:#991b1b;">
           <strong>${t("CẢNH BÁO LỆCH DỮ LIỆU HOLD (R08)", "HOLD DATA MISMATCH (R08)")}:</strong>
           <ul style="margin:4px 0 0;">${mismatchReasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
           <p style="margin:6px 0 0;">${t("Đã chặn Confirm. Bạn chỉ có thể nhả phiếu giữ này hoặc kiểm tra trạng thái.", "Confirm is blocked. You can only release this hold or check status.")}</p>
         </div>`
      : "";

    activeHoldDetails.innerHTML = `
      <ul>
        <li><strong>Hold ID:</strong> <span class="mono">${escapeHtml(hold.hold_id)}</span></li>
        <li><strong>${t("Nhà cung cấp", "Supplier")}:</strong> Seller ${escapeHtml(sellerId)} · <strong>${t("Lượng", "Quantity")}:</strong> ${hold.locked_qty_kg} kg</li>
        <li><strong>${t("Đơn giá", "Unit price")}:</strong> ${formatMoney(hold.unit_price_vnd)}/kg · <strong>${t("Tổng", "Total")}:</strong> <strong>${formatMoney(hold.total_vnd)}</strong> (≈ $${pitch.usd_approx})</li>
        <li><strong>ETA:</strong> <span class="mono">${escapeHtml(formatHhMm(hold.eta))}</span> · <strong>${t("Lô", "Lot")}:</strong> <span class="mono">${escapeHtml(hold.lot_no)}</span></li>
        <li><strong>COA:</strong> <span class="mono">${escapeHtml(hold.coa.cert_id)}</span> (${escapeHtml(hold.coa.status)})</li>
        <li><strong>${t("Tồn Seller xác nhận", "Seller-confirmed stock")}:</strong> <strong>${escapeHtml(stockText)}</strong></li>
      </ul>
      ${mismatchHtml}
    `;

    if (activeHoldTitle) {
      activeHoldTitle.textContent = mismatchReasons
        ? `${t("Phản hồi Hold lệch thông số tại Seller", "Mismatched Hold at Seller")} ${sellerId}`
        : `${t("Duyệt lô, giá, lượng và giờ giao tại Seller", "Review order with Seller")} ${sellerId}${t(" trước Confirm", "")}`;
    }
    if (activeHoldSellerLink) {
      activeHoldSellerLink.href = `${sellerOrigin}/?lang=${getLang()}&session=${encodeURIComponent(sessionId)}`;
      activeHoldSellerLink.textContent = `${t("Đối chiếu tồn tại Seller", "Check inventory at Seller")} ${sellerId}`;
    }
    if (confirmHoldBtn) confirmHoldBtn.disabled = Boolean(mismatchReasons) || expired;
    if (releaseHoldBtn) releaseHoldBtn.disabled = expired;

    activeHoldCard.classList.remove("hidden");
    updateTtlLabel();
  };

  const renderOutcomeCard = (): void => {
    if (!outcomeCard || !outcomeContent) return;

    if (phase === "CONFIRMED" && confirmedOrder) {
      const c = confirmedOrder;
      const pitch = computePitchBMetrics(c.qtyKg, c.totalVnd, 0);
      const stockText =
        c.sellerAvailableKg !== null
          ? `${c.sellerAvailableKg} kg`
          : t("Chưa xác định", "Unknown");
      outcomeCard.className = "card confirmed";
      outcomeContent.innerHTML = `
        <span class="badge badge-ok">CONFIRMED · ${
          c.recoveredViaStatus
            ? t("khôi phục qua status", "recovered from status")
            : t("1 PO mô phỏng", "1 simulated PO")
        }</span>
        <h2>${t("Đơn hàng mô phỏng", "Simulated PO")}: <span class="mono">${escapeHtml(c.poNumber)}</span></h2>
        <ul>
          <li><strong>Seller:</strong> Seller ${escapeHtml(c.sellerId)} · <strong>${t("Lượng", "Quantity")}:</strong> ${c.qtyKg} kg</li>
          <li><strong>${t("Tổng tiền", "Total")}:</strong> <strong>${formatMoney(c.totalVnd)}</strong> (≈ $${pitch.usd_approx})</li>
          <li><strong>${t("Lô / COA", "Lot / COA")}:</strong> <span class="mono">${escapeHtml(c.lotNo)}</span> (${escapeHtml(c.certId)})</li>
          <li><strong>${t("Tồn Seller xác nhận", "Seller-confirmed stock")}:</strong> <strong>${escapeHtml(stockText)}</strong></li>
        </ul>
        <p class="muted" style="margin:6px 0 0;">${t("Đây là PO mô phỏng trong hackathon, không phát sinh giao hàng hay thanh toán thật.", "This is a simulated PO; no real delivery or payment occurred.")}</p>
        <div class="row">
          <a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(c.sellerOrigin)}/?lang=${getLang()}&session=${encodeURIComponent(sessionId)}">${t("Mở trang Seller", "View Seller")} ${escapeHtml(c.sellerId)}</a>
        </div>
      `;
      return;
    }

    if (phase === "ROLLED_BACK" && rolledBackOutcome) {
      const rb = rolledBackOutcome;
      const stockText =
        rb.availableKg !== null ? `${rb.availableKg} kg` : t("Chưa xác định", "Unknown");
      const explainLines = buildDecisionExplanation(lastOffers, {
        allowMoqSurplus: getActiveBuyer().allow_moq_surplus,
        rolledBackSellerId: rb.sellerId,
        rollbackReason: rb.reasonCode,
        unavailableSellers: lastUnavailableSellers,
        lang: getLang(),
      });
      const bReofferHtml = explainLines
        .map((line) => `<p style="margin:6px 0 0;">• ${escapeHtml(line)}</p>`)
        .join("");

      outcomeCard.className = "card rolled-back";
      outcomeContent.innerHTML = `
        <span class="badge ${rb.isManualRelease ? "badge-warn" : "badge-err"}">ROLLED_BACK · ${rb.isManualRelease ? t("Đã nhả hàng", "Released") : "UndoWeb"}</span>
        <h2>${
          rb.isManualRelease
            ? `${t("Đã nhả hàng tại Seller", "Reservation released at Seller")} ${escapeHtml(rb.sellerId)}`
            : `${t("Không thể chốt PO tại Seller", "Order failed at Seller")} ${escapeHtml(rb.sellerId)} (${escapeHtml(rb.reasonCode)})`
        }</h2>
        <p style="margin:0;">${t("Tồn Seller xác nhận", "Seller-confirmed stock")}: <strong>${escapeHtml(stockText)}</strong>. <strong>${t("Không có PO", "No PO")}</strong> ${t("được tạo", "created")} (slot_restored=${String(rb.slotRestored)}).</p>
        ${rb.isManualRelease ? "" : bReofferHtml}
        <div class="row">
          <a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(rb.sellerOrigin)}/?lang=${getLang()}&session=${encodeURIComponent(sessionId)}">${t("Đối chiếu tồn tại Seller", "Check stock at Seller")} ${escapeHtml(rb.sellerId)}</a>
        </div>
      `;
      return;
    }

    if (phase === "EXPIRED" && rolledBackOutcome) {
      const rb = rolledBackOutcome;
      const stockText =
        rb.availableKg !== null ? `${rb.availableKg} kg` : t("Chưa xác định", "Unknown");
      outcomeCard.className = "card rolled-back";
      outcomeContent.innerHTML = `
        <span class="badge badge-err">EXPIRED</span>
        <h2>${t("Phiếu đã hết hạn tại Seller", "Reservation expired at Seller")} ${escapeHtml(rb.sellerId)}</h2>
        <p style="margin:0;">${t("Tồn Seller xác nhận", "Seller-confirmed stock")}: <strong>${escapeHtml(stockText)}</strong>. ${t("Không có PO được tạo.", "No PO created.")}</p>
        <div class="row">
          <a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(rb.sellerOrigin)}/?lang=${getLang()}&session=${encodeURIComponent(sessionId)}">${t("Đối chiếu tại Seller", "Check Seller")} ${escapeHtml(rb.sellerId)}</a>
        </div>
      `;
      return;
    }

    if (phase === "UNKNOWN" && unknownTx) {
      const tx = unknownTx;
      const stockText =
        typeof tx.lastAvailableKg === "number"
          ? `${tx.lastAvailableKg} kg`
          : t("Chưa xác định", "Unknown");
      outcomeCard.className = "card unknown";
      outcomeContent.innerHTML = `
        <span class="badge badge-warn">UNKNOWN · ${escapeHtml(tx.action.toUpperCase())}</span>
        <h2>${t("Chưa rõ kết quả giao dịch tại Seller", "Unknown transaction status at Seller")} ${escapeHtml(tx.sellerId)}</h2>
        <p style="margin:0;">${escapeHtml(formatUnknownReason(tx.reason))}</p>
        <p class="muted" style="margin:6px 0 0;">${t("Tồn Seller gần nhất", "Last known Seller stock")}: <strong>${escapeHtml(stockText)}</strong> · Request ID: <span class="mono">${escapeHtml(tx.requestId)}</span></p>
        <div class="row">
          <button id="btn-check-status-unknown" class="primary" type="button" ${statusCheckInFlight ? "disabled" : ""}>${t("Tra cứu trạng thái (status only)", "Check status")}</button>
          <a class="btn" target="_blank" rel="noopener noreferrer" href="${escapeHtml(tx.sellerOrigin)}/?lang=${getLang()}&session=${encodeURIComponent(sessionId)}">${t("Mở trang Seller", "Open Seller")} ${escapeHtml(tx.sellerId)}</a>
        </div>
      `;
      document.getElementById("btn-check-status-unknown")?.addEventListener("click", () => {
        if (unknownTx) void checkStatusOnly(unknownTx);
      });
      return;
    }

    if (phase === "DECLINED") {
      outcomeCard.className = "card rolled-back";
      outcomeContent.innerHTML = `<span class="badge badge-err">DECLINED</span><h2>${t("Đã từ chối kết nối A / B / C", "Connection declined")}</h2><p style="margin:0;">${t("Không gửi request nào sang ba origin Seller.", "No requests sent to suppliers.")}</p>`;
      return;
    }

    if (phase === "ENOUGH_STOCK") {
      const active = getActiveBuyer();
      outcomeCard.className = "card confirmed";
      outcomeContent.innerHTML = `<span class="badge badge-ok">ENOUGH_STOCK</span><h2>${t("Kho đã đủ", "Enough stock")} ${active.required_kg} kg (${t("thiếu 0 kg", "no shortage")})</h2><p style="margin:0;">${t("Dừng trước bước RFQ — không gửi yêu cầu sang Seller A, B, C.", "No quote requests sent.")}</p>`;
      return;
    }

    outcomeCard.className = "card hidden";
    outcomeContent.innerHTML = "";
  };

  const syncLayoutLocks = (): void => {
    const actionsBar = document.querySelector<HTMLElement>(".actions");
    const locked = phase === "ACTIVE_HOLD" || phase === "UNKNOWN";
    if (actionsBar) actionsBar.inert = locked;
    if (findBtn) findBtn.disabled = locked || phase === "CONFIRMED";
    document.body.classList.toggle("complete", phase === "CONFIRMED");
  };

  const renderAllDynamic = (): void => {
    refreshProxyBadge();
    renderSummaryHeader();
    renderSellerLinks();
    renderHoldApprovalModalContent();
    renderOffersView();
    renderActiveHoldCard();
    renderOutcomeCard();
    renderAudit();
    syncLayoutLocks();
  };

  const enterUnknown = (tx: UnknownTxRecord): void => {
    stopTtlTimer();
    activeHold = null;
    pendingApprovalOffer = null;
    holdApprovalCard?.classList.add("hidden");
    unknownTx = tx;
    phase = "UNKNOWN";
    persistCurrentState();
    progressBi(
      4,
      "Chưa rõ kết quả. Khóa ghi và chỉ tra cứu trạng thái.",
      "Outcome unknown. Writes locked — status check only.",
    );
    renderAllDynamic();
  };

  const checkStatusOnly = async (tx: UnknownTxRecord): Promise<void> => {
    if (statusCheckInFlight) return;
    statusCheckInFlight = true;
    renderOutcomeCard();
    try {
      const query = tx.holdId
        ? `hold_id=${encodeURIComponent(tx.holdId)}`
        : `hold_request_id=${encodeURIComponent(tx.holdRequestId ?? tx.requestId)}`;
      const statusRes = await fetchWithTimeout(
        `${tx.sellerOrigin}/api/actions/status?session=${encodeURIComponent(sessionId)}&${query}`,
      );
      const statusRaw: unknown = await statusRes.json();
      if (!statusRes.ok) {
        throw new Error(`Status HTTP ${statusRes.status}`);
      }
      const st = parseStatusResponse(statusRaw);
      const outcome = reconcileStatusOutcome(tx, st);

      pushAudit({
        time: timeNowShort(),
        seller_id: tx.sellerId,
        action: "status",
        reason_code: st.state,
        request_id: tx.holdId ?? tx.holdRequestId ?? tx.requestId,
        state: outcome.nextPhase,
        stock_before_after: `available=${st.available_kg} kg`,
      });

      if (outcome.nextPhase === "CONFIRMED") {
        stopTtlTimer();
        activeHold = null;
        unknownTx = null;
        const matchedOffer = lastOffers.find((o) => o.quote.seller_id === tx.sellerId);
        const qtyKg = matchedOffer?.order_qty_kg ?? tx.lockedQtyKg;
        const unitPriceVnd = matchedOffer?.quote.unit_price_vnd ?? 0;
        confirmedOrder = {
          sellerId: tx.sellerId,
          sellerOrigin: tx.sellerOrigin,
          holdId: outcome.holdId,
          poNumber: outcome.poNumber,
          qtyKg,
          unitPriceVnd,
          totalVnd: matchedOffer?.total_vnd ?? qtyKg * unitPriceVnd,
          lotNo: matchedOffer?.quote.lot_no ?? "-",
          certId: matchedOffer?.quote.coa.cert_id ?? "-",
          sellerAvailableKg: outcome.availableKg,
          recoveredViaStatus: true,
        };
        phase = "CONFIRMED";
        persistCurrentState();
        progressBi(4, "Đã xác nhận PO gốc qua status.", "Original PO confirmed via status.");
      } else if (outcome.nextPhase === "ROLLED_BACK" || outcome.nextPhase === "EXPIRED") {
        stopTtlTimer();
        activeHold = null;
        unknownTx = null;
        rolledBackOutcome = {
          sellerId: tx.sellerId,
          sellerOrigin: tx.sellerOrigin,
          reasonCode: outcome.nextPhase,
          availableKg: outcome.availableKg,
          slotRestored: outcome.slotRestored,
          isManualRelease: outcome.nextPhase === "ROLLED_BACK",
        };
        phase = outcome.nextPhase;
        persistCurrentState();
        progressBi(
          4,
          "Phiếu đã kết thúc. Không có PO nào được tạo.",
          "Reservation closed. No PO was created.",
        );
      } else if (outcome.nextPhase === "UNKNOWN") {
        unknownTx = {
          ...tx,
          holdId: outcome.holdId ?? tx.holdId,
          tokenLost: outcome.tokenLost,
          reason: outcome.reasonCode,
          lastStatusState: st.state,
          lastAvailableKg: outcome.availableKg,
        };
        phase = "UNKNOWN";
        persistCurrentState();
        progressBi(
          4,
          "Trạng thái vẫn chưa chốt. Giữ khóa ghi và tra lại sau.",
          "Status still unresolved. Writes remain locked.",
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushAudit({
        time: timeNowShort(),
        seller_id: tx.sellerId,
        action: "status",
        reason_code: "STATUS_ERROR",
        request_id: tx.holdId ?? tx.holdRequestId ?? tx.requestId,
        state: "UNKNOWN",
        stock_before_after: "unknown",
      });
      unknownTx = {
        ...tx,
        reason: `STATUS_ERROR: ${msg}`,
      };
      phase = "UNKNOWN";
      persistCurrentState();
    } finally {
      statusCheckInFlight = false;
      renderAllDynamic();
    }
  };

  mountFlow(sessionId, () => {
    renderAllDynamic();
  });

  // Restore token-free session summary on reload / second tab WITHOUT calling Seller.
  const applyPersistedSummary = (
    persisted: ReturnType<typeof loadSessionSummary>,
  ): boolean => {
    if (!persisted) return false;
    auditEntries.length = 0;
    for (const a of persisted.auditEntries) auditEntries.push(createSafeAuditEntry(a));
    if (persisted.phase === "CONFIRMED" && persisted.confirmedOrder) {
      stopTtlTimer();
      activeHold = null;
      unknownTx = null;
      confirmedOrder = persisted.confirmedOrder;
      phase = "CONFIRMED";
      progressBi(
        4,
        "Đã khôi phục PO đã chốt của phiên này (khóa mua trùng).",
        "Restored confirmed PO for this session (duplicate orders blocked).",
      );
      return true;
    }
    if (persisted.unknownTx) {
      stopTtlTimer();
      activeHold = null;
      unknownTx = persisted.unknownTx;
      phase = "UNKNOWN";
      progressBi(
        4,
        "Đã khôi phục trạng thái chưa xác định. Hãy bấm tra cứu trạng thái.",
        "Restored unknown state. Click Check status to reconcile.",
      );
      return true;
    }
    return false;
  };

  const restored = applyPersistedSummary(
    loadSessionSummary(window.localStorage, window.location.origin, sessionId),
  );

  // Cross-tab synchronization for the same sessionId (R04).
  const expectedStorageKey = getSessionStorageKey(window.location.origin, sessionId);
  window.addEventListener("storage", (ev) => {
    if (ev.key !== expectedStorageKey) return;
    if (
      applyPersistedSummary(
        loadSessionSummary(window.localStorage, window.location.origin, sessionId),
      )
    ) {
      renderAllDynamic();
    }
  });

  const handlePolicyChange = (): void => {
    renderSummaryHeader();
    if (phase === "ACTIVE_HOLD" || phase === "UNKNOWN" || phase === "CONFIRMED") {
      if (testToolNote) {
        testToolNote.textContent = t(
          "Đang có giao dịch trong phiên — thay đổi cấu hình không làm mất phiếu hiện hành.",
          "Active or completed transaction in progress — policy changes do not alter it.",
        );
      }
      return;
    }
    if (phase === "QUOTES_READY" && policySnapshot) {
      quotesStaleReason = isPolicyStale(policySnapshot, getActiveBuyer());
      pendingApprovalOffer = null;
      holdApprovalCard?.classList.add("hidden");
      renderOffersView();
      if (quotesStaleReason === "ENOUGH_STOCK") {
        progressBi(
          1,
          "Đủ tồn (thiếu 0 kg). Đã hủy hiệu lực báo giá cũ.",
          "Enough stock (0 kg shortage). Previous quotes invalidated.",
        );
      } else if (quotesStaleReason === "POLICY_CHANGED") {
        progressBi(
          2,
          "Chính sách đã đổi. Bấm Tìm nguồn cung để lấy báo giá mới.",
          "Policy changed. Click Find supply to refresh quotes.",
        );
      }
    }
  };

  chkEnoughStock?.addEventListener("change", handlePolicyChange);
  chkAllowSurplus?.addEventListener("change", handlePolicyChange);
  chkDisableOtari?.addEventListener("change", refreshProxyBadge);

  btnArmDrop?.addEventListener("click", async () => {
    try {
      const r = await fetchWithTimeout(
        `${seller_origins.C}/api/test/session-config?session=${encodeURIComponent(sessionId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ drop_next_confirm_response: true }),
        },
      );
      if (testToolNote) {
        testToolNote.textContent = r.ok
          ? t("Đã cài rớt phản hồi tại C.", "Seller C will drop the next confirmation response.")
          : `${t("Lỗi cấu hình AC09", "AC09 config error")} (${r.status}).`;
      }
    } catch (err) {
      if (testToolNote) {
        testToolNote.textContent = `${t("Lỗi kết nối Seller C", "Seller C error")}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  });

  const { Engine } = await loadRuntimeEngine();
  const engine = new Engine({ originUrl: window.location.origin });
  engine.trace.addEventListener("event", (event: Event) => {
    const custom = event as CustomEvent<TraceEventDetail>;
    if (custom.detail) appendTrace(custom.detail);
  });
  engine.onConsent = async (_info: PeerConsentInfo) => askMultiPeerConsent(peerList);

  try {
    const loaded = await engine.loadTop();
    configuredPeerCount = loaded.validation.externals.length;
  } catch (err) {
    progressBi(1, "Không thể kết nối.", "Connection failed.");
    if (topStatusEl) {
      topStatusEl.textContent = `${t("Lỗi biên dịch mạng Buyer", "Buyer network load error")}: ${err instanceof Error ? err.message : String(err)}`;
    }
    return;
  }

  const executeReleaseForActiveHold = async (
    current: ActiveHoldState,
    isAutoAfterDeterministicReject: boolean,
  ): Promise<void> => {
    progressBi(4, "Đang nhả hàng…", "Releasing stock…", true);
    if (releaseHoldBtn) {
      releaseHoldBtn.classList.add("busy");
      releaseHoldBtn.disabled = true;
    }
    if (confirmHoldBtn) confirmHoldBtn.disabled = true;

    try {
      const rRes = await fetchWithTimeout(
        `${current.sellerOrigin}/api/actions/release?session=${encodeURIComponent(sessionId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hold_id: current.hold.hold_id,
            hold_token: current.hold.hold_token,
            idempotency_key: current.releaseKey,
          }),
        },
      );
      const rRaw: unknown = await rRes.json();
      if (!rRes.ok) {
        if (isDeterministicHttpError(rRes.status, rRaw)) {
          const code = (rRaw as { error_code: string }).error_code;
          if (code === "CANNOT_RELEASE_CONFIRMED_PO" || code === "HOLD_EXPIRED" || code === "HOLD_ROLLED_BACK") {
            await checkStatusOnly({
              sellerId: current.sellerId,
              sellerOrigin: current.sellerOrigin,
              action: "release",
              holdId: current.hold.hold_id,
              requestId: current.releaseKey,
              lockedQtyKg: current.hold.locked_qty_kg,
              tokenLost: false,
              reason: code,
            });
            return;
          }
          enterUnknown({
            sellerId: current.sellerId,
            sellerOrigin: current.sellerOrigin,
            action: "release",
            holdId: current.hold.hold_id,
            requestId: current.releaseKey,
            lockedQtyKg: current.hold.locked_qty_kg,
            tokenLost: false,
            reason: `RELEASE_REJECTED_${code}`,
          });
          return;
        }
        throw new Error(`Release HTTP ${rRes.status}`);
      }

      const released = parseReleaseResponse(rRaw);
      if (released.hold_id !== current.hold.hold_id) {
        throw new Error(`Release hold_id mismatch (${released.hold_id} != ${current.hold.hold_id})`);
      }

      stopTtlTimer();
      activeHold = null;
      const stockText = formatConfirmedStockChange(
        "release",
        released.available_kg,
        current.hold.locked_qty_kg,
      );
      pushAudit({
        time: timeNowShort(),
        seller_id: current.sellerId,
        action: "release",
        reason_code: isAutoAfterDeterministicReject ? "CONFIRM_REJECTED_RELEASE" : "USER_RELEASED",
        request_id: current.releaseKey,
        state: released.state,
        stock_before_after: stockText,
      });

      rolledBackOutcome = {
        sellerId: current.sellerId,
        sellerOrigin: current.sellerOrigin,
        reasonCode: released.error_code ?? "USER_RELEASED",
        availableKg: released.available_kg ?? null,
        slotRestored: released.slot_restored,
        isManualRelease: !isAutoAfterDeterministicReject,
      };
      phase = released.state === "EXPIRED" ? "EXPIRED" : "ROLLED_BACK";
      persistCurrentState();
      progressBi(
        4,
        "Đã nhả hàng. Không có PO nào được tạo.",
        "Reservation released. No PO created.",
      );
      renderAllDynamic();
    } catch (err) {
      // R09: Never re-enable Confirm or Release when release outcome is ambiguous!
      const msg = err instanceof Error ? err.message : String(err);
      pushAudit({
        time: timeNowShort(),
        seller_id: current.sellerId,
        action: "release",
        reason_code: "NETWORK_LOST",
        request_id: current.releaseKey,
        state: "UNKNOWN",
        stock_before_after: "unknown",
      });
      const tx: UnknownTxRecord = {
        sellerId: current.sellerId,
        sellerOrigin: current.sellerOrigin,
        action: "release",
        holdId: current.hold.hold_id,
        requestId: current.releaseKey,
        lockedQtyKg: current.hold.locked_qty_kg,
        tokenLost: false,
        reason: msg,
      };
      enterUnknown(tx);
      void checkStatusOnly(tx);
    } finally {
      releaseHoldBtn?.classList.remove("busy");
    }
  };

  const openHoldApproval = (offer: EvaluatedOffer): void => {
    if (activeHold || phase === "UNKNOWN" || phase === "CONFIRMED" || holdRequestInFlight) {
      return;
    }
    const staleNow = isPolicyStale(policySnapshot, getActiveBuyer());
    if (staleNow !== null) {
      quotesStaleReason = staleNow;
      renderOffersView();
      return;
    }
    pendingApprovalOffer = offer;
    renderHoldApprovalModalContent();
    holdApprovalCard?.classList.remove("hidden");
    progressBi(
      3,
      "Xem lại lượng và giá trước khi giữ.",
      "Review quantity and price before reserving.",
    );

    if (cancelHoldBtn) {
      cancelHoldBtn.onclick = () => {
        pendingApprovalOffer = null;
        holdApprovalCard?.classList.add("hidden");
        progressBi(2, "Chọn báo giá.", "Choose a quote.");
      };
    }

    if (approveHoldBtn) {
      const sId = offer.quote.seller_id as SellerId;
      const sOrigin = seller_origins[sId];
      const holdKey = `hold-${sessionId}-${sId}-${offer.quote.quote_id}`;

      approveHoldBtn.onclick = async () => {
        if (holdRequestInFlight || activeHold || phase === "UNKNOWN" || phase === "CONFIRMED") {
          return;
        }
        // R07: Re-check policy & offer eligibility right before sending Hold.
        const currentBuyer = getActiveBuyer();
        const staleCheck = isPolicyStale(policySnapshot, currentBuyer);
        if (staleCheck !== null) {
          quotesStaleReason = staleCheck;
          pendingApprovalOffer = null;
          holdApprovalCard?.classList.add("hidden");
          renderOffersView();
          return;
        }
        if (computeShortageKg(currentBuyer.required_kg, currentBuyer.on_hand_kg) <= 0) {
          pendingApprovalOffer = null;
          holdApprovalCard?.classList.add("hidden");
          phase = "ENOUGH_STOCK";
          renderAllDynamic();
          return;
        }
        const reEvaluated = evaluateQuote(offer.quote, currentBuyer, sessionDate);
        if (reEvaluated.decision === "REJECTED") {
          quotesStaleReason = "POLICY_CHANGED";
          pendingApprovalOffer = null;
          holdApprovalCard?.classList.add("hidden");
          renderOffersView();
          return;
        }

        holdRequestInFlight = true;
        approveHoldBtn.disabled = true;
        approveHoldBtn.classList.add("busy");
        approveHoldBtn.textContent = t("Đang giữ…", "Reserving…");
        if (cancelHoldBtn) cancelHoldBtn.disabled = true;

        try {
          const holdRes = await fetchWithTimeout(
            `${sOrigin}/api/actions/hold?session=${encodeURIComponent(sessionId)}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                quote_id: offer.quote.quote_id,
                qty_kg: offer.order_qty_kg,
                requested_ttl_seconds: 300,
                idempotency_key: holdKey,
              }),
            },
          );
          let holdRaw: unknown;
          try {
            holdRaw = await holdRes.json();
          } catch {
            throw new Error(`HOLD_INVALID_JSON_HTTP_${holdRes.status}`);
          }

          if (!holdRes.ok) {
            if (isDeterministicHttpError(holdRes.status, holdRaw)) {
              const code = (holdRaw as { error_code: string }).error_code;
              const msg =
                isRecord(holdRaw) && typeof holdRaw.message === "string"
                  ? holdRaw.message
                  : code;
              pushAudit({
                time: timeNowShort(),
                seller_id: sId,
                action: "hold",
                reason_code: code,
                request_id: holdKey,
                state: "REJECTED",
                stock_before_after: "unchanged",
              });
              pendingApprovalOffer = null;
              holdApprovalCard?.classList.add("hidden");
              if (outcomeCard && outcomeContent) {
                outcomeCard.className = "card rolled-back";
                outcomeContent.innerHTML = `<span class="badge badge-err">${escapeHtml(code)}</span><p style="margin:6px 0 0;">${escapeHtml(msg)}</p>`;
              }
              progressBi(
                2,
                "Không giữ được hàng. Hãy chọn hoặc cập nhật báo giá.",
                "Reservation rejected. Refresh quotes or choose another offer.",
              );
              return;
            }
            throw new Error(`HOLD_AMBIGUOUS_HTTP_${holdRes.status}`);
          }

          const hold = parseHoldResponse(holdRaw);
          // R08: Validate EVERY hold field against what the user approved.
          const validation = validateHoldMatchesApproval(hold, {
            sellerId: sId,
            quoteId: offer.quote.quote_id,
            orderQtyKg: offer.order_qty_kg,
            unitPriceVnd: offer.quote.unit_price_vnd,
            totalVnd: offer.total_vnd,
            eta: offer.quote.eta,
            lotNo: offer.quote.lot_no,
            certId: offer.quote.coa.cert_id,
          });

          const confirmedStock =
            typeof hold.available_kg === "number" ? hold.available_kg : null;

          activeHold = {
            sellerId: sId,
            sellerOrigin: sOrigin,
            offer,
            hold,
            sellerAvailableKg: confirmedStock,
            confirmKey: `confirm-${sessionId}-${hold.hold_id}`,
            releaseKey: `release-${sessionId}-${hold.hold_id}`,
            mismatchReasons: validation.ok ? null : validation.reasons,
            expired: false,
          };
          pendingApprovalOffer = null;
          holdApprovalCard?.classList.add("hidden");
          phase = "ACTIVE_HOLD";
          persistCurrentState();

          pushAudit({
            time: timeNowShort(),
            seller_id: sId,
            action: "hold",
            reason_code: validation.ok
              ? offer.surplus_kg > 0
                ? "SURPLUS_APPROVED"
                : "USER_APPROVED"
              : "HOLD_VALIDATION_MISMATCH",
            request_id: holdKey,
            state: validation.ok ? hold.state : "BLOCKED",
            stock_before_after: formatConfirmedStockChange(
              "hold",
              hold.available_kg,
              hold.locked_qty_kg,
            ),
          });

          progressBi(
            3,
            validation.ok
              ? "Đã giữ hàng. Chốt đơn hoặc nhả hàng."
              : "Phản hồi Hold lệch thông số đã duyệt. Đã chặn Confirm.",
            validation.ok
              ? "Reserved. Confirm the order or release stock."
              : "Hold response mismatched approved terms. Confirm is blocked.",
          );
          renderAllDynamic();
          startTtlTimer();
          activeHoldCard?.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch (err) {
          // R03: Ambiguous Hold outcome -> enter UNKNOWN, lock writes, query status by hold_request_id!
          const msg = err instanceof Error ? err.message : String(err);
          pushAudit({
            time: timeNowShort(),
            seller_id: sId,
            action: "hold",
            reason_code: "NETWORK_LOST",
            request_id: holdKey,
            state: "UNKNOWN",
            stock_before_after: "unknown",
          });
          const tx: UnknownTxRecord = {
            sellerId: sId,
            sellerOrigin: sOrigin,
            action: "hold",
            holdRequestId: holdKey,
            requestId: holdKey,
            lockedQtyKg: offer.order_qty_kg,
            tokenLost: true,
            reason: msg,
          };
          enterUnknown(tx);
          void checkStatusOnly(tx);
        } finally {
          holdRequestInFlight = false;
          approveHoldBtn.classList.remove("busy");
          approveHoldBtn.textContent = t("Giữ hàng", "Reserve");
          approveHoldBtn.disabled = false;
          if (cancelHoldBtn) cancelHoldBtn.disabled = false;
          holdApprovalCard?.classList.add("hidden");
        }
      };
    }
  };

  confirmHoldBtn?.addEventListener("click", async () => {
    if (!activeHold || phase !== "ACTIVE_HOLD" || activeHold.mismatchReasons || activeHold.expired) {
      return;
    }
    const current = activeHold;
    progressBi(4, "Đang chốt đơn…", "Confirming order…", true);
    confirmHoldBtn.classList.add("busy");
    confirmHoldBtn.disabled = true;
    if (releaseHoldBtn) releaseHoldBtn.disabled = true;

    try {
      const confirmRes = await fetchWithTimeout(
        `${current.sellerOrigin}/api/actions/confirm?session=${encodeURIComponent(sessionId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hold_id: current.hold.hold_id,
            hold_token: current.hold.hold_token,
            idempotency_key: current.confirmKey,
          }),
        },
      );
      const confirmRaw: unknown = await confirmRes.json();
      if (!confirmRes.ok) {
        if (isDeterministicHttpError(confirmRes.status, confirmRaw)) {
          const code = (confirmRaw as { error_code: string }).error_code;
          if (code === "HOLD_EXPIRED" || code === "HOLD_ROLLED_BACK") {
            await checkStatusOnly({
              sellerId: current.sellerId,
              sellerOrigin: current.sellerOrigin,
              action: "confirm",
              holdId: current.hold.hold_id,
              requestId: current.confirmKey,
              lockedQtyKg: current.hold.locked_qty_kg,
              tokenLost: false,
              reason: code,
            });
            return;
          }
          // Definitive rejection while still HOLD -> release once per contract.
          await executeReleaseForActiveHold(current, true);
          return;
        }
        throw new Error(`Confirm HTTP ${confirmRes.status}`);
      }

      const result = parseConfirmResponse(confirmRaw);
      if (result.hold_id !== current.hold.hold_id) {
        throw new Error(`Confirm hold_id mismatch (${result.hold_id} != ${current.hold.hold_id})`);
      }

      if (result.state === "CONFIRMED" && result.po_number) {
        stopTtlTimer();
        activeHold = null;
        const stockText = formatConfirmedStockChange(
          "confirm",
          result.available_kg,
          current.hold.locked_qty_kg,
        );
        pushAudit({
          time: timeNowShort(),
          seller_id: current.sellerId,
          action: "confirm",
          reason_code: "PO_CREATED",
          request_id: current.confirmKey,
          state: "CONFIRMED",
          stock_before_after: stockText,
        });
        confirmedOrder = {
          sellerId: current.sellerId,
          sellerOrigin: current.sellerOrigin,
          holdId: current.hold.hold_id,
          poNumber: result.po_number,
          qtyKg: current.hold.locked_qty_kg,
          unitPriceVnd: current.hold.unit_price_vnd,
          totalVnd: current.hold.total_vnd,
          lotNo: current.hold.lot_no,
          certId: current.hold.coa.cert_id,
          sellerAvailableKg: result.available_kg ?? null,
        };
        phase = "CONFIRMED";
        persistCurrentState();
        progressBi(4, "Đã hoàn tất.", "Complete.");
        renderAllDynamic();
      } else if (result.state === "ROLLED_BACK") {
        stopTtlTimer();
        activeHold = null;
        const rbReason = result.error_code ?? "COA_INVALID_AT_CONFIRM";
        pushAudit({
          time: timeNowShort(),
          seller_id: current.sellerId,
          action: "confirm",
          reason_code: rbReason,
          request_id: current.confirmKey,
          state: "ROLLED_BACK",
          stock_before_after: formatConfirmedStockChange(
            "rollback",
            result.available_kg,
            current.hold.locked_qty_kg,
          ),
        });
        rolledBackOutcome = {
          sellerId: current.sellerId,
          sellerOrigin: current.sellerOrigin,
          reasonCode: rbReason,
          availableKg: result.available_kg ?? null,
          slotRestored: result.slot_restored ?? true,
          isManualRelease: false,
        };
        phase = "ROLLED_BACK";
        persistCurrentState();
        progressBi(
          4,
          "Chưa tạo đơn. Đã hoàn tồn — xem đề xuất thay thế bên dưới.",
          "No order placed. Stock restored — review the alternative below.",
        );
        renderAllDynamic();
      } else if (result.state === "HOLD" && result.error_code) {
        await executeReleaseForActiveHold(current, true);
      } else {
        throw new Error(`Unexpected confirm state: ${result.state}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pushAudit({
        time: timeNowShort(),
        seller_id: current.sellerId,
        action: "confirm",
        reason_code: "NETWORK_LOST",
        request_id: current.confirmKey,
        state: "UNKNOWN",
        stock_before_after: "unknown",
      });
      const tx: UnknownTxRecord = {
        sellerId: current.sellerId,
        sellerOrigin: current.sellerOrigin,
        action: "confirm",
        holdId: current.hold.hold_id,
        requestId: current.confirmKey,
        lockedQtyKg: current.hold.locked_qty_kg,
        tokenLost: false,
        reason: msg,
      };
      enterUnknown(tx);
      void checkStatusOnly(tx);
    } finally {
      confirmHoldBtn.classList.remove("busy");
    }
  });

  releaseHoldBtn?.addEventListener("click", () => {
    if (!activeHold || phase !== "ACTIVE_HOLD" || activeHold.expired) return;
    void executeReleaseForActiveHold(activeHold, false);
  });

  if (findBtn) {
    if (!restored) {
      progressBi(
        1,
        "Tìm nguồn cung để so sánh ba báo giá.",
        "Find supply to compare three quotes.",
      );
    }
    findBtn.addEventListener("click", async () => {
      if (activeHold || phase === "UNKNOWN" || phase === "CONFIRMED") return;
      findBtn.disabled = true;
      findBtn.classList.add("busy");
      progressBi(1, "Chờ cấp quyền.", "Waiting for permission.");
      quotesStaleReason = null;
      lastBlockedCode = null;
      lastAgentReply = "";
      lastUnavailableSellers = [];
      lastOtariResults = new Map();
      rolledBackOutcome = null;
      stopTtlTimer();
      holdApprovalCard?.classList.add("hidden");
      activeHoldCard?.classList.add("hidden");
      offersSection?.classList.add("hidden");
      if (outcomeCard) outcomeCard.className = "card hidden";

      try {
        const activeBuyer = getActiveBuyer();
        const rfq = buildMinimalRfq(activeBuyer, sessionDate, `RFQ-${sessionId}`);
        if (!rfq) {
          pushAudit({
            time: timeNowShort(),
            seller_id: "-",
            action: "rfq_check",
            reason_code: "NO_SHORTAGE",
            request_id: "-",
            state: "STOPPED",
            stock_before_after: `${activeBuyer.on_hand_kg} kg`,
          });
          phase = "ENOUGH_STOCK";
          progressBi(1, "Đủ tồn, không cần mua.", "No purchase needed.");
          renderAllDynamic();
          return;
        }

        if (!engine.top) throw new Error("Buyer top network is not loaded.");

        const decision = await engine.requestConsent({
          peerOrigin: seller_origins.C,
          peerNetwork: "seller_a_b_c",
          targetUrl: `${seller_origins.A}, ${seller_origins.B}, ${seller_origins.C}`,
          label: "Sellers A, B, C",
        });

        if (decision !== "allow") {
          pushAudit({
            time: timeNowShort(),
            seller_id: "A/B/C",
            action: "consent",
            reason_code: "USER_DECLINED",
            request_id: rfq.rfq_id,
            state: "DECLINED",
            stock_before_after: "-",
          });
          phase = "DECLINED";
          progressBi(
            1,
            "Đã từ chối kết nối. Không gửi yêu cầu sang Seller.",
            "Permission declined. No requests sent to suppliers.",
          );
          renderAllDynamic();
          return;
        }

        pushAudit({
          time: timeNowShort(),
          seller_id: "A/B/C",
          action: "consent",
          reason_code: "USER_APPROVED",
          request_id: rfq.rfq_id,
          state: "ALLOWED",
          stock_before_after: "-",
        });

        // R05: Gate EVERY Seller behind manifest allowlist AND successful graph resolution.
        const allowedOrigins = Array.isArray(engine.top.manifest.allowed_peers)
          ? engine.top.manifest.allowed_peers
          : [];
        const allowedSet = new Set(allowedOrigins);
        const peerGates: PeerGateState[] = [];

        for (const peer of peerList) {
          if (!allowedSet.has(peer.origin)) {
            peerGates.push({
              peer,
              allowed: false,
              ready: false,
              reason: `Origin ${peer.origin} is not in allowed_peers`,
            });
            continue;
          }
          progressBi(
            1,
            `Đang kết nối Seller ${peer.id}…`,
            `Connecting to Seller ${peer.id}…`,
            true,
          );
          try {
            await engine.resolveRemote(
              `${peer.origin}/${peer.network}`,
              [`${engine.top.base}::${engine.top.network.name}`],
              null,
              engine.top.manifest,
              engine.top.base,
            );
            peerGates.push({ peer, allowed: true, ready: true });
          } catch (peerErr) {
            const pMsg = peerErr instanceof Error ? peerErr.message : String(peerErr);
            engine.trace.note("peer_unreachable", {
              peerOrigin: peer.origin,
              network: peer.network,
              reason: pMsg,
            });
            pushAudit({
              time: timeNowShort(),
              seller_id: peer.id,
              action: "graph",
              reason_code: "GRAPH_UNAVAILABLE",
              request_id: rfq.rfq_id,
              state: "BLOCKED",
              stock_before_after: "-",
            });
            peerGates.push({ peer, allowed: true, ready: false, reason: pMsg });
          }
        }

        const publishedInstructions =
          engine.top.network.getAgentSpec("buyer_coordinator")?.instructions ??
          "You coordinate the Material Rescue Buyer agent for Lan's bakery.";

        const discovery = await executeQuoteDiscovery({
          sessionId,
          rfq,
          peerGates,
          allowedOrigins,
          publishedInstructions,
          otariEnabled: otariStatus.configured && !chkDisableOtari?.checked,
          model: otariStatus.model,
          lang: getLang(),
          simulateMismatch: Boolean(chkMismatch?.checked),
          callLlm: callOtariProxyTool,
          onProgress: (vi, en) => progressBi(2, vi, en, true),
          onTrace: (kind, detail) => engine.trace.note(kind, detail),
        });

        lastUnavailableSellers = discovery.unavailableSellers;
        lastOtariResults = discovery.otariResults;
        lastVerificationStatus = discovery.verificationStatus;
        lastBlockedCode = discovery.blockedReasonCode;
        lastAgentReply = discovery.agentReply;

        if (discovery.otariCallAttempted) {
          pushAudit({
            time: timeNowShort(),
            seller_id: "OTARI",
            action: discovery.toolAuditReasonCode === "OTARI_ERROR" ? "fallback" : "tool_call",
            reason_code: discovery.toolAuditReasonCode,
            request_id: rfq.rfq_id,
            state:
              discovery.toolAuditReasonCode === "OTARI_ERROR"
                ? "FALLBACK"
                : discovery.verificationStatus,
            stock_before_after: discovery.lastModel,
          });
        }

        const evaluatedList: EvaluatedOffer[] = [];
        for (const { peer, quote } of discovery.quotes) {
          const check = discovery.otariResults.get(quote.quote_id);
          const evaluated = evaluateQuote(quote, activeBuyer, sessionDate);
          evaluatedList.push(evaluated);
          pushAudit({
            time: timeNowShort(),
            seller_id: peer.id,
            action: "quote",
            reason_code:
              check && !check.ok
                ? check.error_code ?? "DATA_MISMATCH"
                : evaluated.reason_code,
            request_id: rfq.rfq_id,
            state: check && !check.ok ? "BLOCKED" : evaluated.decision,
            stock_before_after: `${quote.available_kg} kg`,
          });
        }

        lastOffers = rankEvaluatedOffers(evaluatedList);
        policySnapshot = {
          on_hand_kg: activeBuyer.on_hand_kg,
          required_kg: activeBuyer.required_kg,
          allow_moq_surplus: activeBuyer.allow_moq_surplus,
        };
        phase = "QUOTES_READY";
        progressBi(
          2,
          discovery.validationBlocked
            ? "Phát hiện lỗi xác minh dữ liệu. Đã chặn duyệt."
            : "So sánh báo giá và chọn nhà cung cấp.",
          discovery.validationBlocked
            ? "Validation failed. Approval is blocked."
            : "Compare quotes and choose a supplier.",
        );
        renderAllDynamic();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (outcomeCard && outcomeContent) {
          outcomeCard.className = "card rolled-back";
          outcomeContent.innerHTML = `<span class="badge badge-err">ERROR</span><p>${escapeHtml(message)}</p>`;
        }
        progressBi(1, "Đã xảy ra lỗi khi tìm nguồn cung.", "Error while finding supply.");
      } finally {
        findBtn.classList.remove("busy");
        syncLayoutLocks();
      }
    });
  }

  renderAllDynamic();
}

void boot().catch(() =>
  progressBi(
    1,
    "Không tải được phiên. Hãy tải lại.",
    "Could not load the session. Please reload.",
  ),
);
