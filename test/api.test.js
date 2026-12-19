import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import request from "supertest";
import sharp from "sharp";
process.env.JWT_SECRET = randomBytes(48).toString("hex");
process.env.NODE_ENV = "test";
const { createApp } = await import("../src/app.js");
const {
  initModels,
  Shop,
  User,
  Product,
  Sale,
  Movement,
  Plan,
  Category,
  AuthSession,
  Asset,
} = await import("../src/models.js");
const { seed } = await import("../src/seed.js");
let repl, app, a, b, c, admin, product, shopA, shopB;
const pass = "TestPassword!123";
const post = (agent, path, body) =>
  agent
    .post("/api" + path)
    .set("x-valyza-client", "web")
    .send(body);
const put = (agent, path, body) =>
  agent
    .put("/api" + path)
    .set("x-valyza-client", "web")
    .send(body);
const patch = (agent, path, body) =>
  agent
    .patch("/api" + path)
    .set("x-valyza-client", "web")
    .send(body);
const get = (agent, path) => agent.get("/api" + path);
const pbody = {
  name: "Test Rice",
  barcode: "0000999",
  unit: "kg",
  priceMinor: 10000,
  costMinor: 6000,
  taxBps: 0,
  stockMilli: 10000,
  minStockMilli: 1000,
};
before(
  async () => {
    repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(repl.getUri());
    await initModels();
    await seed(pass);
    app = createApp();
    a = request.agent(app);
    b = request.agent(app);
    c = request.agent(app);
    admin = request.agent(app);
    await post(a, "/auth/register", {
      name: "Owner A",
      shopName: "Shop A",
      email: "a@example.com",
      password: pass,
    }).expect(201);
    await post(b, "/auth/register", {
      name: "Owner B",
      shopName: "Shop B",
      email: "b@example.com",
      password: pass,
    }).expect(201);
    shopA = (await get(a, "/auth/me")).body.shop;
    shopB = (await get(b, "/auth/me")).body.shop;
    product = (await post(a, "/products", pbody).expect(201)).body;
    await post(a, "/staff", {
      name: "Cashier",
      email: "cashier@example.com",
      password: pass,
    }).expect(201);
    await post(c, "/auth/login", {
      email: "cashier@example.com",
      password: pass,
    }).expect(200);
    await post(admin, "/auth/login", {
      email: "admin@valyza.local",
      password: pass,
    }).expect(200);
  },
  { timeout: 240000 },
);
after(async () => {
  await mongoose.disconnect();
  await repl?.stop();
});
test("tenant cannot read or mutate another tenant records; tenant ID injection ignored", async () => {
  assert.equal((await get(b, "/products")).body.length, 0);
  await put(b, "/products/" + product._id, { ...pbody, name: "Stolen" }).expect(
    404,
  );
  await post(b, `/products/${product._id}/stock`, {
    deltaMilli: 1000,
    reason: "Injection",
  }).expect(404);
  const own = (
    await post(b, "/products", { ...pbody, shopId: shopA._id }).expect(201)
  ).body;
  assert.equal(own.shopId, shopB._id);
  const cat = (await post(a, "/categories", { name: "Private" }).expect(201))
    .body;
  await post(b, "/products", {
    ...pbody,
    barcode: "other",
    categoryId: cat._id,
  }).expect(400);
  await post(b, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000 }],
    paymentMethod: "cash",
    receivedMinor: 10000,
  }).expect(400);
});
test("cashier cannot manage products, stock, staff, shop, discounts or platform", async () => {
  await post(c, "/products", pbody).expect(403);
  await post(c, `/products/${product._id}/stock`, {
    deltaMilli: 1000,
    reason: "Bad",
  }).expect(403);
  await get(c, "/staff").expect(403);
  await get(c, "/stock").expect(403);
  await get(c, "/admin/shops").expect(403);
  await post(c, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000 }],
    discountBps: 1,
    paymentMethod: "cash",
    receivedMinor: 10000,
  }).expect(403);
  assert.equal((await get(c, "/products")).body[0].costMinor, undefined);
});
test("server derives price and totals; replay is idempotent and mismatched replay rejected", async () => {
  const body = {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000, priceMinor: 1 }],
    paymentMethod: "cash",
    receivedMinor: 20000,
    totalMinor: 1,
  };
  const first = (await post(a, "/sales", body).expect(201)).body;
  assert.equal(first.totalMinor, 10000);
  assert.equal(first.changeMinor, 10000);
  const replay = (await post(a, "/sales", body).expect(201)).body;
  assert.equal(replay._id, first._id);
  assert.equal(await Sale.countDocuments({ shopId: shopA._id }), 1);
  assert.equal((await Product.findById(product._id)).stockMilli, 9000);
  await post(a, "/sales", { ...body, receivedMinor: 30000 }).expect(409);
  await get(b, "/sales/" + first._id).expect(404);
  await get(c, "/sales/" + first._id).expect(404);
});
test("parallel last-stock checkouts never oversell; transaction rolls back all lines", async () => {
  const p = (
    await post(a, "/products", {
      ...pbody,
      barcode: "last",
      stockMilli: 1000,
    }).expect(201)
  ).body;
  const make = () =>
    post(a, "/sales", {
      key: randomUUID(),
      items: [{ productId: p._id, qtyMilli: 1000 }],
      paymentMethod: "cash",
      receivedMinor: 10000,
    });
  const results = await Promise.all([make(), make()]);
  assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
  assert.equal((await Product.findById(p._id)).stockMilli, 0);
  const beforeStock = (await Product.findById(product._id)).stockMilli;
  const count = await Sale.countDocuments();
  await post(a, "/sales", {
    key: randomUUID(),
    items: [
      { productId: product._id, qtyMilli: 1000 },
      { productId: p._id, qtyMilli: 1000 },
    ],
    paymentMethod: "cash",
    receivedMinor: 20000,
  }).expect(409);
  assert.equal((await Product.findById(product._id)).stockMilli, beforeStock);
  assert.equal(await Sale.countDocuments(), count);
  assert.equal(
    await Movement.countDocuments({ productId: p._id, reason: "Sale" }),
    1,
  );
});
test("parallel duplicate requests produce one sale and one deduction", async () => {
  const body = {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000 }],
    paymentMethod: "card",
    receivedMinor: 0,
  };
  const beforeStock = (await Product.findById(product._id)).stockMilli;
  const results = await Promise.all([
    post(a, "/sales", body),
    post(a, "/sales", body),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    [201, 201],
  );
  assert.equal(results[0].body._id, results[1].body._id);
  assert.equal(
    (await Product.findById(product._id)).stockMilli,
    beforeStock - 1000,
  );
});
test("insufficient cash and invalid quantities do not mutate stock", async () => {
  const start = (await Product.findById(product._id)).stockMilli;
  await post(a, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000 }],
    paymentMethod: "cash",
    receivedMinor: 1,
  }).expect(400);
  await post(a, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: -1 }],
    paymentMethod: "cash",
    receivedMinor: 10000,
  }).expect(400);
  assert.equal((await Product.findById(product._id)).stockMilli, start);
});
test("plan limits, expiry and suspension are enforced on server", async () => {
  await post(a, "/staff", {
    name: "Extra",
    email: "extra@example.com",
    password: pass,
  }).expect(403);
  await get(a, "/reports").expect(403);
  const starter = await Plan.findOne({ code: "starter" });
  const oldLimit = starter.maxProducts;
  await Plan.updateOne({ _id: starter._id }, { $set: { maxProducts: 1 } });
  await post(a, "/products", { ...pbody, barcode: "over-limit" }).expect(403);
  await Plan.updateOne(
    { _id: starter._id },
    { $set: { maxProducts: oldLimit } },
  );
  await patch(admin, "/admin/shops/" + shopA._id, {
    planId: starter.id,
    status: "suspended",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  }).expect(200);
  await post(a, `/products/${product._id}/stock`, {
    deltaMilli: 1000,
    reason: "Suspended",
  }).expect(403);
  await patch(admin, "/admin/shops/" + shopA._id, {
    planId: starter.id,
    status: "active",
    expiresAt: new Date(0).toISOString(),
  }).expect(200);
  await post(a, "/sales", {
    key: randomUUID(),
    items: [{ productId: product._id, qtyMilli: 1000 }],
    paymentMethod: "card",
  }).expect(403);
  await patch(admin, "/admin/shops/" + shopA._id, {
    planId: starter.id,
    status: "active",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  }).expect(200);
});
test("image validation rejects unsafe URLs and cross-tenant uploaded metadata", async () => {
  await post(a, "/products", {
    ...pbody,
    barcode: "unsafe",
    image: { source: "url", url: "http://example.com/x.png" },
  }).expect(400);
  await post(a, "/products", {
    ...pbody,
    barcode: "stolen",
    image: {
      source: "upload",
      url: "https://example.com/x.png",
      path: `${shopB._id}/x.webp`,
    },
  }).expect(400);
  await post(a, "/products", {
    ...pbody,
    barcode: "default",
    image: { source: "default" },
  }).expect(201);
});
test("duplicate registration is atomic; CSRF origin and header checks block writes", async () => {
  const beforeCount = await Shop.countDocuments();
  await post(a, "/auth/register", {
    name: "Duplicate",
    shopName: "Ghost",
    email: "a@example.com",
    password: pass,
  }).expect(409);
  assert.equal(await Shop.countDocuments(), beforeCount);
  await a.post("/api/products").send(pbody).expect(403);
  await post(a, "/products", pbody)
    .set("Origin", "https://evil.example")
    .expect(403);
});
test("disabling cashier and logging out invalidate sessions", async () => {
  const user = await User.findOne({ email: "cashier@example.com" });
  await patch(a, "/staff/" + user.id, { active: false }).expect(200);
  await get(c, "/auth/me").expect(401);
  assert.equal(await AuthSession.countDocuments({ userId: user._id }), 0);
  await post(b, "/auth/logout", {}).expect(200);
  await get(b, "/auth/me").expect(401);
});
test("image upload decodes and converts content, records tenant ownership, rejects disguised files", async () => {
  process.env.SUPABASE_URL = "https://storage.example";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-only-fake-key";
  let uploaded;
  const mockApp = createApp({
    storageClient: () => ({
      storage: {
        from: () => ({
          upload: async (path, buffer) => {
            uploaded = { path, buffer };
            return { error: null };
          },
          getPublicUrl: (path) => ({
            data: { publicUrl: `https://storage.example/${path}` },
          }),
          remove: async () => ({ error: null }),
        }),
      },
    }),
  });
  const agent = request.agent(mockApp);
  await post(agent, "/auth/login", {
    email: "a@example.com",
    password: pass,
  }).expect(200);
  const png = await sharp({
    create: { width: 16, height: 16, channels: 3, background: "#00aa66" },
  })
    .png()
    .toBuffer();
  const result = await agent
    .post("/api/images")
    .set("x-valyza-client", "web")
    .attach("image", png, { filename: "test.png", contentType: "image/png" })
    .expect(201);
  assert.equal(result.body.source, "upload");
  assert.ok(uploaded.path.startsWith(shopA._id + "/"));
  assert.equal((await sharp(uploaded.buffer).metadata()).format, "webp");
  assert.ok(await Asset.exists({ shopId: shopA._id, path: uploaded.path }));
  await post(agent, "/products", {
    ...pbody,
    barcode: "uploaded",
    image: result.body,
  }).expect(201);
  const other = request.agent(mockApp);
  await post(other, "/auth/login", {
    email: "b@example.com",
    password: pass,
  }).expect(200);
  await post(other, "/products", {
    ...pbody,
    barcode: "steal-asset",
    image: result.body,
  }).expect(400);
  await agent
    .post("/api/images")
    .set("x-valyza-client", "web")
    .attach("image", Buffer.from("<svg/>"), {
      filename: "fake.png",
      contentType: "image/png",
    })
    .expect(400);
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});
test("receipt retains price and shop snapshots after editing and reports aggregate all matching sales", async () => {
  const saved = await Sale.findOne({ shopId: shopA._id });
  const oldName = saved.lines[0].name;
  await put(a, "/products/" + product._id, {
    ...pbody,
    name: "Renamed",
    priceMinor: 20000,
  }).expect(200);
  const receipt = (await get(a, "/sales/" + saved.id).expect(200)).body;
  assert.equal(receipt.lines[0].name, oldName);
  assert.equal(receipt.lines[0].priceMinor, 10000);
  assert.equal(receipt.shopSnapshot.name, "Shop A");
  const plan = await Plan.findOne({ code: "business" });
  await patch(admin, "/admin/shops/" + shopA._id, {
    planId: plan.id,
    status: "active",
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  }).expect(200);
  const report = (await get(a, "/reports").expect(200)).body;
  const all = await Sale.find({ shopId: shopA._id });
  assert.equal(report.bills, all.length);
  assert.equal(
    report.revenueMinor,
    all.reduce((n, s) => n + s.totalMinor, 0),
  );
});

