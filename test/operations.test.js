import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import os from "node:os";
import mongoose from "mongoose";
import request from "supertest";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.JWT_SECRET = randomBytes(48).toString("hex");
process.env.NODE_ENV = "test";
const tempBackupDir = path.join(os.tmpdir(), `valyza-test-backups-${Date.now()}`);
process.env.BACKUP_DIR = tempBackupDir;

const { createApp } = await import("../src/app.js");
const { seed } = await import("../src/seed.js");
const { initModels, Plan, Product, Sale, Movement, Shop } = await import("../src/models.js");

let repl, app, owner, cashier1, cashier2, otherOwner, admin, shopA;
const pass = "OpsTestPass!123";

const post = (a, p, b = {}) => a.post("/api" + p).set("x-valyza-client", "web").send(b);
const put = (a, p, b) => a.put("/api" + p).set("x-valyza-client", "web").send(b);
const patch = (a, p, b) => a.patch("/api" + p).set("x-valyza-client", "web").send(b);
const del = (a, p) => a.delete("/api" + p).set("x-valyza-client", "web");
const get = (a, p) => a.get("/api" + p);

before(
  async () => {
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(repl.getUri());
    await initModels();
    await seed(pass);
    app = createApp();
    owner = request.agent(app);
    cashier1 = request.agent(app);
    cashier2 = request.agent(app);
    otherOwner = request.agent(app);
    admin = request.agent(app);

    await post(owner, "/auth/login", { email: "owner@demo.valyza.local", password: pass }).expect(200);
    await post(admin, "/auth/login", { email: "admin@valyza.local", password: pass }).expect(200);
    shopA = (await get(owner, "/auth/me")).body.shop;

    await post(owner, "/staff", { name: "Cashier One", email: "c1@demo.local", password: pass }).expect(201);
    await post(owner, "/staff", { name: "Cashier Two", email: "c2@demo.local", password: pass }).expect(201);
    await post(cashier1, "/auth/login", { email: "c1@demo.local", password: pass }).expect(200);
    await post(cashier2, "/auth/login", { email: "c2@demo.local", password: pass }).expect(200);

    await post(otherOwner, "/auth/register", {
      name: "Other Owner",
      shopName: "Second Mart",
      email: "other@ops.local",
      password: pass,
    }).expect(201);
  },
  { timeout: 240000 },
);

after(async () => {
  await mongoose.disconnect();
  await repl?.stop();
  try {
    rmSync(tempBackupDir, { recursive: true, force: true });
  } catch {}
});

test("SKU generation is unique, race-safe, preserves manual SKU and unrelated edits", async () => {
  const base = {
    name: "Ceylon Tea",
    unit: "piece",
    priceMinor: 50000,
    costMinor: 35000,
    taxBps: 0,
    stockMilli: 20000,
    minStockMilli: 5000,
  };
  const [p1, p2] = await Promise.all([
    post(owner, "/products", { ...base, name: "Tea Alpha" }).expect(201),
    post(owner, "/products", { ...base, name: "Tea Beta" }).expect(201),
  ]);
  assert.match(p1.body.sku, /^[A-Z0-9]+-[A-Z0-9]+-[A-Z0-9]+-\d{4}$/);
  assert.match(p2.body.sku, /^[A-Z0-9]+-[A-Z0-9]+-[A-Z0-9]+-\d{4}$/);
  assert.notEqual(p1.body.sku, p2.body.sku);

  // Manual SKU preserved and normalized uppercase
  const manual = (await post(owner, "/products", { ...base, name: "Manual", sku: "my-sku-01" }).expect(201)).body;
  assert.equal(manual.sku, "MY-SKU-01");

  // Duplicate SKU in same shop rejected with 409
  await post(owner, "/products", { ...base, name: "Dup", sku: "MY-SKU-01" }).expect(409);

  // Same SKU in different shop is allowed
  await post(otherOwner, "/products", { ...base, name: "Other Shop Manual", sku: "MY-SKU-01" }).expect(201);

  // Unrelated edit with blank SKU preserves existing SKU
  const edited = (await put(owner, `/products/${manual._id}`, { ...base, name: "Manual Renamed", sku: "" }).expect(200)).body;
  assert.equal(edited.sku, "MY-SKU-01");
});

