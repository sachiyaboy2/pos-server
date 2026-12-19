import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import mongoose from "mongoose";
import { config } from "../src/config.js";
import {
  Plan,
  Shop,
  User,
  Counter,
  Category,
  Product,
  Sale,
  Movement,
  Refund,
  Shift,
  Supplier,
  PurchaseOrder,
  Renewal,
  ContactMessage,
  Asset,
  Audit,
  initModels,
} from "../src/models.js";

const file = process.argv[2];
const confirm = process.argv.includes("--confirm");
if (!file) {
  console.error("Usage: node scripts/restore-backup.mjs <path-to-backup.json.gz> [--confirm]");
  process.exit(1);
}

const raw = readFileSync(file);
const parsed = JSON.parse(gunzipSync(raw).toString("utf8"));
if (!parsed?.data || parsed?.meta?.service !== "VALYZA POS") {
  console.error("Invalid VALYZA POS backup archive.");
  process.exit(1);
}

const map = [
  ["plans", Plan],
  ["shops", Shop],
  ["users", User],
  ["counters", Counter],
  ["categories", Category],
  ["products", Product],
  ["sales", Sale],
  ["movements", Movement],
  ["refunds", Refund],
  ["shifts", Shift],
  ["suppliers", Supplier],
  ["purchaseOrders", PurchaseOrder],
  ["renewals", Renewal],
  ["contactMessages", ContactMessage],
  ["assets", Asset],
  ["audits", Audit],
];

console.log("Backup created:", parsed.meta.createdAt);
for (const [key] of map) {
  console.log(`  ${key}: ${(parsed.data[key] || []).length} records`);
}

if (!confirm) {
  console.log("\nDry run complete. Re-run with --confirm to upsert missing records into MONGODB_URI.");
  process.exit(0);
}

const cfg = config();
await mongoose.connect(cfg.mongo);
await initModels();
for (const [key, Model] of map) {
  const docs = parsed.data[key] || [];
  if (!docs.length) continue;
  const ops = docs.map((doc) => ({
    updateOne: {
      filter: { _id: doc._id },
      update: { $setOnInsert: doc },
      upsert: true,
    },
  }));
  await Model.bulkWrite(ops, { ordered: false });
}
console.log("Restore finished (non-destructive $setOnInsert upsert). Note: user passwords are excluded from JSON backups and must be reset separately if restoring into an empty DB.");
await mongoose.disconnect();
