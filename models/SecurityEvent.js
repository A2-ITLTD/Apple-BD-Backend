import mongoose from "mongoose";

const SecurityEventSchema = new mongoose.Schema(
  {
    ip: { type: String, required: true, index: true },
    type: {
      type: String,
      enum: ["honeypot", "rate_limit", "blocked_ip", "manual_block", "allowed"],
      default: "honeypot",
      index: true,
    },
    route: { type: String, default: "" },
    method: { type: String, default: "" },
    reason: { type: String, default: "" },
    userAgent: { type: String, default: "" },
    country: { type: String, default: "" },
    city: { type: String, default: "" },
    status: {
      type: String,
      enum: ["blocked", "allowed"],
      default: "blocked",
      index: true,
    },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: false },
);

SecurityEventSchema.index({ ip: 1, createdAt: -1 });
SecurityEventSchema.index({ type: 1, createdAt: -1 });

export default mongoose.models.SecurityEvent ||
  mongoose.model("SecurityEvent", SecurityEventSchema);
