import mongoose from "mongoose";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import rateLimit from "express-rate-limit";
import {
  Shop,
  User,
  Plan,
  Product,
  Renewal,
  ContactMessage,
  Audit,
} from "./models.js";
import { roles, withShop } from "./auth.js";
import { fail, id } from "./domain.js";

// Add a calendar billing period in shop-local time, clamping month-end days.
export function extendExpiry(current, period, now = new Date()) {
  const offset = 330 * 60000;
  const start = new Date(
    Math.max(new Date(current || 0).getTime(), now.getTime()),
  );
  const local = new Date(start.getTime() + offset);
  const day = local.getUTCDate();
  local.setUTCDate(1);
  local.setUTCMonth(local.getUTCMonth() + (period === "annual" ? 12 : 1));
  const last = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 0),
  ).getUTCDate();
  local.setUTCDate(Math.min(day, last));
  return new Date(local.getTime() - offset);
}
const note = z.string().trim().max(1000).default("");
async function log(req, action, details, session, shopId) {
  await Audit.create([{ actorId: req.user._id, shopId, action, details }], {
    session,
  });
}

export function mountPublicExtensions(app) {
  app.post(
    "/api/contact",
    rateLimit({
      windowMs: 3600000,
      limit: 10,
      standardHeaders: "draft-8",
      legacyHeaders: false,
    }),
    async (req, res) => {
      const b = z
        .object({
          name: z.string().trim().min(2).max(120),
          email: z.string().trim().toLowerCase().email().max(254),
          phone: z.string().trim().max(30).default(""),
          message: z.string().trim().min(10).max(3000),
        })
        .parse(req.body);
      await ContactMessage.create(b);
      res
        .status(201)
        .json({
          ok: true,
          message:
            "Your message was saved for the VALYZA team. It has not been sent by email.",
        });
    },
  );
}

export function mountTenantExtensions(app) {
  const owner = roles("owner");
  app.post("/api/products/:id/barcode", owner, async (req, res) => {
    const productId = id.parse(req.params.id);
    res.json(
      await withShop(req, async ({ session }) => {
        const product = await Product.findOne({
          _id: productId,
          shopId: req.user.shopId,
        }).session(session);
        if (!product) fail(404, "Product not found");
        if (product.barcode) return product;
        let barcode;
        for (let attempt = 0; attempt < 5; attempt++) {
          const candidate = `VZ${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`;
          if (
            !(await Product.exists({
              shopId: req.user.shopId,
              barcode: candidate,
            }).session(session))
          ) {
            barcode = candidate;
            break;
          }
        }
        if (!barcode) fail(503, "Could not reserve a barcode; please retry");
        product.barcode = barcode;
        await product.save({ session });
        await log(
          req,
          "product.barcode.generate",
          { productId, barcode },
          session,
          req.user.shopId,
        );
        return product;
      }),
    );
  });
  app.get("/api/renewals", owner, async (req, res) => {
    res.json(
      await Renewal.find({ shopId: req.user.shopId })
        .populate("shopId", "name phone")
        .sort({ createdAt: -1 })
        .limit(200),
    );
  });
  app.post("/api/renewals", owner, async (req, res) => {
    const b = z
      .object({
        planId: id,
        period: z.enum(["monthly", "annual"]),
        reference: z.string().trim().min(3).max(160),
        note,
      })
      .parse(req.body);
    // Renewal requests must remain usable after expiry. Do not use withShop's entitlement gate.
    const renewal = await mongoose.connection.transaction(async (session) => {
      const shop = await Shop.findOneAndUpdate(
        { _id: req.user.shopId },
        { $inc: { revision: 1 } },
        { new: true, session },
      );
      if (!shop) fail(404, "Shop not found");
      const ownerUser = await User.exists({
        _id: req.user._id,
        shopId: shop._id,
        role: "owner",
        active: true,
      }).session(session);
      if (!ownerUser) fail(403, "Owner account is unavailable");
      if (shop.status === "suspended")
        fail(
          403,
          "Shop is suspended. Contact the platform administrator before renewal.",
        );
      const pending = await Renewal.findOne({
        shopId: shop._id,
        status: "pending",
      }).session(session);
      if (pending) {
        if (
          String(pending.planId) === b.planId &&
          pending.period === b.period &&
          pending.reference === b.reference &&
          pending.note === b.note
        )
          return pending;
        fail(
          409,
          "This shop already has a pending renewal request. Wait for admin review.",
        );
      }
      const plan = await Plan.findOne({ _id: b.planId, active: true }).session(
        session,
      );
      if (!plan) fail(400, "Selected plan is unavailable");
      const amountMinor =
        b.period === "annual" ? plan.annualMinor : plan.monthlyMinor;
      const [request] = await Renewal.create(
        [
          {
            ...b,
            shopId: shop._id,
            requestedBy: req.user._id,
            planName: plan.name,
            amountMinor,
            status: "pending",
          },
        ],
        { session },
      );
      await log(
        req,
        "renewal.request",
        { renewalId: request._id, planId: plan._id, period: b.period },
        session,
        shop._id,
      );
      return request;
    });
    res.status(201).json(renewal);
  });
}

