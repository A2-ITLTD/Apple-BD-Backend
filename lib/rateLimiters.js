import rateLimit from 'express-rate-limit';
import { logSecurityEvent } from './securityLogger.js';

function makeHandler(name, message) {
  return (req, res) => {
    logSecurityEvent(req, { type: 'rate_limit', reason: `${name} exceeded` });
    res.status(429).json(message);
  };
}

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('authLimiter', { error: 'Too many login attempts. Please try again in 15 minutes.' }),
});

export const orderLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('orderLimiter', { error: 'Too many order requests. Please slow down.' }),
});

export const reviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('reviewLimiter', { error: 'Too many review submissions this hour.' }),
});

export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('uploadLimiter', { error: 'Upload rate limit exceeded.' }),
});

export const mailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('mailLimiter', { error: 'Too many email requests. Please try again in 15 minutes.' }),
});

export const generalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  handler: makeHandler('generalLimiter', { error: 'Too many requests. Please slow down.' }),
});