test("simultaneous two-cashier checkout prevents overselling 10 units", async () => {
  const prod = (
    await post(owner, "/products", {
      name: "Limited Ten",
      unit: "piece",
      priceMinor: 10000,
      costMinor: 5000,
      stockMilli: 10000,
      minStockMilli: 2000,
    }).expect(201)
  ).body;

  const [r1, r2] = await Promise.all([
    post(cashier1, "/sales", {
      key: randomUUID(),
      items: [{ productId: prod._id, qtyMilli: 7000 }],
      paymentMethod: "cash",
      receivedMinor: 70000,
    }),
    post(cashier2, "/sales", {
      key: randomUUID(),
      items: [{ productId: prod._id, qtyMilli: 7000 }],
      paymentMethod: "cash",
      receivedMinor: 70000,
    }),
  ]);

  assert.deepEqual([r1.status, r2.status].sort(), [201, 409]);
  assert.equal((await Product.findById(prod._id)).stockMilli, 3000);
  assert.equal(await Movement.countDocuments({ productId: prod._id, type: "sale" }), 1);

  const winner = r1.status === 201 ? r1.body : r2.body;
  await assert.rejects(
    Movement.create({
      shopId: shopA._id,
      productId: prod._id,
      productName: prod.name,
      type: "sale",
      deltaMilli: -7000,
      balanceMilli: 0,
      saleId: winner._id,
      reason: "Duplicate attempt",
    }),
  );
});

test("offline sync handles synced, duplicate, and stock conflict without overwriting stock", async () => {
  const prod = (
    await post(owner, "/products", {
      name: "Offline Item",
      unit: "piece",
      priceMinor: 15000,
      stockMilli: 2000,
      minStockMilli: 1000,
    }).expect(201)
  ).body;

  const k1 = randomUUID();
  const k2 = randomUUID();
  const res = (
    await post(cashier1, "/sales/sync", {
      sales: [
        { key: k1, items: [{ productId: prod._id, qtyMilli: 2000 }], paymentMethod: "cash", receivedMinor: 30000 },
        { key: k1, items: [{ productId: prod._id, qtyMilli: 2000 }], paymentMethod: "cash", receivedMinor: 30000 },
        { key: k2, items: [{ productId: prod._id, qtyMilli: 1000 }], paymentMethod: "cash", receivedMinor: 15000 },
      ],
    }).expect(200)
  ).body;

  assert.equal(res.results[0].status, "synced");
  assert.equal(res.results[1].status, "duplicate");
  assert.equal(res.results[2].status, "conflict");
  assert.equal((await Product.findById(prod._id)).stockMilli, 0);
});

test("customer display session is strictly isolated and hides internal fields", async () => {
  const sess = (await post(cashier1, "/display-sessions", {}).expect(201)).body;
  assert.match(sess.token, /^[a-f0-9]{48}$/);

  // Other cashier & other shop cannot mutate cashier1's display
  await put(cashier2, `/display-sessions/${sess.token}`, { status: "active", items: [] }).expect(404);
  await put(otherOwner, `/display-sessions/${sess.token}`, { status: "active", items: [] }).expect(404);
  await del(otherOwner, `/display-sessions/${sess.token}`).expect(404);

  await put(cashier1, `/display-sessions/${sess.token}`, {
    status: "active",
    items: [{ name: "Milk", unit: "piece", qtyMilli: 2000, priceMinor: 48000, lineTotalMinor: 96000 }],
    subtotalMinor: 96000,
    discountMinor: 0,
    taxMinor: 0,
    totalMinor: 96000,
    paymentMethod: "cash",
    message: "Scanning…",
  }).expect(200);

  const pub = (await get(request(app), `/public/display/${sess.token}`).expect(200)).body;
  assert.equal(pub.state.totalMinor, 96000);
  assert.equal(pub.state.items[0].name, "Milk");
  assert.equal(pub.state.items[0].stockMilli, undefined);
  assert.equal(pub.state.items[0].costMinor, undefined);

  await del(cashier1, `/display-sessions/${sess.token}`).expect(200);
  await get(request(app), `/public/display/${sess.token}`).expect(404);
});

