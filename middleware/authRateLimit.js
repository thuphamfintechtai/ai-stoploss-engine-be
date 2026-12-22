import rateLimit from 'express-rate-limit';

const tooMany = (message) => (req, res) =>
  res.status(429).json({ success: false, code: 'RATE_LIMITED', message });

/** Chặn dò mật khẩu: tối đa 10 lần đăng nhập SAI trong 15 phút cho mỗi cặp IP + email. */
export const loginRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email ?? '').trim().toLowerCase()}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: tooMany('Bạn đã đăng nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút.'),
});

/** Chặn tạo tài khoản hàng loạt: tối đa 20 lần mỗi giờ cho mỗi IP. */
export const registerRateLimit = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: tooMany('Có quá nhiều lượt đăng ký từ mạng này. Vui lòng thử lại sau.'),
});
