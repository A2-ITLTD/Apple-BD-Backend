import mongoose from "mongoose";

const RewardLedgerSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  kind: { type: String, enum: ["legacy", "signup", "order", "quantity_bonus", "admin_adjustment", "redemption", "refund", "expired"], required: true },
  points: { type: Number, required: true },
  remainingPoints: { type: Number, default: 0 },
  expiresAt: { type: Date, default: null, index: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", default: null },
  sourceKey: { type: String, required: true, unique: true },
  note: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now, index: true },
});

export default mongoose.models.RewardLedger || mongoose.model("RewardLedger", RewardLedgerSchema);
