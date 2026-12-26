import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossSiteWrite, localDevOrigin } from './origin.ts';
import { CONTENT_SECURITY_POLICY } from '../../../shared/csp.ts';

const host = 'vnedge.example.test';

test('a write from the dashboard own origin, or with no Origin, is not cross-site', () => {
  assert.equal(crossSiteWrite('POST', `https://${host}`, host), false);
  assert.equal(crossSiteWrite('POST', `https://${host.toUpperCase()}`, host), false);
  assert.equal(crossSiteWrite('DELETE', undefined, host), false, 'curl and server-side clients send none');
  assert.equal(crossSiteWrite('POST', 'http://localhost:5173', 'localhost:8787'), false, 'the dev proxy');
});

test('a write from another site is refused, whatever it claims', () => {
  assert.equal(crossSiteWrite('POST', 'https://evil.example', host), true);
  assert.equal(crossSiteWrite('PUT', `https://${host}.evil.example`, host), true);
  assert.equal(
    crossSiteWrite('DELETE', `https://${host}:8443`, host),
    true,
    'another port is another origin',
  );
  assert.equal(crossSiteWrite('POST', 'null', host), true, 'a sandboxed or opaque origin');
  assert.equal(crossSiteWrite('POST', `https://${host}`, undefined), true, 'no Host to compare with');
});

test('reads are never refused by the origin check', () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS', undefined])
    assert.equal(crossSiteWrite(method, 'https://evil.example', host), false);
});

test('only loopback counts as a development origin', () => {
  assert.ok(localDevOrigin('http://localhost:5173'));
  assert.ok(localDevOrigin('http://127.0.0.1:4173'));
  assert.ok(!localDevOrigin('http://localhost.evil.example'));
  assert.ok(!localDevOrigin('https://vnedge.example.test'));
});

test('the policy allows no inline or third-party script, no outside host and no framing', () => {
  // Evaluation stays allowed for the in-browser Pine runtime; inline script does not.
  assert.match(CONTENT_SECURITY_POLICY, /(^|; )script-src 'self' 'unsafe-eval'(;|$)/);
  assert.match(CONTENT_SECURITY_POLICY, /(^|; )font-src 'self'(;|$)/);
  assert.match(CONTENT_SECURITY_POLICY, /frame-ancestors 'none'/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(CONTENT_SECURITY_POLICY));
  assert.ok(!/https?:/.test(CONTENT_SECURITY_POLICY), 'nothing loads from another host');
});
