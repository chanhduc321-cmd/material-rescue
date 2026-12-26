import {
  toVietnamTimestamp,
  type BuyerRoleData,
  type OtariNormalization,
  type QuoteResponse,
  type RfqPayload,
} from "../shared/contracts.js";

export type OfferDecision = "RECOMMENDED" | "REQUIRES_APPROVAL" | "REJECTED";

export interface EvaluatedOffer {
  quote: QuoteResponse;
  decision: OfferDecision;
  reason_code: string;
  reason_text: string;
  order_qty_kg: number;
  surplus_kg: number;
  total_vnd: number;
  early_minutes: number;
  delta_vnd_vs_top: number;
}

export interface OtariValidationResult {
  ok: boolean;
  mode: "OTARI" | "FALLBACK";
  otari_verified: boolean;
  normalized_name: string;
  normalized_unit: string;
  error_code?: "DATA_MISMATCH" | "FALLBACK_MISSING_FIELDS";
  reason: string;
}

export function computeShortageKg(requiredKg: number, onHandKg: number): number {
  return Math.max(0, requiredKg - onHandKg);
}

export function buildMinimalRfq(
  buyer: BuyerRoleData,
  sessionDate: string,
  rfqId: string,
): RfqPayload | null {
  const shortageKg = computeShortageKg(buyer.required_kg, buyer.on_hand_kg);
  if (shortageKg <= 0) {
    return null;
  }

  // Construct a brand-new object strictly matching the 6-field RFQ allowlist.
  // Never serialize or spread Buyer private state (on_hand_kg, required_kg, cap, audit).
  return {
    rfq_id: rfqId,
    material_code: buyer.material_code,
    qty_kg: shortageKg,
    delivery_deadline: toVietnamTimestamp(sessionDate, buyer.deadline),
    delivery_zone: buyer.zone,
    required_qc: {
      grade: buyer.grade,
      standard: buyer.standard,
      coa_required: true,
    },
  };
}

function rejectOffer(
  quote: QuoteResponse,
  shortageKg: number,
  reason_code: string,
  reason_text: string,
  early_minutes: number,
): EvaluatedOffer {
  const order_qty_kg = Math.max(shortageKg, quote.moq_kg);
  const surplus_kg = Math.max(0, order_qty_kg - shortageKg);
  return {
    quote,
    decision: "REJECTED",
    reason_code,
    reason_text,
    order_qty_kg,
    surplus_kg,
    total_vnd: order_qty_kg * quote.unit_price_vnd,
    early_minutes,
    delta_vnd_vs_top: 0,
  };
}

