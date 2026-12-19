import { z } from "zod";

export class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const fail = (status, message) => {
  throw new AppError(status, message);
};

// All operands are nonnegative integers. BigInt avoids precision loss in products.
export const roundedRatio = (a, b, d) =>
  Number((BigInt(a) * BigInt(b) + BigInt(d) / 2n) / BigInt(d));

export const id = z.string().regex(/^[a-f0-9]{24}$/i, "Invalid record ID");
export const money = z.number().int().min(0).max(100000000);

export const SKU_REGEX = /^[A-Z0-9][A-Z0-9_-]{1,39}$/;

export function normalizeSku(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "-");
  return cleaned;
}

export function cleanCodeSegment(raw, fallback = "GEN", maxLen = 4) {
  const cleaned = String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return (cleaned.slice(0, maxLen) || fallback).toUpperCase();
}

export function deriveShopCode(shopName, shopId = "") {
  const words = String(shopName || "")
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    const initials = words
      .map((w) => w[0])
      .join("")
      .slice(0, 4);
    if (initials.length >= 2) return initials;
  }
  const single = cleanCodeSegment(words[0] || "", "", 4);
  if (single.length >= 2) return single;
  const suffix = String(shopId || "")
    .slice(-3)
    .toUpperCase();
  return `SH${suffix || "1"}`.slice(0, 4);
}

export function buildSku({ shopCode, categoryName, productName, seq }) {
  const s = cleanCodeSegment(shopCode, "SHOP", 4);
  const c = cleanCodeSegment(categoryName, "GEN", 3);
  const p = cleanCodeSegment(productName, "PRD", 4);
  const n = String(Math.max(1, Number(seq) || 1)).padStart(4, "0");
  return `${s}-${c}-${p}-${n}`;
}

