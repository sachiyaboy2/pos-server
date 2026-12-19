import mongoose from "mongoose";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { z } from "zod";
import {
  Plan,
  Shop,
  User,
  Counter,
  Category,
  Unit,
  Product,
  Sale,
  Movement,
  Refund,
  Shift,
  Supplier,
  PurchaseOrder,
  DisplaySession,
  Renewal,
  BackupJob,
  Audit,
} from "./models.js";
import {
  fail,
  id,
  money,
  roundedRatio,
  calculateSale,
  calculateShiftExpected,
  colomboTodayString,
  colomboDayRange,
  colomboMonthStart,
  saleSchema,
  normalizeTextKey,
  unitRequiresWholeNumber,
} from "./domain.js";
import { roles, withShop } from "./auth.js";
import {
  backupConfig,
  runBackup,
  resolveLocalBackupPath,
} from "./backups.js";

const displayBus = new EventEmitter();
displayBus.setMaxListeners(200);

const scoped = (req) => ({ shopId: req.user.shopId });
const recordId = (req) => id.parse(req.params.id);

async function audit(req, action, details, session, shopId = req.user?.shopId) {
  await Audit.create([{ actorId: req.user._id, shopId, action, details }], {
    session,
  });
}

export async function nextSequence(shopId, name, session) {
  const counter = await Counter.findOneAndUpdate(
    { shopId, name },
    { $inc: { seq: 1 } },
    { new: true, upsert: true, session },
  );
  return counter.seq;
}

export function sanitizeSale(s, role) {
  const p = s.toObject ? s.toObject() : { ...s };
  delete p.requestHash;
  if (role === "cashier" && Array.isArray(p.lines))
    p.lines = p.lines.map((l) => {
      const copy = { ...(l.toObject ? l.toObject() : l) };
      delete copy.costMinor;
      return copy;
    });
  return p;
}

export async function executeSaleInSession({
  req,
  body,
  source = "online",
  session,
  shop,
}) {
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        key: body.key,
        items: [...body.items].sort((a, b) =>
          a.productId.localeCompare(b.productId),
        ),
        discountBps: body.discountBps,
        paymentMethod: body.paymentMethod,
        receivedMinor: body.receivedMinor,
      }),
    )
    .digest("hex");

  const existing = await Sale.findOne({
    ...scoped(req),
    key: body.key,
  }).session(session);
  if (existing) {
    if (
      existing.requestHash !== requestHash ||
      String(existing.cashierId) !== String(req.user._id)
    )
      fail(409, "Checkout key was already used for a different request");
    return { sale: existing, duplicate: true };
  }

  const [products, customUnits] = await Promise.all([
    Product.find({
      ...scoped(req),
      _id: { $in: body.items.map((i) => i.productId) },
    }).session(session),
    Unit.find(scoped(req)).session(session),
  ]);
  const customUnitMap = new Map(customUnits.map((u) => [u.normalizedSymbol, u]));
  const totals = calculateSale(products, body.items, body.discountBps, customUnitMap);

  if (body.paymentMethod === "cash" && body.receivedMinor < totals.totalMinor)
    fail(400, "Cash received is less than total");

  const openShift = await Shift.findOne({
    ...scoped(req),
    cashierId: req.user._id,
    status: "open",
  }).session(session);

  const invoiceSeq = await nextSequence(shop._id, "invoice", session);
  const invoice = `VZ-${String(invoiceSeq).padStart(5, "0")}-${randomUUID().slice(0, 4).toUpperCase()}`;

  const [sale] = await Sale.create(
    [
      {
        ...scoped(req),
        ...totals,
        key: body.key,
        requestHash,
        invoice,
        cashierId: req.user._id,
        cashierName: req.user.name,
        shiftId: openShift?._id || null,
        source,
        shopSnapshot: {
          name: shop.name,
          address: shop.address,
          phone: shop.phone,
          image: shop.image,
          footer: shop.footer,
          receiptWidth: shop.receiptWidth,
        },
        discountBps: body.discountBps,
        paymentMethod: body.paymentMethod,
        receivedMinor:
          body.paymentMethod === "cash"
            ? body.receivedMinor
            : totals.totalMinor,
        changeMinor:
          body.paymentMethod === "cash"
            ? body.receivedMinor - totals.totalMinor
            : 0,
      },
    ],
    { session },
  );

  for (const line of totals.lines) {
    const p = await Product.findOneAndUpdate(
      {
        _id: line.productId,
        ...scoped(req),
        active: true,
        stockMilli: { $gte: line.qtyMilli },
      },
      { $inc: { stockMilli: -line.qtyMilli } },
      { new: true, session },
    );
    if (!p) fail(409, `Insufficient stock for ${line.name}; refresh and retry`);
    await Movement.create(
      [
        {
          ...scoped(req),
          productId: p._id,
          productName: p.name,
          type: "sale",
          deltaMilli: -line.qtyMilli,
          balanceMilli: p.stockMilli,
          reason: source === "offline-sync" ? "Sale (offline sync)" : "Sale",
          saleId: sale._id,
          refId: sale._id,
          userId: req.user._id,
        },
      ],
      { session },
    );
  }

  if (openShift) {
    if (body.paymentMethod === "cash")
      openShift.cashSalesMinor += totals.totalMinor;
    else openShift.cardSalesMinor += totals.totalMinor;
    openShift.expectedCashMinor = calculateShiftExpected(openShift);
    await openShift.save({ session });
  }

  await audit(
    req,
    source === "offline-sync" ? "sale.offline_sync" : "sale.complete",
    { saleId: sale._id, invoice: sale.invoice, totalMinor: sale.totalMinor },
    session,
  );
  return { sale, duplicate: false };
}

function publicDisplayPayload(session) {
  return {
    token: session.token,
    shop: session.shopSnapshot,
    state: session.state,
    expiresAt: session.expiresAt,
  };
}

