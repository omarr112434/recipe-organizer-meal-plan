// The exact shape of every request body. strictObject = any extra field
// (for example "role": "admin" or "email_verified_at") is REJECTED with 400.
const { z } = require('zod');
const { AppError } = require('../errors');

// Plain ASCII emails only: blocks look-alike letters from other alphabets
// (e.g. a Cyrillic "а" that looks like a Latin "a") and line breaks (header injection).
const email = z.string()
  .trim()
  .toLowerCase()
  .min(6, 'Enter a valid email.')
  .max(254, 'Email is too long.')
  .regex(/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/, 'Enter a valid email.');

// Letters (any language), numbers, spaces and . ' -  -> no < > " or control characters.
const displayName = z.string()
  .trim()
  .min(1, 'Enter your name.')
  .max(60, 'Name must be at most 60 characters.')
  .regex(/^[\p{L}\p{N} .'-]+$/u, "Name can only use letters, numbers, spaces and . ' -");

// Not trimmed: spaces can be part of a password. The full policy is in services/password.js.
const password = z.string().min(1, 'Enter a password.').max(200, 'Password is too long.');

const code = z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits.');

const register = z.strictObject({ displayName, email, password, confirmPassword: z.string().max(200, 'Password is too long.') })
  .refine((body) => body.password === body.confirmPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword']
  });

const verifyEmail = z.strictObject({ email, code });

const resendCode = z.strictObject({ email });

// Login: no password policy here (old passwords must still work), only a sane length.
const login = z.strictObject({ email, password });

// The short-lived token from login step 1 (a JWT is ~3 dot-separated base64url parts).
const mfaToken = z.string().max(1000).regex(/^[\w-]+\.[\w-]+\.[\w-]+$/, 'Your login step expired. Please log in again.');

const loginVerify = z.strictObject({ mfaToken, code, trustDevice: z.boolean().optional().default(false) });

const loginResend = z.strictObject({ mfaToken });

// ---- admin (1f)
// Query string: ?q=sara&page=2  (query values arrive as text, coerce turns "2" into 2)
const adminList = z.strictObject({
  q: z.string().trim().max(100, 'Search is too long.').optional(),
  page: z.coerce.number().int('Page must be a whole number.').min(1).max(1000).optional().default(1)
});

// The :id in the URL must be a real uuid (otherwise 400, never a database error).
const userIdParam = z.strictObject({ id: z.uuid('Not a valid user id.') });

const roleChange = z.strictObject({ role: z.enum(['user', 'admin'], 'Role must be "user" or "admin".') });

// Checks a body against a schema. Returns the cleaned data, or throws a 400 with one clear message.
function validate(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const message = issue.code === 'unrecognized_keys'
    ? `Unknown field: ${issue.keys.join(', ')}`
    : issue.message;
  throw new AppError(400, 'VALIDATION_ERROR', message);
}

module.exports = {
  register, verifyEmail, resendCode, login, loginVerify, loginResend,
  adminList, userIdParam, roleChange, validate
};
