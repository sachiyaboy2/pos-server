import { createWriteStream, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import {
  Plan,
  Shop,
  User,
  Category,
  Unit,
  Product,
  Sale,
  Movement,
  Refund,
  Shift,
  Supplier,
  PurchaseOrder,
  Renewal,
  ContactMessage,
  Audit,
  Asset,
  Counter,
  BackupJob,
} from "./models.js";

const DEFAULT_BACKUP_DIR = fileURLToPath(
  new URL("../backups", import.meta.url),
);

const COLLECTIONS = [
  ["plans", Plan],
  ["shops", Shop],
  ["users", User],
  ["counters", Counter],
  ["categories", Category],
  ["units", Unit],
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

export function backupConfig() {
  return {
    enabled: String(process.env.BACKUP_ENABLED || "false").toLowerCase() === "true",
    intervalHours: Math.max(1, Number(process.env.BACKUP_INTERVAL_HOURS || 24)),
    retentionDays: Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS || 14)),
    maxFiles: Math.max(1, Number(process.env.BACKUP_MAX_FILES || 30)),
    dir: process.env.BACKUP_DIR || DEFAULT_BACKUP_DIR,
    bucket: process.env.BACKUP_STORAGE_BUCKET || "",
  };
}

let activeBackup = null;
let backupTimer = null;

function pruneLocalBackups(dir, retentionDays, maxFiles) {
  if (!existsSync(dir)) return;
  const cutoff = Date.now() - retentionDays * 86400000;
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("valyza-backup-") && f.endsWith(".json.gz"))
    .map((f) => {
      const full = path.join(dir, f);
      return { f, full, mtime: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  files.forEach((entry, idx) => {
    if (idx >= maxFiles || entry.mtime < cutoff) {
      try {
        unlinkSync(entry.full);
      } catch {}
    }
  });
}

export async function runBackup({ trigger = "manual", createdBy = null } = {}) {
  if (activeBackup) return activeBackup;
  activeBackup = (async () => {
    const cfg = backupConfig();
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `valyza-backup-${stamp}.json.gz`;
    const job = await BackupJob.create({
      status: "running",
      trigger,
      storage: cfg.bucket && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
        ? "supabase"
        : "local",
      filename,
      compressed: true,
      startedAt: new Date(),
      createdBy,
    });
    try {
      const payload = {
        meta: {
          service: "VALYZA POS",
          createdAt: new Date().toISOString(),
          version: "2.0.0",
          format: "json.gz",
          excludes: ["authsessions", "displaysessions", "passwordHash"],
        },
        data: {},
      };
      let recordCount = 0;
      for (const [name, Model] of COLLECTIONS) {
        // Never include passwordHash or live session tokens inside JSON backup archives.
        const docs = await Model.find().select("-passwordHash").lean();
        payload.data[name] = docs;
        recordCount += docs.length;
      }
      const compressed = gzipSync(Buffer.from(JSON.stringify(payload)), {
        level: 6,
      });

      if (job.storage === "supabase") {
        const client = createClient(
          process.env.SUPABASE_URL,
          process.env.SUPABASE_SERVICE_ROLE_KEY,
          { auth: { persistSession: false, autoRefreshToken: false } },
        );
        const objectPath = `backups/${filename}`;
        const { error } = await client.storage
          .from(cfg.bucket)
          .upload(objectPath, compressed, {
            contentType: "application/gzip",
            upsert: false,
          });
        if (error) throw new Error(`Supabase backup upload failed: ${error.message}`);
        job.location = `supabase://${cfg.bucket}/${objectPath}`;
      } else {
        await mkdir(cfg.dir, { recursive: true });
        const fullPath = path.join(cfg.dir, filename);
        await writeFile(fullPath, compressed);
        job.location = fullPath;
        pruneLocalBackups(cfg.dir, cfg.retentionDays, cfg.maxFiles);
      }

      job.status = "completed";
      job.bytes = compressed.length;
      job.recordCount = recordCount;
      job.collections = COLLECTIONS.length;
      job.completedAt = new Date();
      await job.save();
      return job;
    } catch (err) {
      job.status = "failed";
      job.error = String(err?.message || "Backup failed").slice(0, 500);
      job.completedAt = new Date();
      await job.save();
      console.error("[VALYZA BACKUP]", job.error);
      throw err;
    } finally {
      activeBackup = null;
    }
  })();
  return activeBackup;
}

export function startBackupScheduler() {
  const cfg = backupConfig();
  if (!cfg.enabled || backupTimer) return null;
  const intervalMs = cfg.intervalHours * 3600000;
  backupTimer = setInterval(() => {
    runBackup({ trigger: "scheduled" }).catch(() => {});
  }, intervalMs);
  if (typeof backupTimer.unref === "function") backupTimer.unref();
  return backupTimer;
}

export function stopBackupScheduler() {
  if (backupTimer) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
}

export function resolveLocalBackupPath(filename) {
  if (!filename || !/^valyza-backup-[a-zA-Z0-9._-]+\.json\.gz$/.test(filename))
    return null;
  const cfg = backupConfig();
  const full = path.resolve(cfg.dir, filename);
  if (!full.startsWith(path.resolve(cfg.dir))) return null;
  return existsSync(full) ? full : null;
}

export function deleteLocalBackup(filename) {
  const full = resolveLocalBackupPath(filename);
  if (full) {
    try {
      unlinkSync(full);
    } catch {}
  }
}
