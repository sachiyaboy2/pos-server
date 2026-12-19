import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import {
  Plan,
  Shop,
  User,
  Category,
  Product,
  Movement,
  initModels,
} from "./models.js";
import dns from "node:dns";

dns.setServers(["1.1.1.1", "8.8.8.8"]);
export async function seed(password, adminEmail = "admin@valyza.local") {
  if (!password || password.length < 10 || password.length > 72)
    throw new Error("Set SEED_PASSWORD (10–72 characters).");
  const passwordHash = await bcrypt.hash(password, 12);
  const plans = [
    {
      code: "starter",
      name: "Starter",
      maxProducts: 100,
      maxStaff: 1,
      reports: false,
      monthlyMinor: 0,
      annualMinor: 0,
    },
    {
      code: "business",
      name: "Business",
      maxProducts: 2000,
      maxStaff: 5,
      reports: true,
      monthlyMinor: 0,
      annualMinor: 0,
    },
    {
      code: "pro",
      name: "Pro",
      maxProducts: 10000,
      maxStaff: 20,
      reports: true,
      monthlyMinor: 0,
      annualMinor: 0,
    },
  ];
  for (const p of plans)
    await Plan.updateOne(
      { code: p.code },
      { $setOnInsert: { ...p, active: true } },
      { upsert: true },
    );
  await User.updateOne(
    { email: adminEmail },
    {
      $setOnInsert: {
        name: "Platform Admin",
        email: adminEmail,
        passwordHash,
        role: "superadmin",
        active: true,
      },
    },
    { upsert: true },
  );
  if (await User.exists({ email: "owner@demo.valyza.local" })) return;
  await mongoose.connection.transaction(async (session) => {
    const plan = await Plan.findOne({ code: "business" }).session(session);
    const [shop] = await Shop.create(
      [
        {
          name: "Green Basket Market",
          code: "GBM",
          address: "42 Galle Road, Colombo",
          phone: "011 234 5678",
          city: "Colombo",
          district: "Colombo",
          businessType: "Grocery",
          planId: plan._id,
          status: "trial",
          subscriptionStartedAt: new Date(),
          expiresAt: new Date(Date.now() + 14 * 86400000),
        },
      ],
      { session, ordered: true },
    );
    const [owner] = await User.create(
      [
        {
          name: "Demo Owner",
          email: "owner@demo.valyza.local",
          passwordHash,
          role: "owner",
          shopId: shop._id,
        },
        {
          name: "Demo Cashier",
          email: "cashier@demo.valyza.local",
          passwordHash,
          role: "cashier",
          shopId: shop._id,
        },
      ],
      { session, ordered: true },
    );
    const categories = await Category.create(
      ["Rice & grains", "Dairy & eggs", "Beverages", "Snacks", "Household"].map(
        (name) => ({ shopId: shop._id, name }),
      ),
      { session, ordered: true },
    );
    const samples = [
      ["Samba Rice", "0001001", 24000, 20000, "kg", 85000, 0],
      ["Fresh Milk 1L", "0001002", 48000, 40000, "piece", 24000, 1],
      ["Free Range Eggs · 6 pack", "0001003", 42000, 35000, "pack", 16000, 1],
      ["Ceylon Black Tea 200g", "0001004", 65000, 54000, "piece", 32000, 2],
      ["Cream Crackers", "0001005", 22000, 17500, "piece", 4000, 3],
      ["Coconut Water 330ml", "0001006", 28000, 22000, "piece", 18000, 2],
      ["Red Lentils", "0001007", 36000, 30000, "kg", 42000, 0],
      ["Dishwash Liquid 500ml", "0001008", 39000, 31000, "piece", 9000, 4],
    ];
    for (const [
      name,
      barcode,
      priceMinor,
      costMinor,
      unit,
      stockMilli,
      c,
    ] of samples) {
      const [p] = await Product.create(
        [
          {
            shopId: shop._id,
            name,
            barcode,
            sku: `VZ-${barcode}`,
            brand: "",
            priceMinor,
            costMinor,
            unit,
            stockMilli,
            categoryId: categories[c]._id,
            minStockMilli: 5000,
            taxBps: 0,
          },
        ],
        { session, ordered: true },
      );
      await Movement.create(
        [
          {
            shopId: shop._id,
            productId: p._id,
            productName: name,
            deltaMilli: stockMilli,
            balanceMilli: stockMilli,
            reason: "Sample opening stock",
            userId: owner._id,
          },
        ],
        { session, ordered: true },
      );
    }
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const cfg = config();
  await mongoose.connect(cfg.mongo);
  await initModels();
  await seed(process.env.SEED_PASSWORD, process.env.ADMIN_EMAIL);
  console.log(
    "Seed complete. Demo owner: owner@demo.valyza.local; cashier: cashier@demo.valyza.local; admin: " +
      (process.env.ADMIN_EMAIL || "admin@valyza.local"),
  );
  await mongoose.disconnect();
}