export function colomboDayRange(dateStr) {
  const start = new Date(`${dateStr}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 86400000);
  return { start, end };
}

export function colomboTodayString(now = new Date()) {
  return now.toLocaleDateString("en-CA", { timeZone: "Asia/Colombo" });
}

export function colomboMonthStart(now = new Date()) {
  const today = colomboTodayString(now);
  return new Date(`${today.slice(0, 7)}-01T00:00:00+05:30`);
}

export const imageSchema = z
  .object({
    source: z.enum(["default", "url", "upload"]),
    url: z.string().max(2000).default(""),
    path: z.string().max(500).default(""),
  })
  .superRefine((v, ctx) => {
    if (v.source !== "default") {
      try {
        const u = new URL(v.url);
        if (u.protocol !== "https:" || u.username || u.password) throw Error();
      } catch {
        ctx.addIssue({
          code: "custom",
          message: "Use a direct HTTPS image URL",
        });
      }
    }
  });

export const DEFAULT_UNITS = [
  {
    symbol: "piece",
    name: "Piece",
    allowDecimal: false,
    isDefault: true,
    legacy: false,
  },
  {
    symbol: "kg",
    name: "Kilogram (kg)",
    allowDecimal: true,
    isDefault: true,
    legacy: false,
  },
  {
    symbol: "litre",
    name: "Litre (L)",
    allowDecimal: true,
    isDefault: true,
    legacy: false,
  },
  {
    symbol: "pack",
    name: "Pack",
    allowDecimal: false,
    isDefault: true,
    legacy: false,
  },
  {
    symbol: "g",
    name: "Gram (g · legacy)",
    allowDecimal: true,
    isDefault: true,
    legacy: true,
  },
];

export const DEFAULT_UNIT_SYMBOLS = DEFAULT_UNITS.map((u) => u.symbol);

export const UNIT_SYMBOL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,23}$/;

export function normalizeTextKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function unitRequiresWholeNumber(unitSymbol, customUnitMap = null) {
  if (["piece", "pack"].includes(unitSymbol)) return true;
  if (["kg", "g", "litre"].includes(unitSymbol)) return false;
  if (customUnitMap) {
    const custom =
      customUnitMap instanceof Map
        ? customUnitMap.get(String(unitSymbol || "").toLowerCase())
        : customUnitMap[String(unitSymbol || "").toLowerCase()];
    if (custom) return !custom.allowDecimal;
  }
  return true;
}

export const productSchema = z.object({
  name: z.string().trim().min(1).max(160),
  barcode: z.string().trim().max(80).default(""),
  sku: z
    .string()
    .trim()
    .max(40)
    .default("")
    .transform(normalizeSku)
    .refine(
      (v) => !v || SKU_REGEX.test(v),
      "SKU must be 2–40 characters using A-Z, 0-9, '-' or '_'",
    ),
  brand: z.string().trim().max(80).default(""),
  unit: z
    .string()
    .trim()
    .min(1)
    .max(24)
    .regex(UNIT_SYMBOL_REGEX, "Invalid unit symbol")
    .default("piece"),
  categoryId: id.nullable().default(null),
  priceMinor: money,
  costMinor: money.default(0),
  taxBps: z.number().int().min(0).max(10000).default(0),
  minStockMilli: z.number().int().min(0).max(1000000000).default(5000),
  image: imageSchema.default({ source: "default", url: "", path: "" }),
  active: z.boolean().default(true),
});

export const saleSchema = z.object({
  key: z.string().uuid(),
  items: z
    .array(
      z.object({
        productId: id,
        qtyMilli: z.number().int().min(1).max(100000000),
      }),
    )
    .min(1)
    .max(100),
  discountBps: z.number().int().min(0).max(10000).default(0),
  paymentMethod: z.enum(["cash", "card"]),
  receivedMinor: money.default(0),
});

export function calculateSale(products, items, discountBps = 0, customUnitMap = null) {
  const seen = new Set();
  const lines = items.map((item) => {
    if (seen.has(item.productId)) fail(400, "Duplicate product in cart");
    seen.add(item.productId);
    const p = products.find((p) => String(p._id) === item.productId);
    if (!p || !p.active) fail(400, "A product is unavailable");
    if (unitRequiresWholeNumber(p.unit, customUnitMap) && item.qtyMilli % 1000 !== 0)
      fail(400, `Quantities for unit "${p.unit}" must be whole numbers`);
    if (p.stockMilli < item.qtyMilli)
      fail(409, `Insufficient stock: ${p.name}`);
    const subtotalMinor = roundedRatio(p.priceMinor, item.qtyMilli, 1000);
    const discountMinor = roundedRatio(subtotalMinor, discountBps, 10000);
    const taxMinor = roundedRatio(
      subtotalMinor - discountMinor,
      p.taxBps,
      10000,
    );
    return {
      productId: p._id,
      name: p.name,
      barcode: p.barcode || "",
      sku: p.sku || "",
      unit: p.unit,
      qtyMilli: item.qtyMilli,
      refundedQtyMilli: 0,
      priceMinor: p.priceMinor,
      costMinor: p.costMinor,
      taxBps: p.taxBps,
      subtotalMinor,
      discountMinor,
      taxMinor,
      totalMinor: subtotalMinor - discountMinor + taxMinor,
    };
  });
  const sum = (k) => lines.reduce((s, l) => s + l[k], 0);
  const totalMinor = sum("totalMinor");
  if (!Number.isSafeInteger(totalMinor) || totalMinor > 100000000)
    fail(400, "Bill exceeds LKR 1,000,000 limit");
  return {
    lines,
    subtotalMinor: sum("subtotalMinor"),
    discountMinor: sum("discountMinor"),
    taxMinor: sum("taxMinor"),
    totalMinor,
  };
}

export function calculateShiftExpected(shift) {
  return (
    (shift.openingCashMinor || 0) +
    (shift.cashSalesMinor || 0) -
    (shift.cashRefundsMinor || 0) +
    (shift.cashInMinor || 0) -
    (shift.cashOutMinor || 0)
  );
}

export function checkEntitlement(shop, plan) {
  if (
    !plan ||
    !plan.active ||
    shop.status === "suspended" ||
    new Date(shop.expiresAt) <= new Date()
  )
    fail(
      403,
      "Subscription expired, suspended or unavailable. Contact the platform administrator.",
    );
}