export function evaluateQuote(
  quote: QuoteResponse,
  buyer: BuyerRoleData,
  sessionDate: string,
): EvaluatedOffer {
  const shortageKg = computeShortageKg(buyer.required_kg, buyer.on_hand_kg);
  const deadlineMs = Date.parse(toVietnamTimestamp(sessionDate, buyer.deadline));
  const etaMs = Date.parse(quote.eta);
  const earlyMinutes = Number.isFinite(etaMs) ? Math.round((deadlineMs - etaMs) / 60000) : 0;

  if (!quote.material_code || quote.material_code !== buyer.material_code) {
    return rejectOffer(quote, shortageKg, "MATERIAL_MISMATCH", "Mã nguyên liệu không khớp yêu cầu.", earlyMinutes);
  }
  if (!quote.zone || quote.zone !== buyer.zone) {
    return rejectOffer(quote, shortageKg, "ZONE_MISMATCH", `Sai vùng giao (${quote.zone} != ${buyer.zone}).`, earlyMinutes);
  }
  if (!quote.grade || quote.grade !== buyer.grade) {
    return rejectOffer(quote, shortageKg, "GRADE_MISMATCH", `Sai chất lượng/grade (${quote.grade} != ${buyer.grade}).`, earlyMinutes);
  }
  if (!quote.standard || quote.standard !== buyer.standard) {
    return rejectOffer(quote, shortageKg, "STANDARD_MISMATCH", `Không đạt tiêu chuẩn (${quote.standard} != ${buyer.standard}).`, earlyMinutes);
  }

  // COA must exist, match lot_no, be VALID, and remain valid strictly past delivery ETA.
  if (
    !quote.coa ||
    !quote.coa.cert_id ||
    !quote.coa.lot_no ||
    quote.coa.lot_no !== quote.lot_no ||
    quote.coa.status !== "VALID" ||
    !(Date.parse(quote.coa.expires_at) > etaMs)
  ) {
    return rejectOffer(
      quote,
      shortageKg,
      "COA_INVALID",
      "Thiếu COA hợp lệ đúng số lô hoặc COA hết hạn trước giờ giao.",
      earlyMinutes,
    );
  }

  // Strictly before deadline: exact 11:00 is rejected.
  if (!Number.isFinite(etaMs) || !(etaMs < deadlineMs)) {
    return rejectOffer(
      quote,
      shortageKg,
      "DEADLINE_EXCEEDED",
      `Giao trễ hạn (ETA ${quote.eta} không sớm hơn ${buyer.deadline}).`,
      earlyMinutes,
    );
  }

  // Hard unit price cap: 55000 passes, 55001 fails.
  if (quote.unit_price_vnd > buyer.cap_vnd_per_kg) {
    return rejectOffer(
      quote,
      shortageKg,
      "PRICE_CAP_EXCEEDED",
      `Vượt trần giá (${quote.unit_price_vnd.toLocaleString("vi-VN")}đ/kg > ${buyer.cap_vnd_per_kg.toLocaleString("vi-VN")}đ/kg).`,
      earlyMinutes,
    );
  }

  const orderQtyKg = Math.max(shortageKg, quote.moq_kg);
  const surplusKg = Math.max(0, orderQtyKg - shortageKg);
  const totalVnd = orderQtyKg * quote.unit_price_vnd;

  if (quote.available_kg < orderQtyKg) {
    return rejectOffer(
      quote,
      shortageKg,
      "INSUFFICIENT_STOCK",
      `Không đủ tồn kho (${quote.available_kg} kg < ${orderQtyKg} kg).`,
      earlyMinutes,
    );
  }

  if (surplusKg > 0) {
    if (!buyer.allow_moq_surplus) {
      return rejectOffer(
        quote,
        shortageKg,
        "MOQ_CONFLICT",
        `MOQ ${quote.moq_kg} kg gây dư ${surplusKg} kg trong khi chính sách đang cấm mua dư.`,
        earlyMinutes,
      );
    }
    return {
      quote,
      decision: "REQUIRES_APPROVAL",
      reason_code: "REQUIRES_APPROVAL",
      reason_text: `Đạt giờ và giá/kg nhưng MOQ ${quote.moq_kg} kg gây dư ${surplusKg} kg (tổng ${totalVnd.toLocaleString("vi-VN")}đ). Cần người mua duyệt riêng.`,
      order_qty_kg: orderQtyKg,
      surplus_kg: surplusKg,
      total_vnd: totalVnd,
      early_minutes: earlyMinutes,
      delta_vnd_vs_top: 0,
    };
  }

  return {
    quote,
    decision: "RECOMMENDED",
    reason_code: "ELIGIBLE",
    reason_text: `Đề xuất ${orderQtyKg} kg, về sớm ${earlyMinutes} phút trước hạn, tổng ${totalVnd.toLocaleString("vi-VN")}đ.`,
    order_qty_kg: orderQtyKg,
    surplus_kg: 0,
    total_vnd: totalVnd,
    early_minutes: earlyMinutes,
    delta_vnd_vs_top: 0,
  };
}

const DECISION_PRIORITY: Record<OfferDecision, number> = {
  RECOMMENDED: 0,
  REQUIRES_APPROVAL: 1,
  REJECTED: 2,
};

