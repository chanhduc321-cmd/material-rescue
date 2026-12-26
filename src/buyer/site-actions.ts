import { isRecord } from "../shared/contracts.js";

interface ActionRegistrar {
  register(definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    effect: "read" | "write" | "irreversible";
    availability: "local-only" | "bridge" | "top-level";
    callerOrigins: string[];
    execute(): Promise<Record<string, unknown>>;
  }): void;
}

export function registerActions(actions: ActionRegistrar): void {
  actions.register({
    name: "get_shortage_plan",
    description:
      "Read non-private material coordination metadata (material_code, expected_unit, reference_sellers) without exposing Buyer shortage, deadline, zone, stock, or price cap.",
    effect: "read",
    availability: "local-only",
    callerOrigins: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    async execute() {
      const res = await fetch("/api/buyer-config");
      if (!res.ok) {
        return { ok: false, reason: `HTTP_${res.status}` };
      }
      const raw: unknown = await res.json();
      if (!isRecord(raw) || !isRecord(raw.buyer)) {
        return { ok: false, reason: "INVALID_BUYER_CONFIG" };
      }
      const b = raw.buyer;
      return {
        ok: true,
        material_code: typeof b.material_code === "string" ? b.material_code : "",
        expected_unit: "kg",
        reference_sellers: ["A", "B", "C"],
      };
    },
  });
}