export function mountPublicDisplayRoutes(app) {
  app.get("/api/public/display/:token", async (req, res) => {
    const token = String(req.params.token || "").trim();
    if (!/^[a-f0-9]{48,64}$/i.test(token)) fail(404, "Display session not found");
    const session = await DisplaySession.findOne({
      token,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!session) fail(404, "Display session expired or unavailable");
    res.json(publicDisplayPayload(session));
  });

  app.get("/api/public/display/:token/stream", async (req, res) => {
    const token = String(req.params.token || "").trim();
    if (!/^[a-f0-9]{48,64}$/i.test(token))
      return res.status(404).end();
    const session = await DisplaySession.findOne({
      token,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!session) return res.status(404).end();

    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify(publicDisplayPayload(session))}\n\n`);

    const onUpdate = (payload) => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {}
    };
    const onClose = () => {
      try {
        res.write(`event: closed\ndata: {}\n\n`);
        res.end();
      } catch {}
    };
    displayBus.on(`update:${token}`, onUpdate);
    displayBus.on(`close:${token}`, onClose);

    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {}
    }, 25000);

    req.on("close", () => {
      clearInterval(keepAlive);
      displayBus.off(`update:${token}`, onUpdate);
      displayBus.off(`close:${token}`, onClose);
    });
  });
}

export function mountAdminOperations(app) {
  const admin = roles("superadmin");

  app.get("/api/admin/shops/:id", admin, async (req, res) => {
    const shopId = recordId(req);
    const shop = await Shop.findById(shopId).populate("planId").lean();
    if (!shop) fail(404, "Shop not found");
    const [owners, cashierCount, productCount, saleAgg, refundAgg, renewals, recentAudits] =
      await Promise.all([
        User.find({ shopId, role: "owner" })
          .select("name email phone active lastLoginAt createdAt")
          .lean(),
        User.countDocuments({ shopId, role: "cashier" }),
        Product.countDocuments({ shopId }),
        Sale.aggregate([
          { $match: { shopId: shop._id } },
          {
            $group: {
              _id: null,
              totalSalesMinor: { $sum: "$totalMinor" },
              totalTransactions: { $sum: 1 },
              lastSaleAt: { $max: "$createdAt" },
            },
          },
        ]),
        Refund.aggregate([
          { $match: { shopId: shop._id, status: "completed" } },
          { $group: { _id: null, totalRefundedMinor: { $sum: "$totalMinor" } } },
        ]),
        Renewal.find({ shopId }).sort({ createdAt: -1 }).limit(10).lean(),
        Audit.find({ shopId }).sort({ createdAt: -1 }).limit(20).lean(),
      ]);
    const allUsersLastLogin = await User.findOne({
      shopId,
      lastLoginAt: { $ne: null },
    })
      .sort({ lastLoginAt: -1 })
      .select("lastLoginAt")
      .lean();
    const saleStats = saleAgg[0] || {
      totalSalesMinor: 0,
      totalTransactions: 0,
      lastSaleAt: null,
    };
    res.json({
      ...shop,
      owner: owners[0] || null,
      cashierCount,
      productCount,
      totalSalesMinor: saleStats.totalSalesMinor,
      totalRefundedMinor: refundAgg[0]?.totalRefundedMinor || 0,
      netSalesMinor:
        saleStats.totalSalesMinor - (refundAgg[0]?.totalRefundedMinor || 0),
      totalTransactions: saleStats.totalTransactions,
      lastSaleAt: saleStats.lastSaleAt,
      lastLoginAt: allUsersLastLogin?.lastLoginAt || owners[0]?.lastLoginAt || null,
      pendingRenewals: renewals.filter((r) => r.status === "pending").length,
      renewals,
      recentAudits,
    });
  });

  app.get("/api/admin/backups", admin, async (req, res) => {
    const cfg = backupConfig();
    const jobs = await BackupJob.find().sort({ createdAt: -1 }).limit(50).lean();
    res.json({
      config: {
        enabled: cfg.enabled,
        intervalHours: cfg.intervalHours,
        retentionDays: cfg.retentionDays,
        maxFiles: cfg.maxFiles,
        storage:
          cfg.bucket &&
          process.env.SUPABASE_URL &&
          process.env.SUPABASE_SERVICE_ROLE_KEY
            ? "supabase"
            : "local",
      },
      jobs: jobs.map((j) => ({
        ...j,
        location: j.storage === "local" ? j.filename : j.location,
        downloadable: j.storage === "local" && j.status === "completed",
      })),
    });
  });

  app.post("/api/admin/backups", admin, async (req, res) => {
    const job = await runBackup({ trigger: "manual", createdBy: req.user._id });
    await audit(
      req,
      "backup.manual",
      { jobId: job._id, status: job.status, bytes: job.bytes },
      undefined,
      null,
    );
    res.status(201).json(job);
  });

  app.get("/api/admin/backups/:id/download", admin, async (req, res) => {
    const job = await BackupJob.findById(recordId(req)).lean();
    if (!job || job.storage !== "local" || job.status !== "completed")
      fail(404, "Local backup archive not found");
    const full = resolveLocalBackupPath(job.filename);
    if (!full) fail(404, "Backup file is no longer on disk");
    res.download(full, job.filename);
  });
}

export function mountTenantOperations(app) {
  const owner = roles("owner");

  // --- OWNER DASHBOARD AGGREGATION ---
  app.get("/api/dashboard", owner, async (req, res) => {
    const shopId = req.user.shopId;
    const now = new Date();
    const todayStr = colomboTodayString(now);
    const today = colomboDayRange(todayStr);
    const monthStart = colomboMonthStart(now);
    const range = String(req.query.range || "30d");

    let rangeStart = null;
    let rangeEnd = null;
    if (range === "today") {
      rangeStart = today.start;
      rangeEnd = today.end;
    } else if (range === "7d") {
      rangeStart = new Date(today.start.getTime() - 6 * 86400000);
      rangeEnd = today.end;
    } else if (range === "30d") {
      rangeStart = new Date(today.start.getTime() - 29 * 86400000);
      rangeEnd = today.end;
    } else if (range === "month") {
      rangeStart = monthStart;
      rangeEnd = today.end;
    } else if (range === "custom") {
      if (req.query.from) rangeStart = new Date(z.iso.datetime().parse(req.query.from));
      if (req.query.to) rangeEnd = new Date(z.iso.datetime().parse(req.query.to));
    }

    const matchRange = { shopId };
    const refundMatchRange = { shopId, status: "completed" };
    if (rangeStart || rangeEnd) {
      matchRange.createdAt = {};
      refundMatchRange.processedAt = {};
      if (rangeStart) {
        matchRange.createdAt.$gte = rangeStart;
        refundMatchRange.processedAt.$gte = rangeStart;
      }
      if (rangeEnd) {
        matchRange.createdAt.$lt = rangeEnd;
        refundMatchRange.processedAt.$lt = rangeEnd;
      }
    }

    const [
      allTimeSales,
      allTimeRefunds,
      todaySalesAgg,
      todayRefundsAgg,
      monthSalesAgg,
      monthRefundsAgg,
      rangeSalesAgg,
      rangeRefundsAgg,
      productStats,
      lowStockItems,
      trendAgg,
      refundTrendAgg,
      bestSellers,
      cashierActivity,
      paymentSplit,
      recentSales,
      pendingRefundCount,
      openShiftCount,
      staffCount,
    ] = await Promise.all([
      Sale.aggregate([
        { $match: { shopId } },
        {
          $group: {
            _id: null,
            grossMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
          },
        },
      ]),
      Refund.aggregate([
        { $match: { shopId, status: "completed" } },
        { $group: { _id: null, refundedMinor: { $sum: "$totalMinor" } } },
      ]),
      Sale.aggregate([
        { $match: { shopId, createdAt: { $gte: today.start, $lt: today.end } } },
        {
          $group: {
            _id: null,
            grossMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
          },
        },
      ]),
      Refund.aggregate([
        {
          $match: {
            shopId,
            status: "completed",
            processedAt: { $gte: today.start, $lt: today.end },
          },
        },
        { $group: { _id: null, refundedMinor: { $sum: "$totalMinor" } } },
      ]),
      Sale.aggregate([
        { $match: { shopId, createdAt: { $gte: monthStart, $lt: today.end } } },
        {
          $group: {
            _id: null,
            grossMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
          },
        },
      ]),
      Refund.aggregate([
        {
          $match: {
            shopId,
            status: "completed",
            processedAt: { $gte: monthStart, $lt: today.end },
          },
        },
        { $group: { _id: null, refundedMinor: { $sum: "$totalMinor" } } },
      ]),
      Sale.aggregate([
        { $match: matchRange },
        {
          $group: {
            _id: null,
            grossMinor: { $sum: "$totalMinor" },
            taxMinor: { $sum: "$taxMinor" },
            discountMinor: { $sum: "$discountMinor" },
            bills: { $sum: 1 },
          },
        },
      ]),
      Refund.aggregate([
        { $match: refundMatchRange },
        {
          $group: {
            _id: null,
            refundedMinor: { $sum: "$totalMinor" },
            count: { $sum: 1 },
          },
        },
      ]),
      Product.aggregate([
        { $match: { shopId } },
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            active: { $sum: { $cond: ["$active", 1, 0] } },
            outOfStock: {
              $sum: {
                $cond: [
                  { $and: ["$active", { $lte: ["$stockMilli", 0] }] },
                  1,
                  0,
                ],
              },
            },
            lowStock: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      "$active",
                      { $gt: ["$stockMilli", 0] },
                      { $lte: ["$stockMilli", "$minStockMilli"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            inventoryValueMinor: {
              $sum: {
                $cond: [
                  { $and: ["$active", { $gt: ["$stockMilli", 0] }] },
                  {
                    $divide: [
                      { $multiply: ["$costMinor", "$stockMilli"] },
                      1000,
                    ],
                  },
                  0,
                ],
              },
            },
            retailValueMinor: {
              $sum: {
                $cond: [
                  { $and: ["$active", { $gt: ["$stockMilli", 0] }] },
                  {
                    $divide: [
                      { $multiply: ["$priceMinor", "$stockMilli"] },
                      1000,
                    ],
                  },
                  0,
                ],
              },
            },
          },
        },
      ]),
      Product.find({
        shopId,
        active: true,
        $expr: { $lte: ["$stockMilli", "$minStockMilli"] },
      })
        .sort({ stockMilli: 1 })
        .limit(8)
        .select("name sku unit stockMilli minStockMilli priceMinor")
        .lean(),
      Sale.aggregate([
        { $match: matchRange },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: "$createdAt",
                timezone: "Asia/Colombo",
              },
            },
            grossMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Refund.aggregate([
        { $match: refundMatchRange },
        {
          $group: {
            _id: {
              $dateToString: {
                format: "%Y-%m-%d",
                date: "$processedAt",
                timezone: "Asia/Colombo",
              },
            },
            refundedMinor: { $sum: "$totalMinor" },
          },
        },
        { $sort: { _id: 1 } },
      ]),
      Sale.aggregate([
        { $match: matchRange },
        { $unwind: "$lines" },
        {
          $group: {
            _id: "$lines.productId",
            name: { $first: "$lines.name" },
            unit: { $first: "$lines.unit" },
            qtyMilli: { $sum: "$lines.qtyMilli" },
            revenueMinor: { $sum: "$lines.totalMinor" },
          },
        },
        { $sort: { revenueMinor: -1 } },
        { $limit: 8 },
      ]),
      Sale.aggregate([
        { $match: matchRange },
        {
          $group: {
            _id: "$cashierId",
            cashierName: { $first: "$cashierName" },
            bills: { $sum: 1 },
            grossMinor: { $sum: "$totalMinor" },
            lastSaleAt: { $max: "$createdAt" },
          },
        },
        { $sort: { grossMinor: -1 } },
      ]),
      Sale.aggregate([
        { $match: matchRange },
        {
          $group: {
            _id: "$paymentMethod",
            totalMinor: { $sum: "$totalMinor" },
            bills: { $sum: 1 },
          },
        },
      ]),
      Sale.find({ shopId })
        .sort({ createdAt: -1 })
        .limit(10)
        .select(
          "invoice cashierName paymentMethod totalMinor refundedMinor refundStatus createdAt source",
        )
        .lean(),
      Refund.countDocuments({ shopId, status: "pending" }),
      Shift.countDocuments({ shopId, status: "open" }),
      User.countDocuments({ shopId, role: "cashier", active: true }),
    ]);

    const refundByDay = new Map(
      refundTrendAgg.map((r) => [r._id, r.refundedMinor]),
    );
    const trends = trendAgg.map((t) => {
      const refunded = refundByDay.get(t._id) || 0;
      return {
        date: t._id,
        grossMinor: t.grossMinor,
        refundedMinor: refunded,
        netMinor: t.grossMinor - refunded,
        bills: t.bills,
      };
    });

    const allGross = allTimeSales[0]?.grossMinor || 0;
    const allRef = allTimeRefunds[0]?.refundedMinor || 0;
    const todayGross = todaySalesAgg[0]?.grossMinor || 0;
    const todayRef = todayRefundsAgg[0]?.refundedMinor || 0;
    const monthGross = monthSalesAgg[0]?.grossMinor || 0;
    const monthRef = monthRefundsAgg[0]?.refundedMinor || 0;
    const rangeGross = rangeSalesAgg[0]?.grossMinor || 0;
    const rangeRef = rangeRefundsAgg[0]?.refundedMinor || 0;
    const rangeBills = rangeSalesAgg[0]?.bills || 0;
    const pStats = productStats[0] || {
      total: 0,
      active: 0,
      lowStock: 0,
      outOfStock: 0,
      inventoryValueMinor: 0,
      retailValueMinor: 0,
    };

    res.json({
      range,
      generatedAt: now.toISOString(),
      totals: {
        allTimeGrossMinor: allGross,
        allTimeRefundedMinor: allRef,
        allTimeNetMinor: allGross - allRef,
        allTimeBills: allTimeSales[0]?.bills || 0,
        todayGrossMinor: todayGross,
        todayRefundedMinor: todayRef,
        todayNetMinor: todayGross - todayRef,
        todayBills: todaySalesAgg[0]?.bills || 0,
        monthGrossMinor: monthGross,
        monthRefundedMinor: monthRef,
        monthNetMinor: monthGross - monthRef,
        monthBills: monthSalesAgg[0]?.bills || 0,
        rangeGrossMinor: rangeGross,
        rangeRefundedMinor: rangeRef,
        rangeNetMinor: rangeGross - rangeRef,
        rangeBills,
        rangeTaxMinor: rangeSalesAgg[0]?.taxMinor || 0,
        rangeDiscountMinor: rangeSalesAgg[0]?.discountMinor || 0,
        rangeRefundCount: rangeRefundsAgg[0]?.count || 0,
        averageBillMinor:
          rangeBills > 0 ? Math.round(rangeGross / rangeBills) : 0,
      },
      inventory: {
        totalProducts: pStats.total,
        activeProducts: pStats.active,
        lowStockProducts: pStats.lowStock,
        outOfStockProducts: pStats.outOfStock,
        inventoryCostMinor: Math.round(pStats.inventoryValueMinor || 0),
        inventoryRetailMinor: Math.round(pStats.retailValueMinor || 0),
        lowStockItems,
      },
      operations: {
        pendingRefunds: pendingRefundCount,
        openShifts: openShiftCount,
        activeCashiers: staffCount,
      },
      trends,
      bestSellers,
      cashierActivity,
      paymentSplit,
      recentTransactions: recentSales,
    });
  });

  // --- CUSTOMER DISPLAY SESSIONS ---
  app.post("/api/display-sessions", async (req, res) => {
    const token = randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
    const shop = req.shop;
    const session = await DisplaySession.create({
      token,
      shopId: req.user.shopId,
      cashierId: req.user._id,
      cashierName: req.user.name,
      shopSnapshot: {
        name: shop.name,
        logoUrl: shop.image?.url || "",
        footer: shop.footer || "Thank you for shopping with us!",
      },
      state: {
        status: "idle",
        items: [],
        subtotalMinor: 0,
        discountMinor: 0,
        taxMinor: 0,
        totalMinor: 0,
        message: "Welcome! Ready for your order.",
        updatedAt: new Date(),
      },
      expiresAt,
    });
    res.status(201).json(publicDisplayPayload(session));
  });

  app.put("/api/display-sessions/:token", async (req, res) => {
    const token = String(req.params.token || "").trim();
    const b = z
      .object({
        status: z.enum(["idle", "active", "paid"]),
        items: z
          .array(
            z.object({
              name: z.string().max(160),
              unit: z.string().max(24),
              qtyMilli: z.number().int().min(0).max(100000000),
              priceMinor: money,
              lineTotalMinor: money,
            }),
          )
          .max(100)
          .default([]),
        subtotalMinor: money.default(0),
        discountMinor: money.default(0),
        taxMinor: money.default(0),
        totalMinor: money.default(0),
        paymentMethod: z.enum(["", "cash", "card"]).default(""),
        receivedMinor: money.default(0),
        changeMinor: money.default(0),
        invoice: z.string().max(80).default(""),
        message: z.string().max(200).default(""),
      })
      .parse(req.body);

    const session = await DisplaySession.findOneAndUpdate(
      {
        token,
        shopId: req.user.shopId,
        cashierId: req.user._id,
      },
      {
        $set: {
          state: { ...b, updatedAt: new Date() },
          expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
        },
      },
      { new: true },
    ).lean();
    if (!session) fail(404, "Display session not found");
    const payload = publicDisplayPayload(session);
    displayBus.emit(`update:${token}`, payload);
    res.json(payload);
  });

  app.delete("/api/display-sessions/:token", async (req, res) => {
    const token = String(req.params.token || "").trim();
    const deleted = await DisplaySession.deleteOne({
      token,
      shopId: req.user.shopId,
      cashierId: req.user._id,
    });
    if (!deleted.deletedCount) fail(404, "Display session not found");
    displayBus.emit(`close:${token}`);
    res.json({ ok: true });
  });

  // --- OFFLINE SALE SYNC ---
  app.post("/api/sales/sync", async (req, res) => {
    const b = z
      .object({
        sales: z.array(saleSchema).min(1).max(50),
      })
      .parse(req.body);

    const results = [];
    for (const item of b.sales) {
      try {
        if (item.discountBps && req.user.role !== "owner") {
          results.push({
            key: item.key,
            status: "failed",
            message: "Only owners may apply discounts",
          });
          continue;
        }
        const out = await withShop(req, ({ session, shop }) =>
          executeSaleInSession({
            req,
            body: item,
            source: "offline-sync",
            session,
            shop,
          }),
        );
        results.push({
          key: item.key,
          status: out.duplicate ? "duplicate" : "synced",
          sale: sanitizeSale(out.sale, req.user.role),
        });
      } catch (err) {
        const status = err.status || 500;
        results.push({
          key: item.key,
          status: status === 409 ? "conflict" : "failed",
          code: status,
          message:
            status === 500
              ? "Server error while syncing sale"
              : err.message || "Sync conflict",
        });
      }
    }
    res.json({ results });
  });

  // --- REFUNDS & RETURNS ---
  const refundCreateSchema = z.object({
    key: z.string().uuid(),
    saleId: id,
    items: z
      .array(
        z.object({
          productId: id,
          qtyMilli: z.number().int().min(1).max(100000000),
          resaleable: z.boolean().default(true),
        }),
      )
      .min(1)
      .max(100),
    refundMethod: z.enum(["cash", "card"]).default("cash"),
    reason: z.string().trim().min(3).max(200),
    note: z.string().trim().max(500).default(""),
  });

  async function applyRefundEffects({ req, refund, sale, session }) {
    const openShift = await Shift.findOne({
      ...scoped(req),
      cashierId: req.user._id,
      status: "open",
    }).session(session);

    for (const item of refund.items) {
      const saleLine = sale.lines.find(
        (l) => String(l.productId) === String(item.productId),
      );
      if (!saleLine) fail(400, `Product ${item.name} is not on the original sale`);
      const remaining = saleLine.qtyMilli - (saleLine.refundedQtyMilli || 0);
      if (item.qtyMilli > remaining)
        fail(
          409,
          `Refund quantity exceeds remaining sold quantity for ${saleLine.name}`,
        );
      saleLine.refundedQtyMilli = (saleLine.refundedQtyMilli || 0) + item.qtyMilli;

      if (item.resaleable) {
        const p = await Product.findOneAndUpdate(
          { _id: item.productId, ...scoped(req) },
          { $inc: { stockMilli: item.qtyMilli } },
          { new: true, session },
        );
        if (p) {
          item.restocked = true;
          await Movement.create(
            [
              {
                ...scoped(req),
                productId: p._id,
                productName: p.name,
                type: "refund",
                deltaMilli: item.qtyMilli,
                balanceMilli: p.stockMilli,
                reason: `Refund ${refund.refundNumber}: ${refund.reason}`,
                userId: req.user._id,
                saleId: sale._id,
                refId: refund._id,
              },
            ],
            { session },
          );
        }
      } else {
        const p = await Product.findOne({
          _id: item.productId,
          ...scoped(req),
        })
          .select("stockMilli name")
          .session(session);
        item.restocked = false;
        if (p) {
          await Movement.create(
            [
              {
                ...scoped(req),
                productId: p._id,
                productName: p.name,
                type: "damage",
                deltaMilli: 0,
                balanceMilli: p.stockMilli,
                reason: `Damaged return ${refund.refundNumber}: ${refund.reason}`,
                userId: req.user._id,
                saleId: sale._id,
                refId: refund._id,
              },
            ],
            { session },
          );
        }
      }
    }

    sale.refundedMinor = (sale.refundedMinor || 0) + refund.totalMinor;
    const allRefunded = sale.lines.every(
      (l) => (l.refundedQtyMilli || 0) >= l.qtyMilli,
    );
    sale.refundStatus = allRefunded ? "full" : "partial";
    await sale.save({ session });

    refund.status = "completed";
    refund.approvedBy = req.user._id;
    refund.approvedByName = req.user.name;
    refund.processedAt = new Date();
    refund.shiftId = openShift?._id || null;
    await refund.save({ session });

    if (openShift && refund.refundMethod === "cash") {
      openShift.cashRefundsMinor += refund.totalMinor;
      openShift.expectedCashMinor = calculateShiftExpected(openShift);
      await openShift.save({ session });
    }
  }

  app.get("/api/refunds", async (req, res) => {
    const f = scoped(req);
    if (req.user.role === "cashier") f.cashierId = req.user._id;
    if (req.query.status && ["pending", "completed", "rejected"].includes(req.query.status))
      f.status = req.query.status;
    res.json(await Refund.find(f).sort({ createdAt: -1 }).limit(300).lean());
  });

  app.get("/api/sales/:id/refunds", async (req, res) => {
    const saleId = recordId(req);
    const f = { shopId: req.user.shopId, _id: saleId };
    if (req.user.role === "cashier") f.cashierId = req.user._id;
    if (!(await Sale.exists(f))) fail(404, "Sale not found");
    res.json(
      await Refund.find({ shopId: req.user.shopId, saleId })
        .sort({ createdAt: -1 })
        .lean(),
    );
  });

  app.post("/api/refunds", async (req, res) => {
    const b = refundCreateSchema.parse(req.body);
    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          ...b,
          items: [...b.items].sort((a, c) =>
            a.productId.localeCompare(c.productId),
          ),
        }),
      )
      .digest("hex");

    const result = await withShop(req, async ({ session, shop }) => {
      const existing = await Refund.findOne({
        ...scoped(req),
        key: b.key,
      }).session(session);
      if (existing) {
        if (existing.requestHash !== requestHash)
          fail(409, "Refund key already used for a different request");
        return existing;
      }

      const sale = await Sale.findOne({
        _id: b.saleId,
        ...scoped(req),
        ...(req.user.role === "cashier" ? { cashierId: req.user._id } : {}),
      }).session(session);
      if (!sale) fail(404, "Original sale not found");

      const seen = new Set();
      let totalMinor = 0;
      const refundItems = b.items.map((item) => {
        if (seen.has(item.productId)) fail(400, "Duplicate product in refund");
        seen.add(item.productId);
        const line = sale.lines.find(
          (l) => String(l.productId) === item.productId,
        );
        if (!line) fail(400, "Returned product was not on the original sale");
        const remaining = line.qtyMilli - (line.refundedQtyMilli || 0);
        if (item.qtyMilli > remaining)
          fail(
            409,
            `Only ${remaining / 1000} ${line.unit} left to refund for ${line.name}`,
          );
        const isFullRemaining = item.qtyMilli === remaining;
        const alreadyRefundedQty = line.refundedQtyMilli || 0;
        const lineTotal = isFullRemaining
          ? line.totalMinor -
            roundedRatio(line.totalMinor, alreadyRefundedQty, line.qtyMilli)
          : roundedRatio(line.totalMinor, item.qtyMilli, line.qtyMilli);
        const lineDiscount = roundedRatio(
          line.discountMinor,
          item.qtyMilli,
          line.qtyMilli,
        );
        const lineTax = roundedRatio(line.taxMinor, item.qtyMilli, line.qtyMilli);
        totalMinor += lineTotal;
        return {
          productId: line.productId,
          name: line.name,
          unit: line.unit,
          qtyMilli: item.qtyMilli,
          priceMinor: line.priceMinor,
          discountMinor: lineDiscount,
          taxMinor: lineTax,
          totalMinor: lineTotal,
          resaleable: item.resaleable,
          restocked: false,
        };
      });

      const seq = await nextSequence(shop._id, "refund", session);
      const refundNumber = `RF-${String(seq).padStart(5, "0")}`;

      const [refund] = await Refund.create(
        [
          {
            ...scoped(req),
            key: b.key,
            requestHash,
            refundNumber,
            saleId: sale._id,
            invoice: sale.invoice,
            cashierId: req.user._id,
            cashierName: req.user.name,
            status: req.user.role === "owner" ? "completed" : "pending",
            items: refundItems,
            totalMinor,
            refundMethod: b.refundMethod,
            reason: b.reason,
            note: b.note,
          },
        ],
        { session },
      );

      if (req.user.role === "owner") {
        await applyRefundEffects({ req, refund, sale, session });
        await audit(
          req,
          "refund.complete",
          { refundId: refund._id, saleId: sale._id, totalMinor },
          session,
        );
      } else {
        await audit(
          req,
          "refund.request",
          { refundId: refund._id, saleId: sale._id, totalMinor },
          session,
        );
      }
      return refund;
    });
    res.status(201).json(result);
  });

  app.post("/api/refunds/:id/approve", owner, async (req, res) => {
    const adminNote = z.string().trim().max(500).default("").parse(req.body?.note || "");
    const result = await withShop(req, async ({ session }) => {
      const refund = await Refund.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!refund) fail(404, "Refund not found");
      if (refund.status === "completed") return refund;
      if (refund.status === "rejected")
        fail(409, "Rejected refund cannot be approved");
      const sale = await Sale.findOne({
        _id: refund.saleId,
        ...scoped(req),
      }).session(session);
      if (!sale) fail(404, "Original sale not found");
      refund.adminNote = adminNote;
      await applyRefundEffects({ req, refund, sale, session });
      await audit(
        req,
        "refund.approve",
        { refundId: refund._id, totalMinor: refund.totalMinor },
        session,
      );
      return refund;
    });
    res.json(result);
  });

  app.post("/api/refunds/:id/reject", owner, async (req, res) => {
    const adminNote = z.string().trim().min(3).max(500).parse(req.body?.note || "");
    const result = await withShop(req, async ({ session }) => {
      const refund = await Refund.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!refund) fail(404, "Refund not found");
      if (refund.status === "rejected") return refund;
      if (refund.status === "completed")
        fail(409, "Completed refund cannot be rejected");
      refund.status = "rejected";
      refund.adminNote = adminNote;
      refund.approvedBy = req.user._id;
      refund.approvedByName = req.user.name;
      refund.processedAt = new Date();
      await refund.save({ session });
      await audit(req, "refund.reject", { refundId: refund._id, adminNote }, session);
      return refund;
    });
    res.json(result);
  });

  // --- CASHIER SHIFTS & CASH DRAWER ---
  app.get("/api/shifts/current", async (req, res) => {
    const shift = await Shift.findOne({
      ...scoped(req),
      cashierId: req.user._id,
      status: "open",
    }).lean();
    res.json(shift || null);
  });

  app.get("/api/shifts", async (req, res) => {
    const f = scoped(req);
    if (req.user.role === "cashier") f.cashierId = req.user._id;
    res.json(await Shift.find(f).sort({ openedAt: -1 }).limit(100).lean());
  });

  app.post("/api/shifts/open", async (req, res) => {
    const b = z
      .object({
        openingCashMinor: money,
        notes: z.string().trim().max(300).default(""),
      })
      .parse(req.body);
    const shift = await withShop(req, async ({ session }) => {
      const existing = await Shift.findOne({
        ...scoped(req),
        cashierId: req.user._id,
        status: "open",
      }).session(session);
      if (existing) fail(409, "You already have an open shift");
      const [created] = await Shift.create(
        [
          {
            ...scoped(req),
            cashierId: req.user._id,
            cashierName: req.user.name,
            status: "open",
            openedAt: new Date(),
            openingCashMinor: b.openingCashMinor,
            expectedCashMinor: b.openingCashMinor,
            notes: b.notes,
          },
        ],
        { session },
      );
      await audit(
        req,
        "shift.open",
        { shiftId: created._id, openingCashMinor: b.openingCashMinor },
        session,
      );
      return created;
    });
    res.status(201).json(shift);
  });

  app.post("/api/shifts/:id/movement", async (req, res) => {
    const b = z
      .object({
        type: z.enum(["cash_in", "cash_out"]),
        amountMinor: z.number().int().min(1).max(100000000),
        reason: z.string().trim().min(3).max(200),
      })
      .parse(req.body);
    const shift = await withShop(req, async ({ session }) => {
      const s = await Shift.findOne({
        _id: recordId(req),
        ...scoped(req),
        ...(req.user.role === "cashier" ? { cashierId: req.user._id } : {}),
      }).session(session);
      if (!s) fail(404, "Shift not found");
      if (s.status !== "open") fail(409, "Cannot modify a closed shift");
      if (b.type === "cash_in") s.cashInMinor += b.amountMinor;
      else s.cashOutMinor += b.amountMinor;
      s.expectedCashMinor = calculateShiftExpected(s);
      s.entries.push({
        type: b.type,
        amountMinor: b.amountMinor,
        reason: b.reason,
        userId: req.user._id,
        userName: req.user.name,
        createdAt: new Date(),
      });
      await s.save({ session });
      await audit(req, `shift.${b.type}`, { shiftId: s._id, ...b }, session);
      return s;
    });
    res.json(shift);
  });

  app.post("/api/shifts/:id/close", async (req, res) => {
    const b = z
      .object({
        actualCashMinor: money,
        notes: z.string().trim().max(500).default(""),
      })
      .parse(req.body);
    const shift = await withShop(req, async ({ session }) => {
      const s = await Shift.findOne({
        _id: recordId(req),
        ...scoped(req),
        ...(req.user.role === "cashier" ? { cashierId: req.user._id } : {}),
      }).session(session);
      if (!s) fail(404, "Shift not found");
      if (s.status === "closed") fail(409, "Shift is already closed");
      s.expectedCashMinor = calculateShiftExpected(s);
      s.actualCashMinor = b.actualCashMinor;
      s.varianceMinor = b.actualCashMinor - s.expectedCashMinor;
      s.status = "closed";
      s.closedAt = new Date();
      s.closedBy = req.user._id;
      s.closedByName = req.user.name;
      if (b.notes) s.notes = b.notes;
      await s.save({ session });
      await audit(
        req,
        "shift.close",
        {
          shiftId: s._id,
          expectedCashMinor: s.expectedCashMinor,
          actualCashMinor: s.actualCashMinor,
          varianceMinor: s.varianceMinor,
        },
        session,
      );
      return s;
    });
    res.json(shift);
  });

  app.post("/api/shifts/:id/reopen", owner, async (req, res) => {
    const reason = z.string().trim().min(3).max(300).parse(req.body?.reason || "");
    const shift = await withShop(req, async ({ session }) => {
      const s = await Shift.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!s) fail(404, "Shift not found");
      if (s.status === "open") return s;
      const conflict = await Shift.exists({
        ...scoped(req),
        cashierId: s.cashierId,
        status: "open",
      }).session(session);
      if (conflict)
        fail(409, "This cashier already has another open shift");
      s.status = "open";
      s.reopenedBy = req.user._id;
      s.reopenedAt = new Date();
      s.entries.push({
        type: "adjustment",
        amountMinor: 0,
        reason: `Reopened: ${reason}`,
        userId: req.user._id,
        userName: req.user.name,
        createdAt: new Date(),
      });
      await s.save({ session });
      await audit(req, "shift.reopen", { shiftId: s._id, reason }, session);
      return s;
    });
    res.json(shift);
  });

  app.post("/api/shifts/:id/adjust", owner, async (req, res) => {
    const b = z
      .object({
        actualCashMinor: money,
        reason: z.string().trim().min(3).max(300),
      })
      .parse(req.body);
    const shift = await withShop(req, async ({ session }) => {
      const s = await Shift.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!s) fail(404, "Shift not found");
      const delta = b.actualCashMinor - (s.actualCashMinor || 0);
      s.actualCashMinor = b.actualCashMinor;
      s.expectedCashMinor = calculateShiftExpected(s);
      s.varianceMinor = s.actualCashMinor - s.expectedCashMinor;
      s.adjustmentApprovedBy = req.user._id;
      s.adjustmentApprovedByName = req.user.name;
      s.entries.push({
        type: "adjustment",
        amountMinor: delta,
        reason: b.reason,
        userId: req.user._id,
        userName: req.user.name,
        createdAt: new Date(),
      });
      await s.save({ session });
      await audit(req, "shift.adjust", { shiftId: s._id, ...b }, session);
      return s;
    });
    res.json(shift);
  });

  // --- SUPPLIERS ---
  const supplierSchema = z.object({
    name: z.string().trim().min(1).max(160),
    contactName: z.string().trim().max(120).default(""),
    phone: z.string().trim().max(40).default(""),
    email: z
      .string()
      .trim()
      .max(254)
      .default("")
      .refine((v) => !v || z.string().email().safeParse(v).success, "Invalid email"),
    address: z.string().trim().max(300).default(""),
    notes: z.string().trim().max(500).default(""),
    balanceMinor: z.number().int().min(-100000000).max(100000000).default(0),
    active: z.boolean().default(true),
  });

  app.get("/api/suppliers", owner, async (req, res) => {
    const f = scoped(req);
    if (req.query.active === "true") f.active = true;
    res.json(await Supplier.find(f).sort({ name: 1 }).lean());
  });

  app.post("/api/suppliers", owner, async (req, res) => {
    const b = supplierSchema.parse(req.body);
    const created = await withShop(req, async ({ session }) => {
      const [s] = await Supplier.create([{ ...b, ...scoped(req) }], { session });
      await audit(req, "supplier.create", { supplierId: s._id }, session);
      return s;
    });
    res.status(201).json(created);
  });

  app.put("/api/suppliers/:id", owner, async (req, res) => {
    const b = supplierSchema.parse(req.body);
    const updated = await withShop(req, async ({ session }) => {
      const s = await Supplier.findOneAndUpdate(
        { _id: recordId(req), ...scoped(req) },
        { $set: b },
        { new: true, session },
      );
      if (!s) fail(404, "Supplier not found");
      await audit(req, "supplier.update", { supplierId: s._id }, session);
      return s;
    });
    res.json(updated);
  });

  app.delete("/api/suppliers/:id", owner, async (req, res) => {
    const archived = await withShop(req, async ({ session }) => {
      const s = await Supplier.findOneAndUpdate(
        { _id: recordId(req), ...scoped(req) },
        { $set: { active: false } },
        { new: true, session },
      );
      if (!s) fail(404, "Supplier not found");
      await audit(req, "supplier.archive", { supplierId: s._id }, session);
      return s;
    });
    res.json(archived);
  });

  // --- PURCHASE ORDERS ---
  const poSchema = z.object({
    supplierId: id,
    invoiceNumber: z.string().trim().max(80).default(""),
    status: z.enum(["draft", "ordered"]).default("ordered"),
    items: z
      .array(
        z.object({
          productId: id,
          orderedQtyMilli: z.number().int().min(1).max(1000000000),
          unitCostMinor: money,
        }),
      )
      .min(1)
      .max(100),
    discountMinor: money.default(0),
    additionalCostMinor: money.default(0),
    notes: z.string().trim().max(500).default(""),
  });

  app.get("/api/purchases", owner, async (req, res) => {
    res.json(
      await PurchaseOrder.find(scoped(req))
        .sort({ createdAt: -1 })
        .limit(300)
        .lean(),
    );
  });

  app.post("/api/purchases", owner, async (req, res) => {
    const b = poSchema.parse(req.body);
    const created = await withShop(req, async ({ session, shop }) => {
      const supplier = await Supplier.findOne({
        _id: b.supplierId,
        ...scoped(req),
      }).session(session);
      if (!supplier) fail(400, "Supplier not found in this shop");

      const seen = new Set();
      let subtotalMinor = 0;
      const items = [];
      const customUnits = await Unit.find(scoped(req)).session(session);
      const customUnitMap = new Map(customUnits.map((u) => [u.normalizedSymbol, u]));
      for (const item of b.items) {
        if (seen.has(item.productId)) fail(400, "Duplicate product in purchase order");
        seen.add(item.productId);
        const p = await Product.findOne({
          _id: item.productId,
          ...scoped(req),
        }).session(session);
        if (!p) fail(400, "Product not found in this shop");
        if (unitRequiresWholeNumber(p.unit, customUnitMap) && item.orderedQtyMilli % 1000 !== 0)
          fail(400, `Quantities for unit "${p.unit}" must be whole numbers`);
        const lineTotalMinor = roundedRatio(
          item.unitCostMinor,
          item.orderedQtyMilli,
          1000,
        );
        subtotalMinor += lineTotalMinor;
        items.push({
          productId: p._id,
          name: p.name,
          unit: p.unit,
          orderedQtyMilli: item.orderedQtyMilli,
          receivedQtyMilli: 0,
          unitCostMinor: item.unitCostMinor,
          lineTotalMinor,
        });
      }
      const totalMinor = Math.max(
        0,
        subtotalMinor - b.discountMinor + b.additionalCostMinor,
      );
      const seq = await nextSequence(shop._id, "po", session);
      const poNumber = `PO-${String(seq).padStart(5, "0")}`;
      const [po] = await PurchaseOrder.create(
        [
          {
            ...scoped(req),
            supplierId: supplier._id,
            supplierName: supplier.name,
            poNumber,
            invoiceNumber: b.invoiceNumber,
            status: b.status,
            items,
            subtotalMinor,
            discountMinor: b.discountMinor,
            additionalCostMinor: b.additionalCostMinor,
            totalMinor,
            notes: b.notes,
            createdBy: req.user._id,
            createdByName: req.user.name,
          },
        ],
        { session },
      );
      await audit(req, "purchase.create", { poId: po._id, poNumber }, session);
      return po;
    });
    res.status(201).json(created);
  });

  app.post("/api/purchases/:id/receive", owner, async (req, res) => {
    const b = z
      .object({
        key: z.string().uuid(),
        invoiceNumber: z.string().trim().max(80).default(""),
        note: z.string().trim().max(500).default(""),
        items: z
          .array(
            z.object({
              productId: id,
              qtyMilli: z.number().int().min(1).max(1000000000),
            }),
          )
          .min(1)
          .max(100),
      })
      .parse(req.body);

    const updated = await withShop(req, async ({ session }) => {
      const po = await PurchaseOrder.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!po) fail(404, "Purchase order not found");
      if (po.status === "cancelled") fail(409, "Cancelled purchase order cannot be received");
      // Idempotency guard: prevent duplicate receiving of the same receipt submission.
      if (po.receipts.some((r) => r.key === b.key)) return po;
      if (po.status === "received") fail(409, "Purchase order is already fully received");

      const seen = new Set();
      const receiptItems = [];
      let receivedValueMinor = 0;

      for (const reqItem of b.items) {
        if (seen.has(reqItem.productId)) fail(400, "Duplicate product in receipt");
        seen.add(reqItem.productId);
        const line = po.items.find(
          (l) => String(l.productId) === reqItem.productId,
        );
        if (!line) fail(400, "Product is not on this purchase order");
        const remaining = line.orderedQtyMilli - line.receivedQtyMilli;
        if (reqItem.qtyMilli > remaining)
          fail(
            409,
            `Receiving quantity exceeds remaining ordered quantity for ${line.name}`,
          );
        const p = await Product.findOneAndUpdate(
          { _id: line.productId, ...scoped(req) },
          {
            $inc: { stockMilli: reqItem.qtyMilli },
            ...(line.unitCostMinor > 0
              ? { $set: { costMinor: line.unitCostMinor } }
              : {}),
          },
          { new: true, session },
        );
        if (!p) fail(404, `Product ${line.name} no longer exists`);
        line.receivedQtyMilli += reqItem.qtyMilli;
        receivedValueMinor += roundedRatio(
          line.unitCostMinor,
          reqItem.qtyMilli,
          1000,
        );
        receiptItems.push({
          productId: p._id,
          name: p.name,
          qtyMilli: reqItem.qtyMilli,
          unitCostMinor: line.unitCostMinor,
        });
        await Movement.create(
          [
            {
              ...scoped(req),
              productId: p._id,
              productName: p.name,
              type: "purchase",
              deltaMilli: reqItem.qtyMilli,
              balanceMilli: p.stockMilli,
              reason: `PO ${po.poNumber} received${b.invoiceNumber ? ` (${b.invoiceNumber})` : ""}`,
              userId: req.user._id,
              refId: po._id,
            },
          ],
          { session },
        );
      }

      if (b.invoiceNumber) po.invoiceNumber = b.invoiceNumber;
      po.receipts.push({
        key: b.key,
        receivedAt: new Date(),
        receivedBy: req.user._id,
        receivedByName: req.user.name,
        invoiceNumber: b.invoiceNumber,
        note: b.note,
        items: receiptItems,
      });
      const allReceived = po.items.every(
        (l) => l.receivedQtyMilli >= l.orderedQtyMilli,
      );
      po.status = allReceived ? "received" : "partial";
      await po.save({ session });

      await Supplier.updateOne(
        { _id: po.supplierId, ...scoped(req) },
        { $inc: { balanceMinor: receivedValueMinor } },
        { session },
      );

      await audit(
        req,
        "purchase.receive",
        { poId: po._id, poNumber: po.poNumber, status: po.status, receiptKey: b.key },
        session,
      );
      return po;
    });
    res.json(updated);
  });

  app.post("/api/purchases/:id/cancel", owner, async (req, res) => {
    const updated = await withShop(req, async ({ session }) => {
      const po = await PurchaseOrder.findOne({
        _id: recordId(req),
        ...scoped(req),
      }).session(session);
      if (!po) fail(404, "Purchase order not found");
      if (po.receipts.length > 0)
        fail(409, "Cannot cancel a purchase order after stock was received");
      po.status = "cancelled";
      await po.save({ session });
      await audit(req, "purchase.cancel", { poId: po._id }, session);
      return po;
    });
    res.json(updated);
  });
}