export function rankEvaluatedOffers(offers: EvaluatedOffer[]): EvaluatedOffer[] {
  const sorted = [...offers].sort((a, b) => {
    const rankDiff = DECISION_PRIORITY[a.decision] - DECISION_PRIORITY[b.decision];
    if (rankDiff !== 0) return rankDiff;
    if (a.total_vnd !== b.total_vnd) return a.total_vnd - b.total_vnd;
    return Date.parse(a.quote.eta) - Date.parse(b.quote.eta);
  });

  const top = sorted.find((o) => o.decision !== "REJECTED") ?? sorted[0];
  const topTotal = top ? top.total_vnd : 0;

  return sorted.map((offer) => ({
    ...offer,
    delta_vnd_vs_top: offer.total_vnd - topTotal,
  }));
}

export function validateOtariNormalization(
  otari: OtariNormalization | null,
  quote: QuoteResponse,
  fallbackMode: boolean,
): OtariValidationResult {
  if (fallbackMode || otari === null) {
    const hasStructuredFields =
      quote.material_code.trim().length > 0 &&
      quote.grade.trim().length > 0 &&
      quote.standard.trim().length > 0 &&
      quote.lot_no.trim().length > 0 &&
      quote.raw_description.trim().length > 0 &&
      quote.raw_unit.trim().toLowerCase() === "kg";
    if (!hasStructuredFields) {
      return {
        ok: false,
        mode: "FALLBACK",
        otari_verified: false,
        normalized_name: quote.material_code,
        normalized_unit: quote.raw_unit,
        error_code: "FALLBACK_MISSING_FIELDS",
        reason: "Chế độ dự phòng (không có Otari) nhưng thiếu trường chuẩn bắt buộc hoặc đơn vị không phải kg.",
      };
    }
    return {
      ok: true,
      mode: "FALLBACK",
      otari_verified: false,
      normalized_name: `${quote.material_code} (${quote.grade})`,
      normalized_unit: "kg",
      reason: "Chế độ dự phòng khi không gọi model Otari (KHÔNG tính là test Otari đạt).",
    };
  }

  if (otari.offer_id !== quote.quote_id) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Mã offer_id từ Otari không khớp báo giá gốc (${otari.offer_id} != ${quote.quote_id}).`,
    };
  }

  if (otari.normalized_unit.trim().toLowerCase() !== "kg") {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Đơn vị chuẩn hóa không khớp (${otari.normalized_unit} != kg).`,
    };
  }

  const trimmedName = otari.normalized_name.trim();
  if (trimmedName.length === 0) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: "Tên chuẩn hóa từ Otari rỗng.",
    };
  }

  const lowerName = trimmedName.toLowerCase();
  const codeMatches = lowerName.match(/nvl-[a-z0-9-]+/g) ?? [];
  const expectedCodeLower = quote.material_code.toLowerCase();
  if (codeMatches.some((c) => c !== expectedCodeLower)) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Mã nguyên liệu trong tên chuẩn hóa mâu thuẫn dữ liệu gốc (${trimmedName}).`,
    };
  }

  if (quote.grade.toUpperCase() === "A1" && /\b(?:grade\s+)?(a2|a3|b1|b2|c1)\b/i.test(trimmedName)) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Grade trong tên chuẩn hóa mâu thuẫn grade gốc (${quote.grade}).`,
    };
  }

  const domainAnchors = ["flour", "bột mì", "bot mi", "a1", expectedCodeLower];
  if (!domainAnchors.some((anchor) => lowerName.includes(anchor))) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Tên chuẩn hóa không khớp mặt hàng/grade gốc (${trimmedName}).`,
    };
  }

  if (otari.unit_price_vnd !== undefined && otari.unit_price_vnd !== quote.unit_price_vnd) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Đơn giá từ Otari lệch dữ liệu gốc (${otari.unit_price_vnd} != ${quote.unit_price_vnd}).`,
    };
  }

  if (otari.qty_kg !== undefined && otari.qty_kg < quote.moq_kg) {
    return {
      ok: false,
      mode: "OTARI",
      otari_verified: false,
      normalized_name: otari.normalized_name,
      normalized_unit: otari.normalized_unit,
      error_code: "DATA_MISMATCH",
      reason: `Số lượng từ Otari thấp hơn MOQ gốc (${otari.qty_kg} < ${quote.moq_kg}).`,
    };
  }

  return {
    ok: true,
    mode: "OTARI",
    otari_verified: true,
    normalized_name: trimmedName,
    normalized_unit: otari.normalized_unit.trim(),
    reason: otari.reason,
  };
}

