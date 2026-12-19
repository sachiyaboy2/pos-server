import mongoose from "mongoose";
const { Schema, model } = mongoose;
const opts = { timestamps: true };

const image = new Schema(
  {
    source: {
      type: String,
      enum: ["default", "url", "upload"],
      default: "default",
    },
    url: { type: String, default: "" },
    path: { type: String, default: "" },
  },
  { _id: false },
);

const planSchema = new Schema(
  {
    name: String,
    code: { type: String, unique: true },
    maxProducts: Number,
    maxStaff: Number,
    reports: Boolean,
    monthlyMinor: Number,
    annualMinor: Number,
    active: { type: Boolean, default: true },
  },
  opts,
);
export const Plan = model("Plan", planSchema);

const shopSchema = new Schema(
  {
    name: String,
    code: { type: String, default: "" },
    address: { type: String, default: "" },
    phone: { type: String, default: "" },
    city: { type: String, default: "" },
    district: { type: String, default: "" },
    businessType: { type: String, default: "Grocery" },
    image: { type: image, default: () => ({}) },
    footer: { type: String, default: "Thank you for shopping with us!" },
    receiptWidth: { type: Number, default: 80 },
    planId: { type: Schema.Types.ObjectId, ref: "Plan" },
    status: {
      type: String,
      enum: ["trial", "active", "suspended"],
      default: "trial",
    },
    subscriptionStartedAt: Date,
    expiresAt: Date,
    revision: { type: Number, default: 0 },
  },
  opts,
);
shopSchema.index({ status: 1, expiresAt: 1 });
export const Shop = model("Shop", shopSchema);

const userSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, index: true },
    name: String,
    email: { type: String, unique: true },
    phone: { type: String, default: "" },
    passwordHash: { type: String, select: false },
    role: { type: String, enum: ["owner", "cashier", "superadmin"] },
    active: { type: Boolean, default: true },
    lastLoginAt: Date,
  },
  opts,
);
userSchema.index({ shopId: 1, role: 1, active: 1 });
export const User = model("User", userSchema);

export const AuthSession = model(
  "AuthSession",
  new Schema(
    {
      userId: { type: Schema.Types.ObjectId, index: true },
      expiresAt: { type: Date, index: { expires: 0 } },
    },
    opts,
  ),
);

const counterSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    seq: { type: Number, default: 0 },
  },
  opts,
);
counterSchema.index({ shopId: 1, name: 1 }, { unique: true });
export const Counter = model("Counter", counterSchema);

const categorySchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    name: String,
    normalizedName: { type: String, default: "" },
    description: { type: String, default: "" },
    active: { type: Boolean, default: true },
  },
  opts,
);
categorySchema.index({ shopId: 1, name: 1 }, { unique: true });
export const Category = model("Category", categorySchema);

const unitSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true },
    symbol: { type: String, required: true },
    normalizedName: { type: String, required: true },
    normalizedSymbol: { type: String, required: true },
    description: { type: String, default: "" },
    allowDecimal: { type: Boolean, default: false },
    active: { type: Boolean, default: true },
  },
  opts,
);
unitSchema.index({ shopId: 1, normalizedSymbol: 1 }, { unique: true });
unitSchema.index({ shopId: 1, normalizedName: 1 }, { unique: true });
export const Unit = model("Unit", unitSchema);

const productSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true },
    name: String,
    barcode: String,
    sku: String,
    brand: String,
    unit: String,
    categoryId: Schema.Types.ObjectId,
    priceMinor: Number,
    costMinor: Number,
    taxBps: Number,
    stockMilli: { type: Number, default: 0 },
    minStockMilli: Number,
    image: { type: image, default: () => ({}) },
    active: { type: Boolean, default: true },
  },
  opts,
);
productSchema.index(
  { shopId: 1, barcode: 1 },
  { unique: true, partialFilterExpression: { barcode: { $type: "string" } } },
);
productSchema.index(
  { shopId: 1, sku: 1 },
  { unique: true, partialFilterExpression: { sku: { $type: "string" } } },
);
productSchema.index({ shopId: 1, active: 1, name: 1 });
productSchema.index({ shopId: 1, active: 1, stockMilli: 1 });
export const Product = model("Product", productSchema);

const saleSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true },
    key: String,
    requestHash: String,
    invoice: String,
    cashierId: Schema.Types.ObjectId,
    cashierName: String,
    shiftId: Schema.Types.ObjectId,
    source: {
      type: String,
      enum: ["online", "offline-sync"],
      default: "online",
    },
    shopSnapshot: Schema.Types.Mixed,
    lines: [
      {
        productId: Schema.Types.ObjectId,
        name: String,
        barcode: String,
        sku: String,
        unit: String,
        qtyMilli: Number,
        refundedQtyMilli: { type: Number, default: 0 },
        priceMinor: Number,
        costMinor: Number,
        taxBps: Number,
        subtotalMinor: Number,
        discountMinor: Number,
        taxMinor: Number,
        totalMinor: Number,
      },
    ],
    subtotalMinor: Number,
    discountBps: Number,
    discountMinor: Number,
    taxMinor: Number,
    totalMinor: Number,
    refundedMinor: { type: Number, default: 0 },
    refundStatus: {
      type: String,
      enum: ["none", "partial", "full"],
      default: "none",
    },
    paymentMethod: { type: String, enum: ["cash", "card"] },
    receivedMinor: Number,
    changeMinor: Number,
  },
  opts,
);
saleSchema.index({ shopId: 1, key: 1 }, { unique: true });
saleSchema.index({ shopId: 1, createdAt: -1 });
saleSchema.index({ shopId: 1, cashierId: 1, createdAt: -1 });
saleSchema.index({ shopId: 1, invoice: 1 });
export const Sale = model("Sale", saleSchema);

const movementSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, index: true },
    productId: Schema.Types.ObjectId,
    productName: String,
    type: {
      type: String,
      enum: ["opening", "sale", "adjustment", "refund", "purchase", "damage"],
      default: "adjustment",
    },
    deltaMilli: Number,
    balanceMilli: Number,
    reason: String,
    userId: Schema.Types.ObjectId,
    saleId: Schema.Types.ObjectId,
    refId: Schema.Types.ObjectId,
  },
  opts,
);
movementSchema.index({ shopId: 1, createdAt: -1 });
movementSchema.index({ shopId: 1, productId: 1, createdAt: -1 });
movementSchema.index(
  { shopId: 1, saleId: 1, productId: 1 },
  {
    unique: true,
    partialFilterExpression: { type: "sale", saleId: { $exists: true } },
  },
);
export const Movement = model("Movement", movementSchema);

const refundSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    key: { type: String, required: true },
    requestHash: String,
    refundNumber: String,
    saleId: { type: Schema.Types.ObjectId, required: true, index: true },
    invoice: String,
    cashierId: Schema.Types.ObjectId,
    cashierName: String,
    approvedBy: Schema.Types.ObjectId,
    approvedByName: String,
    status: {
      type: String,
      enum: ["pending", "completed", "rejected"],
      default: "completed",
    },
    items: [
      {
        productId: Schema.Types.ObjectId,
        name: String,
        unit: String,
        qtyMilli: Number,
        priceMinor: Number,
        discountMinor: Number,
        taxMinor: Number,
        totalMinor: Number,
        resaleable: { type: Boolean, default: true },
        restocked: { type: Boolean, default: false },
      },
    ],
    totalMinor: Number,
    refundMethod: { type: String, enum: ["cash", "card"], default: "cash" },
    reason: String,
    note: { type: String, default: "" },
    shiftId: Schema.Types.ObjectId,
    processedAt: Date,
    adminNote: { type: String, default: "" },
  },
  opts,
);
refundSchema.index({ shopId: 1, key: 1 }, { unique: true });
refundSchema.index({ shopId: 1, createdAt: -1 });
refundSchema.index({ shopId: 1, status: 1, createdAt: -1 });
export const Refund = model("Refund", refundSchema);

const shiftSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    cashierId: { type: Schema.Types.ObjectId, required: true },
    cashierName: String,
    status: { type: String, enum: ["open", "closed"], default: "open" },
    openedAt: { type: Date, default: Date.now },
    closedAt: Date,
    openingCashMinor: { type: Number, default: 0 },
    cashSalesMinor: { type: Number, default: 0 },
    cardSalesMinor: { type: Number, default: 0 },
    cashRefundsMinor: { type: Number, default: 0 },
    cashInMinor: { type: Number, default: 0 },
    cashOutMinor: { type: Number, default: 0 },
    expectedCashMinor: { type: Number, default: 0 },
    actualCashMinor: { type: Number, default: 0 },
    varianceMinor: { type: Number, default: 0 },
    entries: [
      {
        type: {
          type: String,
          enum: ["cash_in", "cash_out", "adjustment"],
          required: true,
        },
        amountMinor: Number,
        reason: String,
        userId: Schema.Types.ObjectId,
        userName: String,
        createdAt: { type: Date, default: Date.now },
      },
    ],
    notes: { type: String, default: "" },
    closedBy: Schema.Types.ObjectId,
    closedByName: String,
    reopenedBy: Schema.Types.ObjectId,
    reopenedAt: Date,
    adjustmentApprovedBy: Schema.Types.ObjectId,
    adjustmentApprovedByName: String,
  },
  opts,
);
shiftSchema.index(
  { shopId: 1, cashierId: 1 },
  { unique: true, partialFilterExpression: { status: "open" } },
);
shiftSchema.index({ shopId: 1, openedAt: -1 });
export const Shift = model("Shift", shiftSchema);

const supplierSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true },
    contactName: { type: String, default: "" },
    phone: { type: String, default: "" },
    email: { type: String, default: "" },
    address: { type: String, default: "" },
    notes: { type: String, default: "" },
    balanceMinor: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
  },
  opts,
);
supplierSchema.index({ shopId: 1, name: 1 });
export const Supplier = model("Supplier", supplierSchema);

const purchaseOrderSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    supplierId: { type: Schema.Types.ObjectId, required: true, index: true },
    supplierName: String,
    poNumber: String,
    invoiceNumber: { type: String, default: "" },
    status: {
      type: String,
      enum: ["draft", "ordered", "partial", "received", "cancelled"],
      default: "ordered",
    },
    items: [
      {
        productId: Schema.Types.ObjectId,
        name: String,
        unit: String,
        orderedQtyMilli: Number,
        receivedQtyMilli: { type: Number, default: 0 },
        unitCostMinor: Number,
        lineTotalMinor: Number,
      },
    ],
    subtotalMinor: { type: Number, default: 0 },
    discountMinor: { type: Number, default: 0 },
    additionalCostMinor: { type: Number, default: 0 },
    totalMinor: { type: Number, default: 0 },
    notes: { type: String, default: "" },
    createdBy: Schema.Types.ObjectId,
    createdByName: String,
    receipts: [
      {
        key: String,
        receivedAt: { type: Date, default: Date.now },
        receivedBy: Schema.Types.ObjectId,
        receivedByName: String,
        invoiceNumber: { type: String, default: "" },
        note: { type: String, default: "" },
        items: [
          {
            productId: Schema.Types.ObjectId,
            name: String,
            qtyMilli: Number,
            unitCostMinor: Number,
          },
        ],
      },
    ],
  },
  opts,
);
purchaseOrderSchema.index({ shopId: 1, poNumber: 1 }, { unique: true });
purchaseOrderSchema.index({ shopId: 1, createdAt: -1 });
export const PurchaseOrder = model("PurchaseOrder", purchaseOrderSchema);

