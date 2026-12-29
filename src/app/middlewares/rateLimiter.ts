import crypto from 'crypto';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { isFixedTestOtpEmail } from '../../helpers/fixedTestOtp';

const hasValidLoadTestKey = (req: Request): boolean => {
  const configuredKey = process.env.LOAD_TEST_BYPASS_KEY?.trim();
  if (!configuredKey || configuredKey.length < 16) return false;

  const headerValue = req.headers['x-load-test-key'];
  if (typeof headerValue !== 'string' || !headerValue) return false;

  const expected = Buffer.from(configuredKey, 'utf8');
  const provided = Buffer.from(headerValue.trim(), 'utf8');
  if (expected.length !== provided.length) return false;

  return crypto.timingSafeEqual(expected, provided);
};

const extractEmailForRateLimitKey = (req: Request): string => {
  const body = req.body as Record<string, unknown> | undefined | null;
  const email = body?.email;
  return typeof email === 'string' ? email.toLowerCase().trim() : '';
};

const skipFixedTestOtp = (req: Request) =>
  isFixedTestOtpEmail(extractEmailForRateLimitKey(req));

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  // Authenticated apps use polling as a fallback behind real-time sockets. A
  // shared office/network can legitimately exceed the old 300-request cap.
  // Sensitive auth/payment/device mutations retain their stricter limiters.
  limit: 600,
  // Browser CORS preflight traffic does not perform application work and must
  // not consume the same quota as the request it is authorizing.
  // An optional LOAD_TEST_BYPASS_KEY env var allows authorized load tests from
  // a single runner IP without disabling limits for public traffic.
  skip: (req: Request) =>
    req.method === 'OPTIONS' || hasValidLoadTestKey(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests, please try again later.',
  },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many attempts, please try again later.',
  },
});

export const otpGenerationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 15, // Max 15 OTP generation / email-request calls per IP per hour
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipFixedTestOtp,
  keyGenerator: (req: Request) => {
    const email = extractEmailForRateLimitKey(req);
    return `${ipKeyGenerator(req.ip ?? 'unknown')}:${email}`;
  },
  message: {
    success: false,
    message:
      'Too many OTP requests from this address. Please try again in an hour.',
  },
});

export const otpVerificationLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  limit: 8, // Max 8 verification attempts per IP per 10 minutes
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipFixedTestOtp,
  keyGenerator: (req: Request) => {
    const email = extractEmailForRateLimitKey(req);
    return `${ipKeyGenerator(req.ip ?? 'unknown')}:${email}`;
  },
  message: {
    success: false,
    message:
      'Too many verification attempts. Please request a new OTP and try again.',
  },
});

export const paymentMethodMutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => {
    const authenticatedUser = req.user as { id?: unknown } | undefined;
    const userId = authenticatedUser?.id;
    return typeof userId === 'string'
      ? `user:${userId}`
      : `ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;
  },
  message: {
    success: false,
    message: 'Too many payment method changes. Please try again later.',
  },
});

export const notificationDeviceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => {
    const authenticatedUser = req.user as { id?: unknown } | undefined;
    const userId = authenticatedUser?.id;
    return typeof userId === 'string'
      ? `user:${userId}`
      : `ip:${ipKeyGenerator(req.ip ?? 'unknown')}`;
  },
  message: {
    success: false,
    message: 'Too many notification device changes. Please try again later.',
  },
});