test("barcode uniqueness is enforced within a shop without leaking across shops", async () => {
  await post(a, "/products", { ...pbody, barcode: "  MixedCase-123  " }).expect(201);
  await post(a, "/products", { ...pbody, barcode: "mixedcase-123" })
    .expect(409)
    .then((r) => assert.match(r.body.message, /barcode.*already assigned/i));
  const crossShop = await post(b, "/products", {
    ...pbody,
    barcode: "mixedcase-123",
  }).expect(201);
  assert.equal(crossShop.body.shopId, shopB._id);
  await put(a, "/products/" + crossShop.body._id, {
    ...pbody,
    barcode: "another-code",
  }).expect(404);
});

test("category and custom-unit management is tenant-scoped and duplicate-safe", async () => {
  const categoryA = (await post(a, "/categories", {
    name: "Fresh Foods",
    description: "Produce",
  }).expect(201)).body;
  await post(a, "/categories", { name: " fresh   foods " }).expect(409);
  const categoryB = (await post(b, "/categories", {
    name: "Fresh Foods",
  }).expect(201)).body;
  assert.notEqual(String(categoryA._id), String(categoryB._id));
  assert.equal((await get(b, "/categories")).body.some((c) => String(c._id) === String(categoryA._id)), false);
  await put(b, "/categories/" + categoryA._id, {
    name: "Stolen Category",
    description: "",
    active: true,
  }).expect(404);

  const unitA = (await post(a, "/units", {
    name: "Dozen",
    symbol: "dozen",
    allowDecimal: false,
  }).expect(201)).body;
  await post(a, "/units", {
    name: "Other name",
    symbol: "DOZEN",
    allowDecimal: false,
  }).expect(409);
  const unitB = (await post(b, "/units", {
    name: "Dozen",
    symbol: "dozen",
    allowDecimal: false,
  }).expect(201)).body;
  assert.notEqual(String(unitA._id), String(unitB._id));
  assert.equal((await get(b, "/units")).body.custom.some((u) => String(u._id) === String(unitA._id)), false);
  await put(b, "/units/" + unitA._id, {
    name: "Stolen Unit",
    symbol: "dozen",
    allowDecimal: false,
    active: true,
  }).expect(404);

  const customProduct = (await post(a, "/products", {
    ...pbody,
    barcode: "custom-dozen-product",
    unit: unitA.symbol,
    categoryId: categoryA._id,
  }).expect(201)).body;
  assert.equal(customProduct.categoryId, categoryA._id);
  assert.equal(customProduct.unit, unitA.symbol);
  await put(a, "/units/" + unitA._id, {
    name: "Dozen",
    symbol: "dozen",
    allowDecimal: false,
    active: false,
  }).expect(200);
  await put(a, "/products/" + customProduct._id, {
    ...pbody,
    barcode: "custom-dozen-product",
    unit: unitA.symbol,
    categoryId: categoryA._id,
  }).expect(200);
  await post(a, "/products", {
    ...pbody,
    barcode: "inactive-unit-new-product",
    unit: unitA.symbol,
  }).expect(400);
});