const displaySessionSchema = new Schema(
  {
    token: { type: String, unique: true, required: true },
    shopId: { type: Schema.Types.ObjectId, required: true, index: true },
    cashierId: { type: Schema.Types.ObjectId, required: true },
    cashierName: String,
    shopSnapshot: {
      name: String,
      logoUrl: { type: String, default: "" },
      footer: { type: String, default: "" },
    },
    state: {
      status: {
        type: String,
        enum: ["idle", "active", "paid"],
        default: "idle",
      },
      items: [
        {
          name: String,
          unit: String,
          qtyMilli: Number,
          priceMinor: Number,
          lineTotalMinor: Number,
        },
      ],
      subtotalMinor: { type: Number, default: 0 },
      discountMinor: { type: Number, default: 0 },
      taxMinor: { type: Number, default: 0 },
      totalMinor: { type: Number, default: 0 },
      paymentMethod: { type: String, default: "" },
      receivedMinor: { type: Number, default: 0 },
      changeMinor: { type: Number, default: 0 },
      invoice: { type: String, default: "" },
      message: { type: String, default: "Welcome! Ready for your order." },
      updatedAt: { type: Date, default: Date.now },
    },
    expiresAt: { type: Date, index: { expires: 0 } },
  },
  opts,
);
displaySessionSchema.index({ shopId: 1, cashierId: 1 });
export const DisplaySession = model("DisplaySession", displaySessionSchema);

const backupJobSchema = new Schema(
  {
    status: {
      type: String,
      enum: ["running", "completed", "failed"],
      default: "running",
    },
    trigger: { type: String, enum: ["scheduled", "manual"], default: "manual" },
    storage: { type: String, enum: ["local", "supabase"], default: "local" },
    filename: String,
    location: String,
    bytes: { type: Number, default: 0 },
    recordCount: { type: Number, default: 0 },
    collections: { type: Number, default: 0 },
    compressed: { type: Boolean, default: true },
    startedAt: { type: Date, default: Date.now },
    completedAt: Date,
    error: { type: String, default: "" },
    createdBy: Schema.Types.ObjectId,
  },
  opts,
);
backupJobSchema.index({ createdAt: -1 });
export const BackupJob = model("BackupJob", backupJobSchema);

const auditSchema = new Schema(
  {
    actorId: Schema.Types.ObjectId,
    shopId: Schema.Types.ObjectId,
    action: String,
    details: Schema.Types.Mixed,
  },
  opts,
);
auditSchema.index({ createdAt: -1 });
auditSchema.index({ shopId: 1, createdAt: -1 });
export const Audit = model("Audit", auditSchema);

export const Asset = model(
  "Asset",
  new Schema(
    {
      shopId: { type: Schema.Types.ObjectId, index: true },
      path: { type: String, unique: true },
      url: String,
      bytes: Number,
    },
    opts,
  ),
);

const renewalSchema = new Schema(
  {
    shopId: { type: Schema.Types.ObjectId, ref: "Shop", required: true },
    requestedBy: Schema.Types.ObjectId,
    planId: { type: Schema.Types.ObjectId, ref: "Plan", required: true },
    planName: String,
    period: { type: String, enum: ["monthly", "annual"], required: true },
    amountMinor: Number,
    reference: String,
    note: String,
    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
    },
    adminNote: String,
    reviewedBy: Schema.Types.ObjectId,
    reviewedAt: Date,
    previousExpiresAt: Date,
    newExpiresAt: Date,
  },
  opts,
);
renewalSchema.index(
  { shopId: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } },
);
renewalSchema.index({ shopId: 1, createdAt: -1 });
export const Renewal = model("Renewal", renewalSchema);

export const ContactMessage = model(
  "ContactMessage",
  new Schema(
    {
      name: String,
      email: String,
      phone: String,
      message: String,
      status: { type: String, enum: ["new", "read"], default: "new" },
    },
    opts,
  ),
);

export async function initModels() {
  for (const m of [
    Plan,
    Shop,
    User,
    AuthSession,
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
    BackupJob,
    Audit,
    Asset,
    Renewal,
    ContactMessage,
  ])
    await m.init();
}
