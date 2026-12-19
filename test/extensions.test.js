import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";
process.env.JWT_SECRET = randomBytes(48).toString("hex");
process.env.NODE_ENV = "test";
const { createApp } = await import("../src/app.js");
const { seed } = await import("../src/seed.js");
const { extendExpiry } = await import("../src/extensions.js");
const { initModels, Shop, Plan, Product, Renewal, ContactMessage, Audit } =
  await import("../src/models.js");
let repl, app, owner, other, admin, cashier, shop, plan;
const password = "ExtensionTests!123";
const post = (a, p, b = {}) =>
  a
    .post("/api" + p)
    .set("x-valyza-client", "web")
    .send(b);
const put = (a, p, b) =>
  a
    .put("/api" + p)
    .set("x-valyza-client", "web")
    .send(b);
const patch = (a, p, b) =>
  a
    .patch("/api" + p)
    .set("x-valyza-client", "web")
    .send(b);
const get = (a, p) => a.get("/api" + p);
const productBody = {
  name: "Weighed rice",
  barcode: "",
  unit: "kg",
  priceMinor: 40000,
  costMinor: 0,
  taxBps: 0,
  stockMilli: 10000,
  minStockMilli: 1000,
};
before(
  async () => {
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(repl.getUri());
    await initModels();
    await seed(password);
    app = createApp();
    owner = request.agent(app);
    other = request.agent(app);
    admin = request.agent(app);
    cashier = request.agent(app);
    await post(owner, "/auth/login", {
      email: "owner@demo.valyza.local",
      password,
    }).expect(200);
    await post(admin, "/auth/login", {
      email: "admin@valyza.local",
      password,
    }).expect(200);
    await post(cashier, "/auth/login", {
      email: "cashier@demo.valyza.local",
      password,
    }).expect(200);
    await post(other, "/auth/register", {
      name: "Another owner",
      shopName: "Another shop",
      email: "other@example.com",
      password,
    }).expect(201);
    shop = (await get(owner, "/auth/me")).body.shop;
    plan = await Plan.findOne({ code: "business" });
  },
  { timeout: 240000 },
);
after(async () => {
  await mongoose.disconnect();
  await repl?.stop();
});

