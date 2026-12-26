import type { BuyerRoleData, StatusResponse } from "../shared/contracts.js";
import { computeShortageKg, createSafeAuditEntry, type AuditEntry } from "./rules.js";
import type { SellerId } from "./otari-agent.js";

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ConfirmedOrderSummary {
  sellerId: SellerId;
  sellerOrigin: string;
  holdId: string;
  poNumber: string;
  qtyKg: number;
  unitPriceVnd: number;
  totalVnd: number;
  lotNo: string;
  certId: string;
  sellerAvailableKg: number | null;
  recoveredViaStatus?: boolean;
}

export interface UnknownTxRecord {
  sellerId: SellerId;
  sellerOrigin: string;
  action: "hold" | "confirm" | "release";
  holdId?: string;
  holdRequestId?: string;
  requestId: string;
  lockedQtyKg: number;
  tokenLost: boolean;
  reason: string;
  lastStatusState?: string;
  lastAvailableKg?: number | null;
}

export interface PersistedSessionSummary {
  version: 1;
  sessionId: string;
  phase: "CONFIRMED" | "ACTIVE_HOLD" | "UNKNOWN";
  updatedAt: number;
  confirmedOrder?: ConfirmedOrderSummary;
  unknownTx?: UnknownTxRecord;
  auditEntries: AuditEntry[];
}

export interface PolicySnapshot {
  on_hand_kg: number;
  required_kg: number;
  allow_moq_surplus: boolean;
}

export type PolicyStaleReason = null | "ENOUGH_STOCK" | "POLICY_CHANGED";

export type ReconciledOutcome =
  | {
      nextPhase: "CONFIRMED";
      holdId: string;
      poNumber: string;
      availableKg: number;
    }
  | {
      nextPhase: "ROLLED_BACK" | "EXPIRED";
      holdId?: string;
      availableKg: number;
      slotRestored: boolean;
    }
  | {
      nextPhase: "UNKNOWN";
      holdId?: string;
      availableKg: number;
      reasonCode:
        | "HOLD_ACTIVE_TOKEN_LOST"
        | "HOLD_STILL_ACTIVE"
        | "CONFIRMED_MISSING_PO"
        | "RECORD_NOT_FOUND_OR_PROCESS_LOST";
      tokenLost: boolean;
    };

export function getSessionStorageKey(origin: string, sessionId: string): string {
  return `material-rescue:v1:${origin}:${sessionId}`;
}

export function saveSessionSummary(
  storage: KeyValueStorage,
  origin: string,
  summary: PersistedSessionSummary,
): void {
  const safeSummary: PersistedSessionSummary = {
    version: 1,
    sessionId: summary.sessionId,
    phase: summary.phase,
    updatedAt: summary.updatedAt,
    auditEntries: summary.auditEntries.map(createSafeAuditEntry),
  };
  if (summary.confirmedOrder) {
    safeSummary.confirmedOrder = {
      sellerId: summary.confirmedOrder.sellerId,
      sellerOrigin: summary.confirmedOrder.sellerOrigin,
      holdId: summary.confirmedOrder.holdId,
      poNumber: summary.confirmedOrder.poNumber,
      qtyKg: summary.confirmedOrder.qtyKg,
      unitPriceVnd: summary.confirmedOrder.unitPriceVnd,
      totalVnd: summary.confirmedOrder.totalVnd,
      lotNo: summary.confirmedOrder.lotNo,
      certId: summary.confirmedOrder.certId,
      sellerAvailableKg: summary.confirmedOrder.sellerAvailableKg,
      recoveredViaStatus: summary.confirmedOrder.recoveredViaStatus,
    };
  }
  if (summary.unknownTx) {
    safeSummary.unknownTx = {
      sellerId: summary.unknownTx.sellerId,
      sellerOrigin: summary.unknownTx.sellerOrigin,
      action: summary.unknownTx.action,
      holdId: summary.unknownTx.holdId,
      holdRequestId: summary.unknownTx.holdRequestId,
      requestId: summary.unknownTx.requestId,
      lockedQtyKg: summary.unknownTx.lockedQtyKg,
      tokenLost: summary.unknownTx.tokenLost,
      reason: summary.unknownTx.reason,
      lastStatusState: summary.unknownTx.lastStatusState,
      lastAvailableKg: summary.unknownTx.lastAvailableKg,
    };
  }
  const serialized = JSON.stringify(safeSummary);
  if (serialized.includes("hold_token") || serialized.includes("otk_")) {
    throw new Error("Refusing to persist secret marker in session storage");
  }
  storage.setItem(getSessionStorageKey(origin, summary.sessionId), serialized);
}