test("shifts, refunds (resaleable vs damaged), and net sales reporting work end-to-end", async () => {
  const shift = (await post(owner, "/shifts/open", { openingCashMinor: 50000 }).expect(201)).body;
  await post(owner, "/shifts/open", { openingCashMinor: 10000 }).expect(409);

  const prod = (
    await post(owner, "/products", {
      name: "Refundable Biscuit",
      unit: "piece",
      priceMinor: 20000,
      costMinor: 10000,
      stockMilli: 10000,
      minStockMilli: 2000,
    }).expect(201)
  ).body;

  const sale = (
    await post(owner, "/sales", {
      key: randomUUID(),
      items: [{ productId: prod._id, qtyMilli: 3000 }],
      paymentMethod: "cash",
      receivedMinor: 60000,
    }).expect(201)
  ).body;
  assert.equal((await Product.findById(prod._id)).stockMilli, 7000);

  // Resaleable return of 1 unit restocks
  const rk1 = randomUUID();
  const ref1 = (
    await post(owner, "/refunds", {
      key: rk1,
      saleId: sale._id,
      items: [{ productId: prod._id, qtyMilli: 1000, resaleable: true }],
      refundMethod: "cash",
      reason: "Customer changed mind",
    }).expect(201)
  ).body;
  assert.equal(ref1.status, "completed");
  assert.equal((await Product.findById(prod._id)).stockMilli, 8000);

  // Duplicate refund key is idempotent
  const ref1Dup = (
    await post(owner, "/refunds", {
      key: rk1,
      saleId: sale._id,
      items: [{ productId: prod._id, qtyMilli: 1000, resaleable: true }],
      refundMethod: "cash",
      reason: "Customer changed mind",
    }).expect(201)
  ).body;
  assert.equal(ref1Dup._id, ref1._id);

  // Damaged return of 1 unit does NOT restock
  await post(owner, "/refunds", {
    key: randomUUID(),
    saleId: sale._id,
    items: [{ productId: prod._id, qtyMilli: 1000, resaleable: false }],
    refundMethod: "cash",
    reason: "Opened damaged box",
  }).expect(201);
  assert.equal((await Product.findById(prod._id)).stockMilli, 8000);

  // Cannot refund more than remaining (only 1 left)
  await post(owner, "/refunds", {
    key: randomUUID(),
    saleId: sale._id,
    items: [{ productId: prod._id, qtyMilli: 2000, resaleable: true }],
    refundMethod: "cash",
    reason: "Over refund",
  }).expect(409);

  // Verify shift math: 50000 opening + 60000 sale - 40000 refunds = 70000
  await post(owner, `/shifts/${shift._id}/movement`, {
    type: "cash_in",
    amountMinor: 10000,
    reason: "Added coins",
  }).expect(200);
  const closed = (
    await post(owner, `/shifts/${shift._id}/close`, { actualCashMinor: 79000 }).expect(200)
  ).body;
  assert.equal(closed.expectedCashMinor, 80000);
  assert.equal(closed.varianceMinor, -1000);

  // Cashier cannot reopen closed shift; Owner can
  await post(cashier1, `/shifts/${shift._id}/reopen`, { reason: "Unauthorized" }).expect(403);
  await post(owner, `/shifts/${shift._id}/reopen`, { reason: "Recount needed" }).expect(200);

  // Reports distinguish gross, refunds, and net
  const rep = (await get(owner, "/reports").expect(200)).body;
  assert.equal(rep.refundedMinor, 40000);
  assert.equal(rep.netRevenueMinor, rep.grossRevenueMinor - rep.refundedMinor);
});

