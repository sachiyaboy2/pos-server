import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateSale,
  checkEntitlement,
  imageSchema,
  roundedRatio,
} from "../src/domain.js";
const product = {
  _id: "aaaaaaaaaaaaaaaaaaaaaaaa",
  name: "Rice",
  active: true,
  unit: "kg",
  priceMinor: 23999,
  costMinor: 10000,
  taxBps: 1800,
  stockMilli: 10000,
};
test("fractional quantity, percentage discount and exclusive tax round per line in minor units", () => {
  const r = calculateSale(
    [product],
    [{ productId: product._id, qtyMilli: 1250 }],
    1000,
  );
  assert.equal(r.subtotalMinor, 29999);
  assert.equal(r.discountMinor, 3000);
  assert.equal(r.taxMinor, 4860);
  assert.equal(r.totalMinor, 31859);
});
test("no negative stock, duplicate lines, unavailable products or fractional pieces", () => {
  const item = { productId: product._id, qtyMilli: 1000 };
  assert.throws(
    () => calculateSale([product], [{ ...item, qtyMilli: 11000 }]),
    /stock/,
  );
  assert.throws(() => calculateSale([product], [item, item]), /Duplicate/);
  assert.throws(
    () => calculateSale([{ ...product, active: false }], [item]),
    /unavailable/,
  );
  assert.throws(
    () =>
      calculateSale(
        [{ ...product, unit: "piece" }],
        [{ ...item, qtyMilli: 500 }],
      ),
    /whole/,
  );
});
test("subscription access is denied after expiry or suspension", () => {
  assert.throws(
    () =>
      checkEntitlement(
        { expiresAt: new Date(0), status: "active" },
        { active: true },
      ),
    /expired/,
  );
  assert.throws(
    () =>
      checkEntitlement(
        { expiresAt: new Date(Date.now() + 100000), status: "suspended" },
        { active: true },
      ),
    /suspended/,
  );
});
test("external images require HTTPS and reject credential-bearing URLs", () => {
  for (const url of [
    "http://a.com/a.jpg",
    "javascript:alert(1)",
    "https://user:pass@a.com/a.jpg",
  ])
    assert.equal(imageSchema.safeParse({ source: "url", url }).success, false);
  assert.equal(
    imageSchema.safeParse({ source: "url", url: "https://example.com/a.jpg" })
      .success,
    true,
  );
});
test("large multiplication uses exact integer arithmetic before rounding", () => {
  assert.equal(roundedRatio(99999999, 99999999, 1000), 9999999800000);
  assert.equal(roundedRatio(1, 500, 1000), 1);
});
