import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord, type BuyerRoleData, type SellerRoleData } from "../shared/contracts.js";

function assertString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Invalid string field: ${key}`);
  }
  return val;
}

function assertNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Invalid number field: ${key}`);
  }
  return val;
}

function assertBoolean(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new Error(`Invalid boolean field: ${key}`);
  }
  return val;
}

function main(): void {
  const root = process.cwd();
  const fixturePath = resolve(root, "specs", "fixtures.json");
  const raw: unknown = JSON.parse(readFileSync(fixturePath, "utf8"));

  if (!isRecord(raw) || !isRecord(raw.buyer) || !isRecord(raw.common) || !Array.isArray(raw.sellers)) {
    throw new Error("Invalid specs/fixtures.json structure");
  }

  const outDir = resolve(root, "dist", "data");
  mkdirSync(outDir, { recursive: true });

  const buyerData: BuyerRoleData = {
    required_kg: assertNumber(raw.buyer, "required_kg"),
    on_hand_kg: assertNumber(raw.buyer, "on_hand_kg"),
    cap_vnd_per_kg: assertNumber(raw.buyer, "cap_vnd_per_kg"),
    allow_moq_surplus: assertBoolean(raw.buyer, "allow_moq_surplus"),
    material_code: assertString(raw.common, "material_code"),
    material_label: "Bột mì làm bánh mì · A1",
    zone: assertString(raw.common, "zone"),
    grade: assertString(raw.common, "grade"),
    standard: assertString(raw.common, "standard"),
    deadline: assertString(raw.common, "deadline"),
  };

  writeFileSync(resolve(outDir, "buyer.json"), JSON.stringify(buyerData, null, 2), "utf8");

  const ttlSeconds = assertNumber(raw.common, "ttl_seconds");
  for (const item of raw.sellers) {
    if (!isRecord(item)) {
      throw new Error("Invalid seller entry in fixtures.json");
    }
    const sellerId = assertString(item, "seller_id");
    const sellerData: SellerRoleData = {
      seller_id: sellerId,
      material_code: buyerData.material_code,
      zone: buyerData.zone,
      grade: buyerData.grade,
      standard: buyerData.standard,
      ttl_seconds: ttlSeconds,
      unit_price_vnd: assertNumber(item, "unit_price_vnd"),
      moq_kg: assertNumber(item, "moq_kg"),
      eta: assertString(item, "eta"),
      initial_available_kg: assertNumber(item, "available_kg"),
    };
    writeFileSync(
      resolve(outDir, `seller-${sellerId}.json`),
      JSON.stringify(sellerData, null, 2),
      "utf8",
    );
  }

  console.log("Split specs/fixtures.json into role-specific files in dist/data/");
}

main();