export interface ExpectedHoldApproval {
  sellerId: string;
  quoteId: string;
  orderQtyKg: number;
  unitPriceVnd: number;
  totalVnd: number;
  eta: string;
  lotNo: string;
  certId: string;
}

export type HoldApprovalValidation =
  | { ok: true }
  | { ok: false; code: "HOLD_VALIDATION_MISMATCH"; reasons: string[] };

export function validateHoldMatchesApproval(
  hold: {
    seller_id?: string;
    quote_id?: string;
    state: string;
    locked_qty_kg: number;
    unit_price_vnd: number;
    total_vnd: number;
    eta: string;
    lot_no: string;
    issued_at: string;
    expires_at: string;
    coa: { cert_id: string; lot_no: string; status: string; expires_at: string };
  },
  expected: ExpectedHoldApproval,
): HoldApprovalValidation {
  const reasons: string[] = [];

  if (hold.state !== "HOLD") {
    reasons.push(`state ${hold.state} != HOLD`);
  }
  if (hold.seller_id !== undefined && hold.seller_id !== expected.sellerId) {
    reasons.push(`seller_id ${hold.seller_id} != ${expected.sellerId}`);
  }
  if (hold.quote_id !== undefined && hold.quote_id !== expected.quoteId) {
    reasons.push(`quote_id ${hold.quote_id} != ${expected.quoteId}`);
  }
  if (hold.locked_qty_kg !== expected.orderQtyKg) {
    reasons.push(`locked_qty_kg ${hold.locked_qty_kg} != ${expected.orderQtyKg}`);
  }
  if (hold.unit_price_vnd !== expected.unitPriceVnd) {
    reasons.push(`unit_price_vnd ${hold.unit_price_vnd} != ${expected.unitPriceVnd}`);
  }
  if (hold.total_vnd !== expected.totalVnd) {
    reasons.push(`total_vnd ${hold.total_vnd} != ${expected.totalVnd}`);
  }
  if (hold.total_vnd !== hold.locked_qty_kg * hold.unit_price_vnd) {
    reasons.push(`total_vnd ${hold.total_vnd} != locked_qty_kg * unit_price_vnd (${hold.locked_qty_kg * hold.unit_price_vnd})`);
  }
  if (hold.lot_no !== expected.lotNo) {
    reasons.push(`lot_no ${hold.lot_no} != ${expected.lotNo}`);
  }
  if (hold.eta !== expected.eta) {
    reasons.push(`eta ${hold.eta} != ${expected.eta}`);
  }
  const etaMs = Date.parse(hold.eta);
  const coaExpMs = Date.parse(hold.coa.expires_at);
  if (
    hold.coa.cert_id !== expected.certId ||
    hold.coa.lot_no !== hold.lot_no ||
    hold.coa.status !== "VALID" ||
    !(Number.isFinite(coaExpMs) && Number.isFinite(etaMs) && coaExpMs > etaMs)
  ) {
    reasons.push("coa does not match approved cert/lot/VALID status or expires before ETA");
  }
  const issuedMs = Date.parse(hold.issued_at);
  const expiresMs = Date.parse(hold.expires_at);
  if (!(Number.isFinite(issuedMs) && Number.isFinite(expiresMs) && expiresMs > issuedMs)) {
    reasons.push("expires_at must be strictly after issued_at");
  }

  if (reasons.length > 0) {
    return { ok: false, code: "HOLD_VALIDATION_MISMATCH", reasons };
  }
  return { ok: true };
}