test("canonical kg creation, immutable units and exact weighed selling", async () => {
  await post(owner, "/products", { ...productBody, unit: "g" }).expect(400);
  const product = (await post(owner, "/products", productBody).expect(201))
    .body;
  await put(owner, "/products/" + product._id, {
    ...productBody,
    unit: "g",
  }).expect(400);
  for (const [grams, total] of [
    [250, 10000],
    [500, 20000],
    [750, 30000],
    [1250, 50000],
  ]) {
    const sale = (
      await post(owner, "/sales", {
        key: randomUUID(),
        items: [{ productId: product._id, qtyMilli: grams }],
        paymentMethod: "cash",
        receivedMinor: total,
      }).expect(201)
    ).body;
    assert.equal(sale.totalMinor, total);
    assert.equal(sale.lines[0].unit, "kg");
  }
  assert.equal((await Product.findById(product._id)).stockMilli, 7250);
  // Existing gram-based inventory retains per-gram pricing without destructive migration.
  const legacy = await Product.create({
    ...productBody,
    shopId: shop._id,
    unit: "g",
    priceMinor: 40,
    stockMilli: 1000000,
    barcode: "LEGACY-G",
  });
  const sale = (
    await post(owner, "/sales", {
      key: randomUUID(),
      items: [{ productId: legacy.id, qtyMilli: 250000 }],
      paymentMethod: "cash",
      receivedMinor: 10000,
    }).expect(201)
  ).body;
  assert.equal(sale.totalMinor, 10000);
});
test("pack stock and quantities cannot be fractional", async () => {
  await post(owner, "/products", {
    ...productBody,
    unit: "pack",
    stockMilli: 500,
  }).expect(400);
  const product = (
    await post(owner, "/products", {
      ...productBody,
      name: "Pack",
      unit: "pack",
    }).expect(201)
  ).body;
  await post(owner, `/products/${product._id}/stock`, {
    deltaMilli: 500,
    reason: "Wrong half pack",
  }).expect(400);
  await post(owner, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 500 }],
    paymentMethod: "cash",
    receivedMinor: 40000,
  }).expect(400);
});
test("barcode generation is owner-only, tenant-scoped, unique and stable under concurrency", async () => {
  const p = (
    await post(owner, "/products", {
      ...productBody,
      name: "No barcode",
    }).expect(201)
  ).body;
  await post(other, `/products/${p._id}/barcode`).expect(404);
  await post(cashier, `/products/${p._id}/barcode`).expect(403);
  const results = await Promise.all([
    post(owner, `/products/${p._id}/barcode`),
    post(owner, `/products/${p._id}/barcode`),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 200],
  );
  assert.equal(results[0].body.barcode, results[1].body.barcode);
  assert.match(results[0].body.barcode, /^VZ[A-F0-9]{12}$/);
  const p2 = (
    await post(owner, "/products", {
      ...productBody,
      name: "Another unlabelled item",
    }).expect(201)
  ).body;
  const second = (await post(owner, `/products/${p2._id}/barcode`).expect(200))
    .body;
  assert.notEqual(second.barcode, results[0].body.barcode);
  assert.equal(
    await Audit.countDocuments({
      action: "product.barcode.generate",
      "details.productId": p._id,
    }),
    1,
  );
});
test("contact messages validate, persist and remain admin-only", async () => {
  const publicAgent = request.agent(app);
  await post(publicAgent, "/contact", {
    name: "Test",
    email: "invalid",
    message: "Hello support team",
  }).expect(400);
  const result = await post(publicAgent, "/contact", {
    name: "Test Customer",
    email: "customer@example.com",
    message: "Please explain the Business plan.",
  }).expect(201);
  assert.equal(result.body.ok, true);
  assert.equal(await ContactMessage.countDocuments(), 1);
  await get(owner, "/admin/messages").expect(403);
  await get(publicAgent, "/admin/messages").expect(401);
  const messages = (await get(admin, "/admin/messages").expect(200)).body;
  assert.equal(messages[0].status, "new");
  await patch(admin, "/admin/messages/" + messages[0]._id, {
    status: "read",
  }).expect(200);
  assert.equal((await ContactMessage.findById(messages[0]._id)).status, "read");
});
test("renewal accepts expired shops, isolates history, and preserves pricing snapshot", async () => {
  await Shop.updateOne({ _id: shop._id }, { $set: { expiresAt: new Date(0) } });
  await Plan.updateOne(
    { _id: plan._id },
    { $set: { monthlyMinor: 250000, annualMinor: 2500000 } },
  );
  const body = {
    planId: plan.id,
    period: "monthly",
    reference: "BANK-REF-101",
    note: "Paid manually",
  };
  const first = (await post(owner, "/renewals", body).expect(201)).body;
  const again = (await post(owner, "/renewals", body).expect(201)).body;
  assert.equal(first._id, again._id);
  assert.equal(first.amountMinor, 250000);
  assert.equal(first.planName, "Business");
  await post(owner, "/renewals", { ...body, reference: "Different" }).expect(
    409,
  );
  await post(cashier, "/renewals", body).expect(403);
  assert.equal((await get(other, "/renewals").expect(200)).body.length, 0);
  await post(other, "/admin/renewals/" + first._id + "/approve").expect(403);
  await Plan.updateOne({ _id: plan._id }, { $set: { monthlyMinor: 300000 } });
  assert.equal((await get(owner, "/renewals")).body[0].amountMinor, 250000);
  const start = new Date();
  await post(admin, "/admin/renewals/" + first._id + "/approve", {
    note: "Reference checked manually",
  }).expect(200);
  const updated = await Shop.findById(shop._id);
  assert.equal(updated.status, "active");
  assert.ok(updated.expiresAt > start);
  assert.equal((await Renewal.findById(first._id)).status, "approved");
});
test("concurrent approval adds one period and preserves remaining paid days", async () => {
  const future = new Date("2030-01-31T18:29:59.000Z");
  await Shop.updateOne({ _id: shop._id }, { $set: { expiresAt: future } });
  const renewal = (
    await post(owner, "/renewals", {
      planId: plan.id,
      period: "monthly",
      reference: "BANK-REF-102",
    }).expect(201)
  ).body;
  const results = await Promise.all([
    post(admin, "/admin/renewals/" + renewal._id + "/approve"),
    post(admin, "/admin/renewals/" + renewal._id + "/approve"),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    [200, 200],
  );
  assert.equal(results[0].body.newExpiresAt, results[1].body.newExpiresAt);
  assert.equal(
    (await Shop.findById(shop._id)).expiresAt.toISOString(),
    "2030-02-28T18:29:59.000Z",
  );
  assert.equal(
    await Audit.countDocuments({
      action: "renewal.approve",
      "details.renewalId": new mongoose.Types.ObjectId(renewal._id),
    }),
    1,
  );
  await post(admin, "/admin/renewals/" + renewal._id + "/reject").expect(409);
});
test("concurrent renewal requests create one pending record and one audit event", async () => {
  const body = {
    planId: plan.id,
    period: "annual",
    reference: "CONCURRENT-REQUEST",
  };
  const results = await Promise.all([
    post(owner, "/renewals", body),
    post(owner, "/renewals", body),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    [201, 201],
  );
  assert.equal(results[0].body._id, results[1].body._id);
  assert.equal(
    await Renewal.countDocuments({ shopId: shop._id, status: "pending" }),
    1,
  );
  assert.equal(
    await Audit.countDocuments({
      action: "renewal.request",
      "details.renewalId": new mongoose.Types.ObjectId(results[0].body._id),
    }),
    1,
  );
  // An approval blocked by suspension must roll back its claim on the request.
  await Shop.updateOne({ _id: shop._id }, { $set: { status: "suspended" } });
  await post(
    admin,
    "/admin/renewals/" + results[0].body._id + "/approve",
  ).expect(409);
  assert.equal((await Renewal.findById(results[0].body._id)).status, "pending");
  await Shop.updateOne({ _id: shop._id }, { $set: { status: "active" } });
  await post(
    admin,
    "/admin/renewals/" + results[0].body._id + "/reject",
  ).expect(200);
});
test("rejection leaves subscription unchanged; suspended request is blocked", async () => {
  const before = (await Shop.findById(shop._id)).expiresAt.toISOString();
  const renewal = (
    await post(owner, "/renewals", {
      planId: plan.id,
      period: "annual",
      reference: "NEEDS-REVIEW",
    }).expect(201)
  ).body;
  await post(admin, "/admin/renewals/" + renewal._id + "/reject", {
    note: "Payment reference not found",
  }).expect(200);
  await post(admin, "/admin/renewals/" + renewal._id + "/reject").expect(200);
  assert.equal((await Shop.findById(shop._id)).expiresAt.toISOString(), before);
  await Shop.updateOne({ _id: shop._id }, { $set: { status: "suspended" } });
  await post(owner, "/renewals", {
    planId: plan.id,
    period: "annual",
    reference: "SUSPENDED",
  }).expect(403);
});
test("contact rate limit rejects excess requests without storing extra messages", async () => {
  const visitor = request.agent(app);
  // The contact validation test has already consumed two attempts from this IP.
  for (let attempt = 0; attempt < 8; attempt++) {
    await post(visitor, "/contact", {
      name: "Visitor",
      email: "visitor@example.com",
      message: "Please send more information about the retail plans.",
    }).expect(201);
  }
  const count = await ContactMessage.countDocuments();
  await post(visitor, "/contact", {
    name: "Visitor",
    email: "visitor@example.com",
    message: "This attempt should be rate limited.",
  }).expect(429);
  assert.equal(await ContactMessage.countDocuments(), count);
});
test("calendar renewal handles Colombo month-end, leap year and expired dates", () => {
  assert.equal(
    extendExpiry(
      new Date("2028-02-29T18:00:00Z"),
      "annual",
      new Date(0),
    ).toISOString(),
    "2029-02-28T18:00:00.000Z",
  );
  assert.equal(
    extendExpiry(
      new Date("2027-01-31T18:00:00Z"),
      "monthly",
      new Date(0),
    ).toISOString(),
    "2027-02-28T18:00:00.000Z",
  );
  assert.equal(
    extendExpiry(
      new Date(0),
      "monthly",
      new Date("2028-01-31T18:00:00Z"),
    ).toISOString(),
    "2028-02-29T18:00:00.000Z",
  );
});
