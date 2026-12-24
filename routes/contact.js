import express from "express";
import { sendContactEmail } from "../lib/mailer.js";
import { mailLimiter } from "../lib/rateLimiters.js";
import { logSecurityEvent } from "../lib/securityLogger.js";

const router = express.Router();

router.post("/", mailLimiter, async (req, res) => {
  // Silent honeypot trap: automated bots fill hidden `website` fields
  if (req.body?.website) {
    logSecurityEvent(req, { type: "honeypot", reason: "Filled hidden website field on contact form" });
    return res.json({ success: true });
  }
  const { name, email, message } = req.body || {};

  if (!name?.trim() || !email?.trim() || !message?.trim()) {
    return res.status(400).json({ error: "Name, email and message are required." });
  }

  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRe.test(email)) {
    return res.status(400).json({ error: "Invalid email address." });
  }

  if (message.trim().length < 10) {
    return res.status(400).json({ error: "Message must be at least 10 characters." });
  }

  // Respond immediately — email goes out in background so the form never freezes
  res.json({ success: true });

  sendContactEmail({
    name: name.trim(),
    email: email.trim().toLowerCase(),
    message: message.trim(),
  }).catch((err) => {
    console.error("[contact] Background email error:", err.message);
  });
});

export default router;