export interface PitchBMetrics {
  estimated_loaves: number;
  usd_approx: number;
  delta_usd_approx: number;
}

// Each illustrative metric is rounded separately from raw VND/kg values.
export function computePitchBMetrics(
  shortageKg: number,
  totalVnd: number,
  deltaVnd: number,
): PitchBMetrics {
  return {
    estimated_loaves: Math.round(shortageKg / 0.08),
    usd_approx: Math.round(totalVnd / 26000),
    delta_usd_approx: Math.round(deltaVnd / 26000),
  };
}

export interface AuditEntry {
  time: string;
  seller_id: string;
  action: string;
  reason_code: string;
  request_id: string;
  state: string;
  stock_before_after: string;
}

// Constructs an audit record with an explicit allowlist so hold_token or secrets can never leak.
export function createSafeAuditEntry(entry: AuditEntry): AuditEntry {
  return {
    time: entry.time,
    seller_id: entry.seller_id,
    action: entry.action,
    reason_code: entry.reason_code,
    request_id: entry.request_id,
    state: entry.state,
    stock_before_after: entry.stock_before_after,
  };
}

export interface DecisionExplanationOptions {
  allowMoqSurplus: boolean;
  rolledBackSellerId?: string;
  rollbackReason?: string;
  unavailableSellers?: Array<{ seller_id: string; reason: string }>;
  lang?: "vi" | "en";
}

