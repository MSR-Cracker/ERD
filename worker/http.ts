// Shared HTTP security helpers for the Worker: restricted CORS + security headers.

const ALLOWED_ORIGINS = new Set([
  'https://erdforg.pages.dev',
  // Legacy/canonical hostname still referenced by index.html Open Graph tags.
  'https://erdforge.pages.dev',
]);

const LOCALHOST_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;

function isAllowedOrigin(request: Request, origin: string): boolean {
  if (ALLOWED_ORIGINS.has(origin) || LOCALHOST_ORIGIN.test(origin)) return true;
  // Same-origin requests (including preview deployments) need no CORS grant,
  // but echoing their own origin is safe and keeps behaviour uniform.
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

/**
 * CORS headers for a request. Cross-origin access is limited to the production
 * site and localhost development; disallowed origins get no
 * Access-Control-Allow-Origin header at all (never `*`).
 */
export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('Origin')?.trim();
  if (!origin || !isAllowedOrigin(request, origin)) {
    return { Vary: 'Origin' };
  }
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, X-Gemini-Api-Key, X-Gemini-Model',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// Fonts come from Google Fonts (index.html); html-to-image fetches that CSS/font
// when exporting PNGs, hence fonts.googleapis.com/fonts.gstatic.com in connect-src.
// Inline styles are required by React style props and @xyflow/react.
// Keep in sync with public/_headers (used when deployed as static Pages assets).
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

/** Return a copy of the response with the security headers applied. */
export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