test("suppliers and purchase orders only add stock on receive and block duplicate receive", async () => {
  const sup = (
    await post(owner, "/suppliers", { name: "Lanka Distributors", phone: "0119998888" }).expect(201)
  ).body;
  const prod = (
    await post(owner, "/products", {
      name: "PO Flour",
      unit: "kg",
      priceMinor: 30000,
      costMinor: 20000,
      stockMilli: 5000,
      minStockMilli: 2000,
    }).expect(201)
  ).body;

  const po = (
    await post(owner, "/purchases", {
      supplierId: sup._id,
      invoiceNumber: "SUP-INV-100",
      items: [{ productId: prod._id, orderedQtyMilli: 10000, unitCostMinor: 22000 }],
    }).expect(201)
  ).body;
  assert.equal((await Product.findById(prod._id)).stockMilli, 5000);

  const recKey = randomUUID();
  await post(owner, `/purchases/${po._id}/receive`, {
    key: recKey,
    items: [{ productId: prod._id, qtyMilli: 4000 }],
  }).expect(200);
  assert.equal((await Product.findById(prod._id)).stockMilli, 9000);

  // Duplicate receive key is idempotent
  await post(owner, `/purchases/${po._id}/receive`, {
    key: recKey,
    items: [{ productId: prod._id, qtyMilli: 4000 }],
  }).expect(200);
  assert.equal((await Product.findById(prod._id)).stockMilli, 9000);

  // Over-receiving remaining 6kg is rejected
  await post(owner, `/purchases/${po._id}/receive`, {
    key: randomUUID(),
    items: [{ productId: prod._id, qtyMilli: 7000 }],
  }).expect(409);

  // Cannot cancel after partial receipt
  await post(owner, `/purchases/${po._id}/cancel`, {}).expect(409);
});

test("dashboard, expanded admin shops, and compressed backups work without leaking secrets", async () => {
  const dash = (await get(owner, "/dashboard?range=30d").expect(200)).body;
  assert.ok(dash.totals.allTimeGrossMinor > 0);
  assert.ok(dash.inventory.totalProducts > 0);
  assert.ok(Array.isArray(dash.trends));
  assert.ok(Array.isArray(dash.bestSellers));

  // Cashier cannot access owner dashboard or admin shops
  await get(cashier1, "/dashboard").expect(403);
  await get(owner, "/admin/shops?paginate=true").expect(403);

  const adminShops = (await get(admin, "/admin/shops?paginate=true").expect(200)).body;
  assert.ok(adminShops.items.length >= 2);
  const demoEntry = adminShops.items.find((s) => s._id === shopA._id);
  assert.equal(demoEntry.ownerEmail, "owner@demo.valyza.local");
  assert.ok(demoEntry.totalProducts > 0);
  assert.ok(demoEntry.cashierCount >= 2);
  assert.ok(demoEntry.lastLoginAt);

  const detail = (await get(admin, `/admin/shops/${shopA._id}`).expect(200)).body;
  assert.equal(detail.owner.passwordHash, undefined);

  // Manual compressed backup excludes passwordHash
  const job = (await post(admin, "/admin/backups", {}).expect(201)).body;
  assert.equal(job.status, "completed");
  assert.ok(job.bytes > 0);
  const gz = readFileSync(job.location);
  const parsed = JSON.parse(gunzipSync(gz).toString("utf8"));
  assert.equal(parsed.meta.service, "VALYZA POS");
  assert.ok(parsed.data.users.length > 0);
  for (const u of parsed.data.users) {
    assert.equal(u.passwordHash, undefined);
  }
  assert.equal(JSON.stringify(parsed.data).includes("$2b$"), false);
  assert.equal(JSON.stringify(parsed.data).includes("$2a$"), false);
});