// F05: Deterministic grounded explanation bullets built strictly from live quotes and events.
export function buildDecisionExplanation(
  offers: EvaluatedOffer[],
  options: DecisionExplanationOptions,
): string[] {
  const en = options.lang === "en";
  const lines: string[] = [];
  const unavailable = options.unavailableSellers ?? [];

  if (options.rolledBackSellerId) {
    const rbReason = options.rollbackReason ?? "COA_INVALID_AT_CONFIRM";
    lines.push(
      en
        ? `Seller ${options.rolledBackSellerId} could not confirm (${rbReason}) and restored stock. No PO was created.`
        : `Seller ${options.rolledBackSellerId} không thể chốt PO (${rbReason}) và đã hoàn tồn về kho khả dụng. Không có PO nào được tạo.`,
    );
  }

  for (const u of unavailable) {
    lines.push(
      en
        ? `Seller ${u.seller_id} is unavailable (${u.reason}).`
        : `Seller ${u.seller_id} tạm không phản hồi báo giá (${u.reason}).`,
    );
  }

  const topRec = offers.find((o) => o.decision === "RECOMMENDED" && o.quote.seller_id !== options.rolledBackSellerId);
  const offerB = offers.find((o) => o.quote.seller_id === "B");
  const offerA = offers.find((o) => o.quote.seller_id === "A");
  const rolledOffer = options.rolledBackSellerId
    ? offers.find((o) => o.quote.seller_id === options.rolledBackSellerId)
    : undefined;

  if (topRec && !options.rolledBackSellerId) {
    lines.push(
      en
        ? `Seller ${topRec.quote.seller_id} meets the requirement, delivers ${topRec.early_minutes} min early, exact ${topRec.order_qty_kg} kg (VND ${topRec.total_vnd.toLocaleString("en-US")}).`
        : `Seller ${topRec.quote.seller_id} dự kiến đến sớm ${topRec.early_minutes} phút so với hạn, giao đúng ${topRec.order_qty_kg} kg (tổng ${topRec.total_vnd.toLocaleString("vi-VN")}đ).`,
    );
    if (offerA && offerA.reason_code === "DEADLINE_EXCEEDED") {
      lines.push(
        en
          ? `Seller A is rejected (DEADLINE_EXCEEDED).`
          : `Seller A bị loại vì giao trễ hạn (DEADLINE_EXCEEDED).`,
      );
    }
    if (offerB && offerB.decision === "REQUIRES_APPROVAL" && offerB.quote.seller_id !== topRec.quote.seller_id) {
      const diffVnd = offerB.total_vnd - topRec.total_vnd;
      const diffPitch = computePitchBMetrics(topRec.order_qty_kg, topRec.total_vnd, diffVnd);
      const unitDiff = topRec.quote.unit_price_vnd - offerB.quote.unit_price_vnd;
      lines.push(
        en
          ? `Seller ${topRec.quote.seller_id} is VND ${unitDiff.toLocaleString("en-US")}/kg higher than B, but saves VND ${diffVnd.toLocaleString("en-US")} (approx. $${diffPitch.delta_usd_approx}) vs buying ${offerB.surplus_kg} kg surplus at B.`
          : `Seller ${topRec.quote.seller_id} đắt hơn ${unitDiff.toLocaleString("vi-VN")}đ/kg nhưng tiết kiệm ${diffVnd.toLocaleString("vi-VN")}đ (≈ $${diffPitch.delta_usd_approx}) so với mua dư ${offerB.surplus_kg} kg ở B.`,
      );
    }
    return lines;
  }

  const approvable = offers.filter(
    (o) => o.decision === "REQUIRES_APPROVAL" && o.quote.seller_id !== options.rolledBackSellerId,
  );
  if (approvable.length > 0 && options.allowMoqSurplus) {
    const alt = approvable[0]!;
    const altPitch = computePitchBMetrics(alt.order_qty_kg, alt.total_vnd, 0);
    const diffText =
      rolledOffer
        ? en
          ? ` Extra cost: VND ${(alt.total_vnd - rolledOffer.total_vnd).toLocaleString("en-US")} (approx. $${Math.round((alt.total_vnd - rolledOffer.total_vnd) / 26000)}) vs ${rolledOffer.quote.seller_id}.`
          : ` Chi thêm ${(alt.total_vnd - rolledOffer.total_vnd).toLocaleString("vi-VN")}đ (≈ $${Math.round((alt.total_vnd - rolledOffer.total_vnd) / 26000)}) so với phương án ${rolledOffer.quote.seller_id}.`
        : "";
    lines.push(
      en
        ? `Alternative: Seller ${alt.quote.seller_id} for ${alt.order_qty_kg} kg (${alt.surplus_kg} kg surplus), total VND ${alt.total_vnd.toLocaleString("en-US")} (approx. $${altPitch.usd_approx}).${diffText} Nothing reserved — awaiting separate approval.`
        : `Đề xuất lại Seller ${alt.quote.seller_id}: ${alt.order_qty_kg} kg (dư ${alt.surplus_kg} kg), tổng ${alt.total_vnd.toLocaleString("vi-VN")}đ (≈ $${altPitch.usd_approx}).${diffText} Chưa giữ hàng — chờ người mua duyệt riêng.`,
    );
    return lines;
  }

  if (offers.length > 0 || unavailable.length > 0) {
    const reasons = offers.map(
      (o) =>
        `Seller ${o.quote.seller_id}: ${
          o.quote.seller_id === options.rolledBackSellerId
            ? options.rollbackReason ?? "ROLLED_BACK"
            : o.reason_code
        }`,
    );
    for (const u of unavailable) {
      reasons.push(`Seller ${u.seller_id}: SELLER_UNAVAILABLE`);
    }
    lines.push(
      en
        ? `No eligible option (${reasons.join("; ")}). Buyer stopped without relaxing quality, deadline, or surplus policy.`
        : `Không có phương án hợp lệ (${reasons.join("; ")}). Buyer dừng lại — không tự nới yêu cầu chất lượng, thời hạn hay chính sách cấm mua dư.`,
    );
  }

  return lines;
}