export function mountAdminExtensions(app) {
  const admin = roles("superadmin");
  app.get("/api/admin/messages", admin, async (req, res) =>
    res.json(await ContactMessage.find().sort({ createdAt: -1 }).limit(200)),
  );
  app.patch("/api/admin/messages/:id", admin, async (req, res) => {
    const b = z.object({ status: z.enum(["new", "read"]) }).parse(req.body);
    const message = await ContactMessage.findByIdAndUpdate(
      id.parse(req.params.id),
      { $set: b },
      { new: true },
    );
    if (!message) fail(404, "Message not found");
    res.json(message);
  });
  app.get("/api/admin/renewals", admin, async (req, res) =>
    res.json(
      await Renewal.find()
        .populate("shopId", "name phone")
        .sort({ createdAt: -1 })
        .limit(500),
    ),
  );
  for (const action of ["approve", "reject"])
    app.post(`/api/admin/renewals/:id/${action}`, admin, async (req, res) => {
      const renewalId = id.parse(req.params.id);
      const b = z.object({ note }).parse(req.body || {});
      const desired = action === "approve" ? "approved" : "rejected";
      const result = await mongoose.connection.transaction(async (session) => {
        const renewal = await Renewal.findById(renewalId).session(session);
        if (!renewal) fail(404, "Renewal request not found");
        if (renewal.status === desired) return renewal;
        if (renewal.status !== "pending")
          fail(409, "This request has already been reviewed");
        // Claim the pending record; racing reviewers conflict/retry without adding another period.
        renewal.status = desired;
        renewal.adminNote = b.note;
        renewal.reviewedBy = req.user._id;
        renewal.reviewedAt = new Date();
        await renewal.save({ session });
        const shop = await Shop.findOneAndUpdate(
          { _id: renewal.shopId },
          { $inc: { revision: 1 } },
          { new: true, session },
        );
        if (!shop) fail(404, "Shop not found");
        if (action === "approve") {
          if (shop.status === "suspended")
            fail(409, "Unsuspend the shop explicitly before approving renewal");
          if (
            !(await Plan.exists({ _id: renewal.planId, active: true }).session(
              session,
            ))
          )
            fail(409, "This plan is no longer active");
          renewal.previousExpiresAt = shop.expiresAt;
          renewal.newExpiresAt = extendExpiry(shop.expiresAt, renewal.period);
          shop.planId = renewal.planId;
          shop.status = "active";
          if (!shop.subscriptionStartedAt) shop.subscriptionStartedAt = new Date();
          shop.expiresAt = renewal.newExpiresAt;
          await shop.save({ session });
          await renewal.save({ session });
        }
        await log(
          req,
          `renewal.${action}`,
          {
            renewalId: renewal._id,
            note: b.note,
            newExpiresAt: renewal.newExpiresAt,
          },
          session,
          shop._id,
        );
        return renewal;
      });
      res.json(result);
    });
}
