import mongoose from "mongoose";

const VisitorTrackSchema = new mongoose.Schema(
  {
    ip: { type: String, required: true, unique: true, index: true },
    country: { type: String, default: "" },
    city: { type: String, default: "" },
    lastPath: { type: String, default: "/" },
    visitCount: { type: Number, default: 1 },
    totalSeconds: { type: Number, default: 0 },
    orderCount: { type: Number, default: 0 },
    lastAction: { type: String, default: "visit" },
    userAgent: { type: String, default: "" },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now, index: true },
  },
  { timestamps: false },
);

VisitorTrackSchema.index({ country: 1, lastSeenAt: -1 });

export default mongoose.models.VisitorTrack ||
  mongoose.model("VisitorTrack", VisitorTrackSchema);
