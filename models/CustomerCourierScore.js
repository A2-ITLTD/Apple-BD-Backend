import mongoose from "mongoose";

const CustomerCourierScoreSchema = new mongoose.Schema(
  {
    phone: { type: String, required: true, unique: true, index: true },
    tierKey: { type: String, default: "new_customer" },
    tierLabel: { type: String, default: "New Customer" },
    successRate: { type: Number, default: 0 },
    pathaoRating: { type: String, default: null },
    updatedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
);

export default mongoose.models.CustomerCourierScore ||
  mongoose.model("CustomerCourierScore", CustomerCourierScoreSchema);
