import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { User, Shop, Plan, AuthSession } from "./models.js";
import { fail, checkEntitlement } from "./domain.js";
import { config } from "./config.js";
export async function sessionCookie(res, user) {
  const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000);
  const session = await AuthSession.create({ userId: user._id, expiresAt });
  const token = jwt.sign({ sid: String(session._id) }, config().secret, {
    subject: String(user._id),
    expiresIn: "8h",
    algorithm: "HS256",
    issuer: "valyza",
  });
  res.cookie("valyza_session", token, {
    httpOnly: true,
    secure: config().production,
    sameSite: "strict",
    maxAge: 8 * 60 * 60 * 1000,
    path: "/",
  });
}
export async function auth(req, res, next) {
  let payload;
  try {
    payload = jwt.verify(req.cookies.valyza_session || "", config().secret, {
      algorithms: ["HS256"],
      issuer: "valyza",
    });
  } catch {
    return next(Object.assign(new Error("Please sign in"), { status: 401 }));
  }
  const session = await AuthSession.findOne({
    _id: payload.sid,
    userId: payload.sub,
    expiresAt: { $gt: new Date() },
  });
  const user = session && (await User.findById(payload.sub));
  if (!user || !user.active) fail(401, "Session expired or account disabled");
  req.user = user;
  req.sessionId = session._id;
  if (user.role !== "superadmin") {
    req.shop = await Shop.findById(user.shopId);
    if (!req.shop) fail(401, "Shop unavailable");
  }
  next();
}
export const roles =
  (...allowed) =>
  (req, res, next) => {
    if (!allowed.includes(req.user.role))
      fail(403, "You do not have permission");
    next();
  };
export async function withShop(req, fn) {
  return mongoose.connection.transaction(async (session) => {
    // Serialize tenant mutations. Concurrent sales/plan changes contend on this document.
    const shop = await Shop.findOneAndUpdate(
      { _id: req.user.shopId },
      { $inc: { revision: 1 } },
      { new: true, session },
    );
    if (!shop) fail(404, "Shop not found");
    const user = await User.findOne({
      _id: req.user._id,
      active: true,
    }).session(session);
    if (!user) fail(401, "Account disabled");
    const plan = await Plan.findById(shop.planId).session(session);
    checkEntitlement(shop, plan);
    return fn({ session, shop, plan });
  });
}
export function publicUser(user) {
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    shopId: user.shopId,
  };
}
