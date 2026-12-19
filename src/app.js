import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { z, ZodError } from "zod";
import { createHash, randomUUID } from "node:crypto";
import multer from "multer";
import sharp from "sharp";
import { createClient } from "@supabase/supabase-js";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import {
  Plan,
  Shop,
  User,
  AuthSession,
  Category,
  Unit,
  Product,
  Sale,
  Movement,
  Refund,
  Renewal,
  Audit,
  Asset,
} from "./models.js";
import {
  fail,
  id,
  productSchema,
  saleSchema,
  imageSchema,
  deriveShopCode,
  buildSku,
  DEFAULT_UNITS,
  DEFAULT_UNIT_SYMBOLS,
  UNIT_SYMBOL_REGEX,
  normalizeTextKey,
  unitRequiresWholeNumber,
} from "./domain.js";
import { auth, roles, withShop, sessionCookie, publicUser } from "./auth.js";
import { config } from "./config.js";
import {
  mountPublicExtensions,
  mountAdminExtensions,
  mountTenantExtensions,
} from "./extensions.js";
import {
  mountPublicDisplayRoutes,
  mountAdminOperations,
  mountTenantOperations,
  executeSaleInSession,
  nextSequence,
  sanitizeSale,
} from "./operations.js";
const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(10).max(72);
const name = z.string().trim().min(1).max(160);
const scoped = (req) => ({ shopId: req.user.shopId });
const recordId = (req) => id.parse(req.params.id);
const owner = roles("owner");
const planSchema = z.object({
  name,
  code: z.string().regex(/^[a-z0-9-]{2,30}$/),
  maxProducts: z.number().int().min(1).max(10000),
  maxStaff: z.number().int().min(0).max(1000),
  reports: z.boolean(),
  monthlyMinor: z.number().int().min(0).max(100000000),
  annualMinor: z.number().int().min(0).max(100000000),
  active: z.boolean().default(true),
});
async function audit(req, action, details, session, shopId = req.user.shopId) {
  await Audit.create([{ actorId: req.user._id, shopId, action, details }], {
    session,
  });
}
async function validateImage(image, shopId, session) {
  if (
    image.source === "upload" &&
    !(await Asset.exists({ shopId, path: image.path, url: image.url }).session(
      session,
    ))
  )
    fail(400, "Uploaded image does not belong to this shop");
  if (image.source !== "upload") image.path = "";
  if (image.source === "default") image.url = "";
}
export function createApp({ storageClient = createClient } = {}) {
  const app = express();
  const cfg = config();
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          imgSrc: ["'self'", "data:", "https:"],
          upgradeInsecureRequests: cfg.production ? [] : null,
        },
      },
    }),
  );
  app.use(cors({ origin: cfg.origin, credentials: true }));
  app.use(express.json({ limit: "512kb" }));
  app.use(cookieParser());
  app.use(
    "/api",
    rateLimit({
      windowMs: 60000,
      limit: 600,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
  );
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      if (req.get("x-valyza-client") !== "web")
        fail(403, "Missing client request header");
      if (req.get("origin") && req.get("origin") !== cfg.origin)
        fail(403, "Origin not allowed");
    }
    next();
  });
  app.get("/api/health", (req, res) =>
    res.json({
      ok: mongoose.connection.readyState === 1,
      service: "VALYZA POS",
    }),
  );
  app.get("/api/plans", async (req, res) =>
    res.json(await Plan.find({ active: true }).sort({ monthlyMinor: 1 })),
  );
  const loginLimit = rateLimit({
    windowMs: 15 * 60000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  });
  mountPublicExtensions(app);
  mountPublicDisplayRoutes(app);
  app.post("/api/auth/register", loginLimit, async (req, res) => {
    const b = z
      .object({
        name,
        email,
        password,
        shopName: name,
        phone: z.string().max(30).default(""),
        address: z.string().max(300).default(""),
        city: z.string().max(100).default(""),
        district: z.string().max(100).default(""),
        businessType: z.string().max(100).default("Grocery"),
      })
      .parse(req.body);
    const hash = await bcrypt.hash(b.password, 12);
    const user = await mongoose.connection.transaction(async (session) => {
      const plan = await Plan.findOne({
        code: "starter",
        active: true,
      }).session(session);
      if (!plan)
        fail(503, "Registration unavailable: seed the starter plan first");
      const [shop] = await Shop.create(
        [
          {
            name: b.shopName,
            code: deriveShopCode(b.shopName),
            phone: b.phone,
            address: b.address,
            city: b.city,
            district: b.district,
            businessType: b.businessType,
            planId: plan._id,
            status: "trial",
            subscriptionStartedAt: new Date(),
            expiresAt: new Date(Date.now() + 14 * 86400000),
          },
        ],
        { session },
      );
      const [user] = await User.create(
        [
          {
            name: b.name,
            email: b.email,
            phone: b.phone,
            passwordHash: hash,
            role: "owner",
            shopId: shop._id,
            lastLoginAt: new Date(),
          },
        ],
        { session },
      );
      return user;
    });
    await sessionCookie(res, user);
    res.status(201).json(publicUser(user));
  });
  app.post("/api/auth/login", loginLimit, async (req, res) => {
    const b = z.object({ email, password: z.string().max(72) }).parse(req.body);
    const user = await User.findOne({ email: b.email }).select("+passwordHash");
    if (
      !user ||
      !user.active ||
      !(await bcrypt.compare(b.password, user.passwordHash))
    )
      fail(401, "Incorrect email or password");
    user.lastLoginAt = new Date();
    await user.save();
    await sessionCookie(res, user);
    res.json(publicUser(user));
  });
  app.use("/api", auth);
  mountAdminExtensions(app);
  mountAdminOperations(app);
  app.get("/api/auth/me", async (req, res) =>
    res.json({
      user: publicUser(req.user),
      shop: req.shop || null,
      plan: req.shop ? await Plan.findById(req.shop.planId) : null,
    }),
  );
  app.post("/api/auth/logout", async (req, res) => {
    await AuthSession.deleteOne({ _id: req.sessionId });
    res.clearCookie("valyza_session", {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: cfg.production,
    });
    res.json({ ok: true });
  });
  app.post("/api/auth/password", async (req, res) => {
    const b = z
      .object({ current: z.string().max(72), password })
      .parse(req.body);
    const user = await User.findById(req.user._id).select("+passwordHash");
    if (!(await bcrypt.compare(b.current, user.passwordHash)))
      fail(400, "Current password is incorrect");
    user.passwordHash = await bcrypt.hash(b.password, 12);
    await user.save();
    await AuthSession.deleteMany({ userId: user._id });
    res.clearCookie("valyza_session", { path: "/" });
    res.json({ ok: true });
  });
  app.get("/api/admin/shops", roles("superadmin"), async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();
    const statusFilter = String(req.query.status || "").trim();
    const planFilter = String(req.query.planId || "").trim();
    const renewalFilter = String(req.query.renewal || "").trim();
    const sortBy = String(req.query.sort || "createdAt");
    const sortDir = req.query.dir === "asc" ? 1 : -1;
    const paginate = req.query.paginate === "true";
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize || 25)));

    const match = {};
    if (["trial", "active", "suspended"].includes(statusFilter))
      match.status = statusFilter;
    if (/^[a-f0-9]{24}$/i.test(planFilter))
      match.planId = new mongoose.Types.ObjectId(planFilter);

    const shops = await Shop.find(match)
      .populate("planId")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();
    const shopIds = shops.map((s) => s._id);

    const [owners, cashierAgg, productAgg, saleAgg, refundAgg, renewalAgg, lastLoginAgg] =
      await Promise.all([
        User.find({ shopId: { $in: shopIds }, role: "owner" })
          .select("shopId name email phone lastLoginAt")
          .lean(),
        User.aggregate([
          { $match: { shopId: { $in: shopIds }, role: "cashier" } },
          {
            $group: {
              _id: "$shopId",
              total: { $sum: 1 },
              active: { $sum: { $cond: ["$active", 1, 0] } },
            },
          },
        ]),
        Product.aggregate([
          { $match: { shopId: { $in: shopIds } } },
          { $group: { _id: "$shopId", total: { $sum: 1 } } },
        ]),
        Sale.aggregate([
          { $match: { shopId: { $in: shopIds } } },
          {
            $group: {
              _id: "$shopId",
              totalSalesMinor: { $sum: "$totalMinor" },
              totalTransactions: { $sum: 1 },
              lastSaleAt: { $max: "$createdAt" },
            },
          },
        ]),
        Refund.aggregate([
          { $match: { shopId: { $in: shopIds }, status: "completed" } },
          {
            $group: {
              _id: "$shopId",
              totalRefundedMinor: { $sum: "$totalMinor" },
            },
          },
        ]),
        Renewal.aggregate([
          { $match: { shopId: { $in: shopIds }, status: "pending" } },
          { $group: { _id: "$shopId", pending: { $sum: 1 } } },
        ]),
        User.aggregate([
          {
            $match: {
              shopId: { $in: shopIds },
              lastLoginAt: { $ne: null },
            },
          },
          { $group: { _id: "$shopId", lastLoginAt: { $max: "$lastLoginAt" } } },
        ]),
      ]);

    const toMap = (arr) => new Map(arr.map((x) => [String(x._id), x]));
    const ownerMap = new Map(owners.map((o) => [String(o.shopId), o]));
    const cashierMap = toMap(cashierAgg);
    const productMap = toMap(productAgg);
    const saleMap = toMap(saleAgg);
    const refundMap = toMap(refundAgg);
    const renewalMap = toMap(renewalAgg);
    const loginMap = toMap(lastLoginAgg);
    const now = Date.now();

    let enriched = shops.map((s) => {
      const k = String(s._id);
      const ownerUser = ownerMap.get(k) || null;
      const sales = saleMap.get(k);
      const refunds = refundMap.get(k);
      const pendingRenewals = renewalMap.get(k)?.pending || 0;
      const expired = new Date(s.expiresAt).getTime() <= now;
      return {
        ...s,
        ownerName: ownerUser?.name || "—",
        ownerEmail: ownerUser?.email || "—",
        ownerPhone: ownerUser?.phone || s.phone || "",
        lastLoginAt: loginMap.get(k)?.lastLoginAt || ownerUser?.lastLoginAt || null,
        totalProducts: productMap.get(k)?.total || 0,
        cashierCount: cashierMap.get(k)?.total || 0,
        activeCashiers: cashierMap.get(k)?.active || 0,
        totalSalesMinor: sales?.totalSalesMinor || 0,
        totalRefundedMinor: refunds?.totalRefundedMinor || 0,
        netSalesMinor:
          (sales?.totalSalesMinor || 0) - (refunds?.totalRefundedMinor || 0),
        totalTransactions: sales?.totalTransactions || 0,
        lastSaleAt: sales?.lastSaleAt || null,
        pendingRenewals,
        renewalStatus: pendingRenewals > 0 ? "pending" : expired ? "expired" : "current",
        subscriptionStartedAt: s.subscriptionStartedAt || s.createdAt,
        expired,
      };
    });

    if (q)
      enriched = enriched.filter((s) =>
        `${s.name} ${s._id} ${s.ownerName} ${s.ownerEmail} ${s.ownerPhone} ${s.city || ""}`
          .toLowerCase()
          .includes(q),
      );
    if (["pending", "expired", "current"].includes(renewalFilter))
      enriched = enriched.filter((s) => s.renewalStatus === renewalFilter);

    const sortKeys = {
      createdAt: (s) => new Date(s.createdAt).getTime(),
      name: (s) => s.name.toLowerCase(),
      expiresAt: (s) => new Date(s.expiresAt).getTime(),
      totalSalesMinor: (s) => s.totalSalesMinor,
      totalProducts: (s) => s.totalProducts,
      totalTransactions: (s) => s.totalTransactions,
      lastLoginAt: (s) => (s.lastLoginAt ? new Date(s.lastLoginAt).getTime() : 0),
    };
    const getter = sortKeys[sortBy] || sortKeys.createdAt;
    enriched.sort((x, y) => {
      const aVal = getter(x);
      const bVal = getter(y);
      if (aVal < bVal) return -1 * sortDir;
      if (aVal > bVal) return 1 * sortDir;
      return 0;
    });

    if (!paginate) return res.json(enriched);
    const total = enriched.length;
    const start = (page - 1) * pageSize;
    res.json({
      items: enriched.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      summary: {
        totalShops: enriched.length,
        activeShops: enriched.filter((s) => s.status === "active" && !s.expired).length,
        trialShops: enriched.filter((s) => s.status === "trial" && !s.expired).length,
        suspendedShops: enriched.filter((s) => s.status === "suspended").length,
        expiredShops: enriched.filter((s) => s.expired).length,
        pendingRenewals: enriched.filter((s) => s.pendingRenewals > 0).length,
        totalGmvMinor: enriched.reduce((sum, s) => sum + s.totalSalesMinor, 0),
      },
    });
  });
  app.get("/api/admin/plans", roles("superadmin"), async (req, res) =>
    res.json(await Plan.find().sort({ monthlyMinor: 1 })),
  );
  app.post("/api/admin/plans", roles("superadmin"), async (req, res) => {
    const p = await Plan.create(planSchema.parse(req.body));
    await audit(req, "plan.create", { planId: p._id });
    res.status(201).json(p);
  });
  app.put("/api/admin/plans/:id", roles("superadmin"), async (req, res) => {
    const p = await Plan.findByIdAndUpdate(
      recordId(req),
      { $set: planSchema.parse(req.body) },
      { new: true },
    );
    if (!p) fail(404, "Plan not found");
    await audit(req, "plan.update", { planId: p._id });
    res.json(p);
  });
  app.patch("/api/admin/shops/:id", roles("superadmin"), async (req, res) => {
    const b = z
      .object({
        status: z.enum(["trial", "active", "suspended"]),
        planId: id,
        expiresAt: z.iso.datetime(),
      })
      .parse(req.body);
    if (!(await Plan.exists({ _id: b.planId }))) fail(400, "Plan not found");
    const shop = await mongoose.connection.transaction(async (session) => {
      const s = await Shop.findByIdAndUpdate(
        recordId(req),
        { $set: b, $inc: { revision: 1 } },
        { new: true, session },
      );
      if (!s) fail(404, "Shop not found");
      await audit(req, "subscription.update", b, session, s._id);
      return s;
    });
    res.json(shop);
  });
  app.get("/api/admin/audit", roles("superadmin"), async (req, res) =>
    res.json(await Audit.find().sort({ createdAt: -1 }).limit(200)),
  );
  app.use("/api", roles("owner", "cashier"));
  mountTenantExtensions(app);
  mountTenantOperations(app);
  app.patch("/api/shop", owner, async (req, res) => {
    const b = z
      .object({
        name,
        address: z.string().max(300),
        phone: z.string().max(30),
        footer: z.string().max(200),
        receiptWidth: z.union([z.literal(58), z.literal(80)]),
        image: imageSchema,
      })
      .parse(req.body);
    res.json(
      await withShop(req, async ({ session, shop }) => {
        await validateImage(b.image, shop._id, session);
        Object.assign(shop, b);
        await shop.save({ session });
        await audit(req, "shop.update", {}, session);
        return shop;
      }),
    );
  });
  // --- SHOP-SCOPED CATEGORY MANAGEMENT ---
  const categoryInput = z.object({
    name,
    description: z.string().trim().max(300).default(""),
    active: z.boolean().default(true),
  });

  app.get("/api/categories", async (req, res) => {
    const f = scoped(req);
    if (req.query.active === "true") f.active = true;
    const q = String(req.query.q || "").trim().toLowerCase();
    const [categories, productAgg] = await Promise.all([
      Category.find(f).sort({ name: 1 }).lean(),
      Product.aggregate([
        { $match: { shopId: req.user.shopId, categoryId: { $ne: null } } },
        {
          $group: {
            _id: "$categoryId",
            productCount: { $sum: 1 },
            activeProductCount: { $sum: { $cond: ["$active", 1, 0] } },
          },
        },
      ]),
    ]);
    const counts = new Map(productAgg.map((x) => [String(x._id), x]));
    let out = categories.map((c) => {
      const stat = counts.get(String(c._id));
      return {
        ...c,
        description: c.description || "",
        productCount: stat?.productCount || 0,
        activeProductCount: stat?.activeProductCount || 0,
      };
    });
    if (q) {
      out = out.filter((c) =>
        `${c.name} ${c.description || ""}`.toLowerCase().includes(q),
      );
    }
    res.json(out);
  });

  app.post("/api/categories", owner, async (req, res) => {
    const b = categoryInput.parse(req.body);
    const norm = normalizeTextKey(b.name);
    res.status(201).json(
      await withShop(req, async ({ session }) => {
        const dup = await Category.exists({
          ...scoped(req),
          $or: [
            { normalizedName: norm },
            { name: new RegExp(`^${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          ],
        }).session(session);
        if (dup) fail(409, `Category "${b.name}" already exists in this shop`);
        const [created] = await Category.create(
          [{ ...b, normalizedName: norm, ...scoped(req) }],
          { session },
        );
        await audit(req, "category.create", { categoryId: created._id, name: created.name }, session);
        return { ...created.toObject(), productCount: 0, activeProductCount: 0 };
      }),
    );
  });

  app.put("/api/categories/:id", owner, async (req, res) => {
    const b = categoryInput.parse(req.body);
    const norm = normalizeTextKey(b.name);
    res.json(
      await withShop(req, async ({ session }) => {
        const catId = recordId(req);
        const existing = await Category.findOne({ _id: catId, ...scoped(req) }).session(session);
        if (!existing) fail(404, "Category not found");
        const dup = await Category.exists({
          ...scoped(req),
          _id: { $ne: catId },
          $or: [
            { normalizedName: norm },
            { name: new RegExp(`^${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          ],
        }).session(session);
        if (dup) fail(409, `Category "${b.name}" already exists in this shop`);
        existing.name = b.name;
        existing.normalizedName = norm;
        existing.description = b.description;
        existing.active = b.active;
        await existing.save({ session });
        await audit(req, "category.update", { categoryId: existing._id, name: existing.name, active: existing.active }, session);
        const productCount = await Product.countDocuments({ ...scoped(req), categoryId: existing._id }).session(session);
        return { ...existing.toObject(), productCount };
      }),
    );
  });

  app.delete("/api/categories/:id", owner, async (req, res) => {
    res.json(
      await withShop(req, async ({ session }) => {
        const catId = recordId(req);
        const existing = await Category.findOne({ _id: catId, ...scoped(req) }).session(session);
        if (!existing) fail(404, "Category not found");
        const productCount = await Product.countDocuments({
          ...scoped(req),
          categoryId: existing._id,
        }).session(session);
        if (productCount > 0) {
          fail(
            409,
            `Cannot delete "${existing.name}" because ${productCount} product(s) use it. Deactivate it or reassign those products first.`,
          );
        }
        await Category.deleteOne({ _id: existing._id, ...scoped(req) }).session(session);
        await audit(req, "category.delete", { categoryId: existing._id, name: existing.name }, session);
        return { ok: true, deletedId: existing._id };
      }),
    );
  });

  // --- HYBRID SHOP-SPECIFIC UNIT MANAGEMENT ---
  const unitInput = z.object({
    name: z.string().trim().min(1).max(60),
    symbol: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .regex(UNIT_SYMBOL_REGEX, "Symbol must be 1–24 chars (letters, numbers, '.', '-', '_')"),
    description: z.string().trim().max(200).default(""),
    allowDecimal: z.boolean().default(false),
    active: z.boolean().default(true),
  });

  app.get("/api/units", async (req, res) => {
    const f = scoped(req);
    const q = String(req.query.q || "").trim().toLowerCase();
    const [customUnits, productAgg] = await Promise.all([
      Unit.find(f).sort({ name: 1 }).lean(),
      Product.aggregate([
        { $match: { shopId: req.user.shopId } },
        {
          $group: {
            _id: "$unit",
            productCount: { $sum: 1 },
            activeProductCount: { $sum: { $cond: ["$active", 1, 0] } },
          },
        },
      ]),
    ]);
    const counts = new Map(productAgg.map((x) => [String(x._id), x]));
    let defaults = DEFAULT_UNITS.map((u) => {
      const stat = counts.get(u.symbol);
      return {
        ...u,
        productCount: stat?.productCount || 0,
        activeProductCount: stat?.activeProductCount || 0,
      };
    });
    let custom = customUnits.map((u) => {
      const stat = counts.get(u.symbol);
      return {
        ...u,
        isDefault: false,
        productCount: stat?.productCount || 0,
        activeProductCount: stat?.activeProductCount || 0,
      };
    });
    if (q) {
      defaults = defaults.filter((u) => `${u.name} ${u.symbol}`.toLowerCase().includes(q));
      custom = custom.filter((u) =>
        `${u.name} ${u.symbol} ${u.description || ""}`.toLowerCase().includes(q),
      );
    }
    res.json({ defaults, custom });
  });

  app.post("/api/units", owner, async (req, res) => {
    const b = unitInput.parse(req.body);
    const normalizedName = normalizeTextKey(b.name);
    const normalizedSymbol = normalizeTextKey(b.symbol);
    const conflictsDefault = DEFAULT_UNITS.some(
      (d) =>
        normalizeTextKey(d.symbol) === normalizedSymbol ||
        normalizeTextKey(d.name) === normalizedName,
    );
    if (conflictsDefault)
      fail(409, `"${b.name}" (${b.symbol}) is already a built-in default unit`);

    res.status(201).json(
      await withShop(req, async ({ session }) => {
        const dup = await Unit.exists({
          ...scoped(req),
          $or: [{ normalizedSymbol }, { normalizedName }],
        }).session(session);
        if (dup)
          fail(409, `A custom unit named "${b.name}" or symbol "${b.symbol}" already exists in this shop`);
        const [created] = await Unit.create(
          [
            {
              ...b,
              normalizedName,
              normalizedSymbol,
              ...scoped(req),
            },
          ],
          { session },
        );
        await audit(req, "unit.create", { unitId: created._id, symbol: created.symbol }, session);
        return { ...created.toObject(), isDefault: false, productCount: 0, activeProductCount: 0 };
      }),
    );
  });

  app.put("/api/units/:id", owner, async (req, res) => {
    const b = unitInput.parse(req.body);
    const normalizedName = normalizeTextKey(b.name);
    const normalizedSymbol = normalizeTextKey(b.symbol);
    const conflictsDefault = DEFAULT_UNITS.some(
      (d) =>
        normalizeTextKey(d.symbol) === normalizedSymbol ||
        normalizeTextKey(d.name) === normalizedName,
    );
    if (conflictsDefault)
      fail(409, `"${b.name}" (${b.symbol}) conflicts with a built-in default unit`);

    res.json(
      await withShop(req, async ({ session }) => {
        const unitId = recordId(req);
        const existing = await Unit.findOne({ _id: unitId, ...scoped(req) }).session(session);
        if (!existing) fail(404, "Custom unit not found");

        const productCount = await Product.countDocuments({
          ...scoped(req),
          unit: existing.symbol,
        }).session(session);
        if (existing.symbol !== b.symbol && productCount > 0) {
          fail(
            409,
            `Unit symbol "${existing.symbol}" cannot be renamed because ${productCount} product(s) use it. You may update the display name, description, or status.`,
          );
        }

        const dup = await Unit.exists({
          ...scoped(req),
          _id: { $ne: unitId },
          $or: [{ normalizedSymbol }, { normalizedName }],
        }).session(session);
        if (dup)
          fail(409, `Another custom unit with name "${b.name}" or symbol "${b.symbol}" already exists`);

        existing.name = b.name;
        existing.symbol = b.symbol;
        existing.normalizedName = normalizedName;
        existing.normalizedSymbol = normalizedSymbol;
        existing.description = b.description;
        existing.allowDecimal = b.allowDecimal;
        existing.active = b.active;
        await existing.save({ session });
        await audit(req, "unit.update", { unitId: existing._id, symbol: existing.symbol, active: existing.active }, session);
        return { ...existing.toObject(), isDefault: false, productCount };
      }),
    );
  });

  app.delete("/api/units/:id", owner, async (req, res) => {
    res.json(
      await withShop(req, async ({ session }) => {
        const unitId = recordId(req);
        const existing = await Unit.findOne({ _id: unitId, ...scoped(req) }).session(session);
        if (!existing) fail(404, "Custom unit not found");
        const [productCount, saleCount] = await Promise.all([
          Product.countDocuments({ ...scoped(req), unit: existing.symbol }).session(session),
          Sale.countDocuments({ ...scoped(req), "lines.unit": existing.symbol }).session(session),
        ]);
        if (productCount > 0 || saleCount > 0) {
          fail(
            409,
            `Cannot delete unit "${existing.symbol}" because it is used by ${productCount} product(s) and ${saleCount} historical sale(s). Deactivate it instead.`,
          );
        }
        await Unit.deleteOne({ _id: existing._id, ...scoped(req) }).session(session);
        await audit(req, "unit.delete", { unitId: existing._id, symbol: existing.symbol }, session);
        return { ok: true, deletedId: existing._id };
      }),
    );
  });
  app.get("/api/products", async (req, res) => {
    const filter = scoped(req);
    if (req.query.active === "true") filter.active = true;
    const products = await Product.find(filter)
      .sort({ name: 1 })
      .limit(10000)
      .lean();
    res.json(
      products.map((p) => {
        if (req.user.role === "cashier") delete p.costMinor;
        return p;
      }),
    );
  });
  async function writeProduct(req, isNew) {
    const b = productSchema.parse(req.body);
    const opening = isNew
      ? z
          .number()
          .int()
          .min(0)
          .max(1000000000)
          .parse(req.body.stockMilli ?? 0)
      : 0;
    return withShop(req, async ({ session, shop, plan }) => {
      let p = isNew
        ? null
        : await Product.findOne({ _id: recordId(req), ...scoped(req) }).session(
            session,
          );
      if (!isNew && !p) fail(404, "Product not found");

      if (b.barcode) {
        const escapedBarcode = b.barcode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const duplicate = await Product.exists({
          ...scoped(req),
          barcode: new RegExp(`^${escapedBarcode}$`, "i"),
          ...(p ? { _id: { $ne: p._id } } : {}),
        }).session(session);
        if (duplicate)
          fail(409, "This barcode is already assigned to another product.");
      }

      let categoryDoc = null;
      if (b.categoryId) {
        categoryDoc = await Category.findOne({
          _id: b.categoryId,
          ...scoped(req),
        }).session(session);
        if (!categoryDoc) fail(400, "Category not found in this shop");
        const keepingSameCategory =
          !isNew && String(p.categoryId || "") === String(categoryDoc._id);
        if (!categoryDoc.active && !keepingSameCategory) {
          fail(400, `Category "${categoryDoc.name}" is inactive. Activate it or pick an active category.`);
        }
      }
      await validateImage(b.image, req.user.shopId, session);

      // Validate hybrid unit (built-in default OR shop-owned custom unit)
      const isDefaultUnit = DEFAULT_UNIT_SYMBOLS.includes(b.unit);
      let customUnitDoc = null;
      if (!isDefaultUnit) {
        customUnitDoc = await Unit.findOne({
          ...scoped(req),
          normalizedSymbol: normalizeTextKey(b.unit),
        }).session(session);
        if (!customUnitDoc) {
          fail(400, `Unit "${b.unit}" is not available for this shop`);
        }
        // Always normalize to canonical stored symbol casing
        b.unit = customUnitDoc.symbol;
        const keepingSameUnit = !isNew && p.unit === customUnitDoc.symbol;
        if (!customUnitDoc.active && !keepingSameUnit) {
          fail(400, `Unit "${customUnitDoc.name}" is inactive. Activate it in Unit Management before assigning to new products.`);
        }
      }

      if (isNew && b.unit === "g")
        fail(
          400,
          "For new weighed products choose kg and enter the price per 1 kg. Cashiers can enter grams at checkout.",
        );
      if (!isNew && p.unit !== b.unit)
        fail(
          400,
          "Product unit cannot be changed. Create a new product with the correct unit to preserve stock and price history.",
        );
      if (
        b.active &&
        (isNew || !p.active) &&
        (await Product.countDocuments({ ...scoped(req), active: true }).session(
          session,
        )) >= plan.maxProducts
      )
        fail(403, "Plan product limit reached");
      const customUnitMap = customUnitDoc
        ? new Map([[customUnitDoc.normalizedSymbol, customUnitDoc]])
        : null;
      if (
        unitRequiresWholeNumber(b.unit, customUnitMap) &&
        (isNew ? opening : p.stockMilli) % 1000
      )
        fail(400, `Stock for unit "${b.unit}" must be whole numbers`);

      async function allocateSku() {
        const shopCode = shop.code || deriveShopCode(shop.name, shop._id);
        for (let attempt = 0; attempt < 20; attempt++) {
          const seq = await nextSequence(shop._id, "sku", session);
          const candidate = buildSku({
            shopCode,
            categoryName: categoryDoc?.name || "GEN",
            productName: b.name,
            seq,
          });
          const exists = await Product.exists({
            ...scoped(req),
            sku: candidate,
          }).session(session);
          if (!exists) return candidate;
        }
        fail(503, "Could not allocate a unique SKU; please retry");
      }

      if (isNew) {
        const finalSku = b.sku || (await allocateSku());
        if (
          b.sku &&
          (await Product.exists({ ...scoped(req), sku: b.sku }).session(session))
        )
          fail(409, `SKU "${b.sku}" already exists in this shop`);
        p = new Product({
          ...b,
          ...scoped(req),
          sku: finalSku,
          stockMilli: opening,
        });
      } else {
        // Preserve existing SKU on unrelated edits when left blank.
        const nextSku = b.sku || p.sku || (await allocateSku());
        if (
          nextSku !== p.sku &&
          (await Product.exists({
            ...scoped(req),
            sku: nextSku,
            _id: { $ne: p._id },
          }).session(session))
        )
          fail(409, `SKU "${nextSku}" already exists in this shop`);
        Object.assign(p, b);
        p.sku = nextSku;
      }
      p.barcode = b.barcode || undefined;
      await p.save({ session });
      if (opening)
        await Movement.create(
          [
            {
              ...scoped(req),
              productId: p._id,
              productName: p.name,
              type: "opening",
              deltaMilli: opening,
              balanceMilli: opening,
              reason: "Opening stock",
              userId: req.user._id,
            },
          ],
          { session },
        );
      await audit(
        req,
        isNew ? "product.create" : "product.update",
        { productId: p._id, sku: p.sku },
        session,
      );
      return p;
    });
  }
  app.post("/api/products", owner, async (req, res) =>
    res.status(201).json(await writeProduct(req, true)),
  );
  app.put("/api/products/:id", owner, async (req, res) =>
    res.json(await writeProduct(req, false)),
  );
  app.post("/api/products/:id/stock", owner, async (req, res) => {
    const b = z
      .object({
        deltaMilli: z
          .number()
          .int()
          .min(-1000000000)
          .max(1000000000)
          .refine((n) => n !== 0),
        reason: z.string().trim().min(3).max(200),
      })
      .parse(req.body);
    res.json(
      await withShop(req, async ({ session }) => {
        const p = await Product.findOne({
          _id: recordId(req),
          ...scoped(req),
        }).session(session);
        if (!p) fail(404, "Product not found");
        if (
          p.stockMilli + b.deltaMilli < 0 ||
          p.stockMilli + b.deltaMilli > 1000000000
        )
          fail(409, "Stock would be outside allowed range");
        const customUnitDoc = await Unit.findOne({
          ...scoped(req),
          normalizedSymbol: normalizeTextKey(p.unit),
        }).session(session);
        const customUnitMap = customUnitDoc
          ? new Map([[customUnitDoc.normalizedSymbol, customUnitDoc]])
          : null;
        if (unitRequiresWholeNumber(p.unit, customUnitMap) && b.deltaMilli % 1000)
          fail(400, `Stock adjustments for unit "${p.unit}" must be whole numbers`);
        p.stockMilli += b.deltaMilli;
        await p.save({ session });
        await Movement.create(
          [
            {
              ...scoped(req),
              productId: p._id,
              productName: p.name,
              type: "adjustment",
              ...b,
              balanceMilli: p.stockMilli,
              userId: req.user._id,
            },
          ],
          { session },
        );
        await audit(req, "stock.adjust", { productId: p._id, ...b }, session);
        return p;
      }),
    );
  });
  app.get("/api/stock", owner, async (req, res) =>
    res.json(
      await Movement.find(scoped(req)).sort({ createdAt: -1 }).limit(300),
    ),
  );
  app.get("/api/staff", owner, async (req, res) =>
    res.json(
      await User.find({ ...scoped(req), role: "cashier" }).select(
        "-passwordHash",
      ),
    ),
  );
  app.post("/api/staff", owner, async (req, res) => {
    const b = z.object({ name, email, password }).parse(req.body);
    const passwordHash = await bcrypt.hash(b.password, 12);
    res.status(201).json(
      await withShop(req, async ({ session, plan }) => {
        if (
          (await User.countDocuments({
            ...scoped(req),
            role: "cashier",
            active: true,
          }).session(session)) >= plan.maxStaff
        )
          fail(403, "Plan staff limit reached");
        const [u] = await User.create(
          [
            {
              name: b.name,
              email: b.email,
              passwordHash,
              role: "cashier",
              ...scoped(req),
            },
          ],
          { session },
        );
        await audit(req, "staff.create", { userId: u._id }, session);
        return publicUser(u);
      }),
    );
  });
  app.patch("/api/staff/:id", owner, async (req, res) => {
    const b = z.object({ active: z.boolean() }).parse(req.body);
    res.json(
      await withShop(req, async ({ session, plan }) => {
        const u = await User.findOne({
          _id: recordId(req),
          ...scoped(req),
          role: "cashier",
        }).session(session);
        if (!u) fail(404, "Cashier not found");
        if (
          b.active &&
          !u.active &&
          (await User.countDocuments({
            ...scoped(req),
            role: "cashier",
            active: true,
          }).session(session)) >= plan.maxStaff
        )
          fail(403, "Plan staff limit reached");
        u.active = b.active;
        await u.save({ session });
        if (!u.active)
          await AuthSession.deleteMany({ userId: u._id }).session(session);
        await audit(req, "staff.status", { userId: u._id, ...b }, session);
        return publicUser(u);
      }),
    );
  });
  app.post("/api/sales", async (req, res) => {
    const b = saleSchema.parse(req.body);
    if (b.discountBps && req.user.role !== "owner")
      fail(403, "Only owners may apply discounts");
    const result = await withShop(req, async ({ session, shop }) => {
      const { sale } = await executeSaleInSession({
        req,
        body: b,
        source: "online",
        session,
        shop,
      });
      return sale;
    });
    res.status(201).json(sanitizeSale(result, req.user.role));
  });
  function salesFilter(req) {
    const f = scoped(req);
    if (req.user.role === "cashier") f.cashierId = req.user._id;
    if (req.query.from || req.query.to) {
      f.createdAt = {};
      for (const [key, operator] of [
        ["from", "$gte"],
        ["to", "$lt"],
      ])
        if (req.query[key]) {
          const value = z.iso.datetime().parse(req.query[key]);
          f.createdAt[operator] = new Date(value);
        }
    }
    return f;
  }
  app.get("/api/sales", async (req, res) =>
    res.json(
      (
        await Sale.find(salesFilter(req)).sort({ createdAt: -1 }).limit(500)
      ).map((s) => sanitizeSale(s, req.user.role)),
    ),
  );
  app.get("/api/sales/:id", async (req, res) => {
    const sale = await Sale.findOne({
      _id: recordId(req),
      ...salesFilter(req),
    });
    if (!sale) fail(404, "Sale not found");
    res.json(sanitizeSale(sale, req.user.role));
  });
  app.get("/api/reports", owner, async (req, res) => {
    const plan = await Plan.findById(req.shop.planId);
    if (!plan?.reports) fail(403, "Sales analytics requires a reporting plan");
    const f = salesFilter(req);
    const rf = { shopId: req.user.shopId, status: "completed" };
    if (f.createdAt) rf.processedAt = f.createdAt;
    const [summary, refundSummary] = await Promise.all([
      Sale.aggregate([
        { $match: f },
        {
          $group: {
            _id: null,
            revenueMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
            taxMinor: { $sum: "$taxMinor" },
            discountMinor: { $sum: "$discountMinor" },
          },
        },
      ]),
      Refund.aggregate([
        { $match: rf },
        {
          $group: {
            _id: null,
            refundedMinor: { $sum: "$totalMinor" },
            refundCount: { $sum: 1 },
          },
        },
      ]),
    ]);
    const base = summary[0] || {
      revenueMinor: 0,
      bills: 0,
      taxMinor: 0,
      discountMinor: 0,
    };
    const refundedMinor = refundSummary[0]?.refundedMinor || 0;
    const refundCount = refundSummary[0]?.refundCount || 0;
    res.json({
      ...base,
      grossRevenueMinor: base.revenueMinor,
      refundedMinor,
      refundCount,
      netRevenueMinor: base.revenueMinor - refundedMinor,
    });
  });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  });
  app.post(
    "/api/images",
    owner,
    rateLimit({ windowMs: 60000, limit: 15 }),
    upload.single("image"),
    async (req, res) => {
      if (!req.file) fail(400, "Choose an image");
      if (
        !["image/jpeg", "image/png", "image/webp"].includes(req.file.mimetype)
      )
        fail(400, "Use JPG, PNG or WebP");
      const url = process.env.SUPABASE_URL,
        key = process.env.SUPABASE_SERVICE_ROLE_KEY,
        bucket = process.env.SUPABASE_BUCKET || "valyza-images";
      if (!url || !key)
        fail(
          503,
          "Image uploads are not configured. Use an HTTPS URL or the default image.",
        );
      let buffer;
      try {
        const img = sharp(req.file.buffer, { limitInputPixels: 25000000 });
        const meta = await img.metadata();
        if (!["jpeg", "png", "webp"].includes(meta.format))
          fail(400, "Invalid image content");
        buffer = await img
          .rotate()
          .resize(1000, 1000, { fit: "inside", withoutEnlargement: true })
          .webp({ quality: 82 })
          .toBuffer();
      } catch {
        fail(400, "Invalid image or image exceeds 25 megapixels");
      }
      // Upload once outside retryable transactions; save tenant ownership after upload.
      const path = `${req.user.shopId}/${randomUUID()}.webp`;
      const storage = storageClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      }).storage.from(bucket);
      await withShop(req, async () => {});
      const { error } = await storage.upload(path, buffer, {
        contentType: "image/webp",
        upsert: false,
      });
      if (error) fail(502, "Storage upload failed; check bucket configuration");
      const publicUrl = storage.getPublicUrl(path).data.publicUrl;
      try {
        await withShop(req, async ({ session }) => {
          await Asset.create(
            [{ ...scoped(req), path, url: publicUrl, bytes: buffer.length }],
            { session },
          );
        });
      } catch (error) {
        await storage.remove([path]);
        throw error;
      }
      res.status(201).json({ source: "upload", path, url: publicUrl });
    },
  );
  app.use("/api", (req, res) =>
    res.status(404).json({ message: "API route not found" }),
  );
  const dist = fileURLToPath(new URL("../../client/dist/", import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false }));
    app.get("/{*path}", (req, res) => {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
      res.set("Pragma", "no-cache");
      res.sendFile(`${dist}/index.html`);
    });
  }
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof ZodError)
      return res.status(400).json({
        message: err.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      });
    if (err.code === 11000) {
      const fields = Object.keys(err.keyPattern || {});
      const label = fields.includes("sku")
        ? "SKU"
        : fields.includes("barcode")
          ? "Barcode"
          : fields.includes("normalizedSymbol") || fields.includes("normalizedName")
            ? "Category or unit"
            : fields.includes("email")
              ? "Email"
              : fields.includes("code")
                ? "Plan code"
                : fields.includes("name")
                  ? "Category name"
                  : "Record";
      return res.status(409).json({
        message: `${label} already exists`,
      });
    }
    if (err.code === "LIMIT_FILE_SIZE")
      return res.status(400).json({ message: "Image must be 2 MB or smaller" });
    const status =
      err.status || 400 * (err.type === "entity.parse.failed") || 500;
    if (status === 500) console.error("[VALYZA]", err.message);
    res.status(status).json({
      message: status === 500 ? "Server error. Please try again." : err.message,
    });
  });
  return app;
}
