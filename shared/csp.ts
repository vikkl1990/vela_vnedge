/**
 * The dashboard's content security policy. One definition: the API server sends it, and the browser
 * tests run a production build under it (see dashboard/vite.config.ts and playwright.config.ts).
 *
 * - Scripts and fonts come only from the dashboard's own origin. No inline script and no script from
 *   another host can run.
 * - 'unsafe-eval' is required: the chart runs scanner studies in the browser by compiling Pine to
 *   JavaScript and evaluating it. Without it every study on the Vela chart fails (proved by the
 *   browser suite against the production build).
 * - Styles allow inline because React sets `style` attributes for sizes and positions.
 * - Images also allow data: and blob: (chart exports, generated icons); workers allow blob:.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