export function loadSessionSummary(
  storage: KeyValueStorage,
  origin: string,
  sessionId: string,
): PersistedSessionSummary | null {
  try {
    const rawText = storage.getItem(getSessionStorageKey(origin, sessionId));
    if (!rawText) return null;
    if (rawText.includes("hold_token") || rawText.includes("otk_")) {
      return null;
    }
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1 || rec.sessionId !== sessionId) {
      return null;
    }
    if (rec.phase !== "CONFIRMED" && rec.phase !== "ACTIVE_HOLD" && rec.phase !== "UNKNOWN") {
      return null;
    }
    const auditRaw = Array.isArray(rec.auditEntries) ? rec.auditEntries : [];
    const auditEntries: AuditEntry[] = auditRaw
      .filter((a): a is AuditEntry => typeof a === "object" && a !== null && typeof (a as AuditEntry).action === "string")
      .map(createSafeAuditEntry);

    // Reload / second tab never possesses in-memory hold_token.
    // Convert ACTIVE_HOLD into UNKNOWN (tokenLost=true) to prevent duplicate purchases.
    if (rec.phase === "ACTIVE_HOLD") {
      const existing = rec.unknownTx as UnknownTxRecord | undefined;
      if (existing && typeof existing.sellerId === "string" && typeof existing.requestId === "string") {
        return {
          version: 1,
          sessionId,
          phase: "UNKNOWN",
          updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
          unknownTx: {
            ...existing,
            tokenLost: true,
            reason: "RELOADED_WITHOUT_TOKEN",
          },
          auditEntries,
        };
      }
      return null;
    }

    return {
      version: 1,
      sessionId,
      phase: rec.phase,
      updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
      confirmedOrder: rec.confirmedOrder as ConfirmedOrderSummary | undefined,
      unknownTx: rec.unknownTx as UnknownTxRecord | undefined,
      auditEntries,
    };
  } catch {
    return null;
  }
}

export function clearSessionSummary(
  storage: KeyValueStorage,
  origin: string,
  sessionId: string,
): void {
  storage.removeItem(getSessionStorageKey(origin, sessionId));
}

export function reconcileStatusOutcome(
  tx: UnknownTxRecord,
  status: StatusResponse,
): ReconciledOutcome {
  if (status.state === "CONFIRMED") {
    if (status.po_number && status.po_number.trim().length > 0) {
      return {
        nextPhase: "CONFIRMED",
        holdId: status.hold_id ?? tx.holdId ?? "",
        poNumber: status.po_number,
        availableKg: status.available_kg,
      };
    }
    return {
      nextPhase: "UNKNOWN",
      holdId: status.hold_id ?? tx.holdId,
      availableKg: status.available_kg,
      reasonCode: "CONFIRMED_MISSING_PO",
      tokenLost: tx.tokenLost,
    };
  }

  if (status.state === "ROLLED_BACK" || status.state === "EXPIRED") {
    return {
      nextPhase: status.state,
      holdId: status.hold_id ?? tx.holdId,
      availableKg: status.available_kg,
      slotRestored: status.slot_restored,
    };
  }

  if (status.state === "HOLD") {
    return {
      nextPhase: "UNKNOWN",
      holdId: status.hold_id ?? tx.holdId,
      availableKg: status.available_kg,
      reasonCode: tx.action === "hold" || tx.tokenLost ? "HOLD_ACTIVE_TOKEN_LOST" : "HOLD_STILL_ACTIVE",
      tokenLost: tx.action === "hold" || tx.tokenLost,
    };
  }

  return {
    nextPhase: "UNKNOWN",
    holdId: tx.holdId,
    availableKg: status.available_kg,
    reasonCode: "RECORD_NOT_FOUND_OR_PROCESS_LOST",
    tokenLost: tx.tokenLost,
  };
}

export function isPolicyStale(
  snapshot: PolicySnapshot | null,
  currentBuyer: BuyerRoleData,
): PolicyStaleReason {
  if (!snapshot) return null;
  if (computeShortageKg(currentBuyer.required_kg, currentBuyer.on_hand_kg) <= 0) {
    return "ENOUGH_STOCK";
  }
  if (
    currentBuyer.on_hand_kg !== snapshot.on_hand_kg ||
    currentBuyer.required_kg !== snapshot.required_kg ||
    currentBuyer.allow_moq_surplus !== snapshot.allow_moq_surplus
  ) {
    return "POLICY_CHANGED";
  }
  return null;
}

export function formatConfirmedStockChange(
  action: "hold" | "confirm" | "release" | "rollback",
  availableKg: number | undefined,
  lockedQtyKg: number,
): string {
  if (typeof availableKg !== "number" || !Number.isFinite(availableKg) || availableKg < 0) {
    return "unknown";
  }
  if (action === "hold") {
    return `${availableKg + lockedQtyKg} → ${availableKg} kg`;
  }
  if (action === "confirm") {
    return `${availableKg} → ${availableKg} kg`;
  }
  return `${Math.max(0, availableKg - lockedQtyKg)} → ${availableKg} kg`;
}
