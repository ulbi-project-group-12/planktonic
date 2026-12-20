/**
 * How long an expired password reset or sign-in link keeps its row, for support questions. The
 * row holds the IP address and user agent of the request, so it must not stay for good: the next
 * request of the same user drops it, and the hourly sweep drops the rest (UL-811).
 */
export const KEEP_EXPIRED_LINK_MS = 24 * 60 * 60 * 1000;
