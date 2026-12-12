const mongoose = require("mongoose");

/*
 * 2.6.0 One Premium payment submitted by a customer (manual Easypaisa verification, lib/subscription.js).
 *
 *   pending -> approved   (an administrator checked the real Easypaisa transaction; Premium is activated for ONE month)
 *   pending -> rejected   (an administrator could not verify it)
 *
 * A submission never activates anything by itself. transactionId is unique (database index + server check), so one
 * Easypaisa transaction can be used once, by one account. Decisions are conditional updates on { status: "pending" },
 * so a payment can be approved or rejected only once. The optional receipt picture is kept for the administrator
 * only (never sent to other users); it is excluded from lists.
 */
const paymentSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  userName: { type: String, default: "" },               // snapshot at submission, for the admin list
  userEmail: { type: String, default: "" },
  method: { type: String, default: "easypaisa" },
  transactionId: { type: String, required: true, unique: true },   // normalised: upper case, no spaces
  amountPkr: { type: Number, required: true },           // what the customer says they sent
  expectedPkr: { type: Number, required: true },         // the configured price when they submitted
  amountMismatch: { type: Boolean, default: false },
  usdPrice: { type: Number, default: 1 },
  // Safepay card payments (method "safepay"): transactionId = Safepay tracker token; Premium only after a SIGNED,
  // matching webhook. Extra states: failed | cancelled | expired (session never paid). Raw card data is never stored.
  orderId: { type: String, default: "" },                // CloudDesk order id sent to Safepay
  currency: { type: String, default: "PKR" },
  gatewayEnv: { type: String, default: "" },             // sandbox | production
  gatewayState: { type: String, default: "" },           // last state Safepay reported
  gatewayReference: { type: String, default: "" },
  webhookEvents: { type: [String], default: undefined }, // hashes of processed webhooks (duplicate protection)
  receivingNumber: { type: String, default: "" },        // the Easypaisa number shown to the customer at checkout
  receipt: {
    type: { type: String, default: "" },                // image/png | image/jpeg | image/webp
    size: { type: Number, default: 0 },
    data: { type: Buffer, default: null }
  },
  status: { type: String, default: "pending", index: true },        // pending | approved | rejected (cards also: failed | cancelled | refunded)
  submittedAt: { type: Date, default: Date.now },
  decidedAt: { type: Date, default: null },
  decidedById: { type: String, default: "" },            // administrator who approved / rejected
  decidedByName: { type: String, default: "" },
  adminNote: { type: String, default: "" },              // internal verification note (admins only)
  resolvedMismatch: { type: Boolean, default: false },   // an administrator accepted a different amount on purpose
  subscriptionStart: { type: Date, default: null },
  subscriptionEnd: { type: Date, default: null },
  refundedAt: { type: Date, default: null }              // a signed Safepay refund / chargeback event
}, { versionKey: false });

module.exports = mongoose.models.Payment || mongoose.model("Payment", paymentSchema);
