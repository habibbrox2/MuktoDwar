/**
 * Admin security regression tests.
 *
 * Every assertion here corresponds to a control documented in
 * `SECURITY_AUDIT.md`. The point of the file is that a guarantee cannot be
 * quietly removed without a failing test:
 *
 *  - no unauthenticated path returns an administrator or gateway token;
 *  - the two credential-disclosing endpoints of v1.1.4 stay gone;
 *  - the token exchange is rate limited and lockout-aware;
 *  - rotating the administrator token kills live sessions;
 *  - removing a provider key deletes exactly that secret;
 *  - the playground runs server-side and needs no gateway token.
 */

import { describe, expect, it } from 'vitest';
import type { ProviderConfig, ProviderKeyConfig } from '../src/config/schema.js';
import { createTestContext } from './helpers.js';

const GATEWAY_TOKEN = 'security-test-gateway-token';
const ADMIN_TOKEN = 'security-test-admin-token';

function key(id: string, secretId: string): ProviderKeyConfig {
  return { id, secretId, enabled: true, priority: 100, failureThreshold: 3, cooldownMs: 60_000 };
}

function provider(overrides: Partial<ProviderConfig> & { id: string }): ProviderConfig {
  const id = overrides.id;
  return {
    kind: 'groq',
    label: id,
    enabled: true,
    anonymous: false,
    priority: 100,
    baseUrl: `https://${id}.example.test/v1`,
    models: [{ id: 'model-a', free: true, verified: true }],
    keys: [key('key-1', `${id}-secret`)],
    ...overrides,
  };
}

/** Build an app with a gateway token, an admin token and one provider. */
async function buildApp(): Promise<Awaited<ReturnType<typeof createTestContext>>> {
  const ctx = await createTestContext();
  await ctx.configStore.update({
    version: 1,
    routing: { defaultModel: 'model-a' },
    providers: [provider({ id: 'p1' })],
  });
  await ctx.secrets.set('gw-token', 'gateway-token', GATEWAY_TOKEN);
  await ctx.secrets.set('admin-token', 'admin-token', ADMIN_TOKEN);
  await ctx.secrets.set('p1-secret', 'provider-key', 'key-for-p1-secret');
  return ctx;
}

const adminHeaders = { authorization: `Bearer ${ADMIN_TOKEN}` };

describe('admin security', () => {
  describe('credential disclosure', () => {
    it('has no unauthenticated route that returns the admin token', async () => {
      const ctx = await buildApp();
      const routes = ['/admin/default-token', '/admin/settings', '/admin/config', '/admin/status'];
      for (const url of routes) {
        const response = await ctx.app.app.inject({ method: 'GET', url });
        expect(response.statusCode, `GET ${url} must not answer without credentials`).not.toBe(200);
        expect(response.payload).not.toContain(ADMIN_TOKEN);
        expect(response.payload).not.toContain(GATEWAY_TOKEN);
      }
    });

    it('keeps the two v1.1.4 token endpoints removed', async () => {
      const ctx = await buildApp();
      for (const url of ['/admin/default-token', '/admin/gateway-token']) {
        const anonymous = await ctx.app.app.inject({ method: 'GET', url });
        expect(anonymous.statusCode, `${url} must not exist`).toBe(404);
        const authenticated = await ctx.app.app.inject({ method: 'GET', url, headers: adminHeaders });
        expect(authenticated.statusCode, `${url} must not exist even for an admin`).toBe(404);
        expect(anonymous.payload).not.toContain(ADMIN_TOKEN);
        expect(authenticated.payload).not.toContain(GATEWAY_TOKEN);
      }
    });

    it('reveals the gateway token only to an authenticated admin, uncached', async () => {
      const ctx = await buildApp();
      const anonymous = await ctx.app.app.inject({ method: 'GET', url: '/admin/tokens/gateway/reveal' });
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.payload).not.toContain(GATEWAY_TOKEN);

      const authenticated = await ctx.app.app.inject({
        method: 'GET',
        url: '/admin/tokens/gateway/reveal',
        headers: adminHeaders,
      });
      expect(authenticated.statusCode).toBe(200);
      expect(authenticated.headers['cache-control']).toBe('no-store');
    });

    it('never puts the admin token in a config or status payload', async () => {
      const ctx = await buildApp();
      for (const url of ['/admin/config', '/admin/status', '/admin/settings', '/admin/catalog']) {
        const response = await ctx.app.app.inject({ method: 'GET', url, headers: adminHeaders });
        expect(response.payload).not.toContain(ADMIN_TOKEN);
        expect(response.payload).not.toContain(GATEWAY_TOKEN);
        expect(response.payload).not.toContain('key-for-p1-secret');
      }
    });
  });

  describe('session exchange', () => {
    it('rejects a wrong token', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/session',
        headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
        payload: { token: 'not-the-token' },
      });
      expect(response.statusCode).toBe(401);
    });

    it('issues a cookie for the right token and then accepts it', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/session',
        headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
        payload: { token: ADMIN_TOKEN },
      });
      expect(response.statusCode).toBe(200);
      const cookie = response.cookies[0];
      expect(cookie?.name).toBe('lag_session');
      expect(cookie?.httpOnly).toBe(true);
      expect(cookie?.sameSite).toBe('Strict');

      const authenticated = await ctx.app.app.inject({
        method: 'GET',
        url: '/admin/config',
        cookies: { lag_session: cookie?.value ?? '' },
      });
      expect(authenticated.statusCode).toBe(200);
    });

    it('locks out repeated wrong tokens', async () => {
      const ctx = await buildApp();
      let sawLockout = false;
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const response = await ctx.app.app.inject({
          method: 'POST',
          url: '/admin/session',
          headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
          payload: { token: `guess-${attempt}` },
        });
        if (response.statusCode === 429) {
          sawLockout = true;
          expect(response.headers['retry-after']).toBeDefined();
          break;
        }
      }
      expect(sawLockout, 'the token exchange must lock out after repeated failures').toBe(true);
    });

    it('revokes live sessions when the admin token is rotated', async () => {
      const ctx = await buildApp();
      const login = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/session',
        headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' },
        payload: { token: ADMIN_TOKEN },
      });
      const sessionId = login.cookies[0]?.value ?? '';
      expect(sessionId).not.toBe('');

      const before = await ctx.app.app.inject({
        method: 'GET',
        url: '/admin/config',
        cookies: { lag_session: sessionId },
      });
      expect(before.statusCode).toBe(200);

      const rotate = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/tokens/admin/rotate',
        cookies: { lag_session: sessionId },
      });
      expect(rotate.statusCode).toBe(200);

      const after = await ctx.app.app.inject({
        method: 'GET',
        url: '/admin/config',
        cookies: { lag_session: sessionId },
      });
      expect(after.statusCode, 'a rotated admin token must invalidate existing sessions').toBe(401);
    });
  });

  describe('key lifecycle', () => {
    it('removes exactly one stored secret when a key is deleted', async () => {
      const ctx = await buildApp();
      const before = ctx.secrets.list().map((record) => record.id);
      expect(before).toContain('p1-secret');

      const response = await ctx.app.app.inject({
        method: 'DELETE',
        url: '/admin/providers/p1/keys/key-1',
        headers: adminHeaders,
      });
      expect(response.statusCode).toBe(200);

      const after = ctx.secrets.list().map((record) => record.id);
      expect(after).not.toContain('p1-secret');
      // The tokens are untouched.
      expect(after).toContain('gw-token');
      expect(after).toContain('admin-token');
    });

    it('refuses a model that is not marked free', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/providers/p1/models',
        headers: adminHeaders,
        payload: { id: 'paid-model', free: false, verified: false },
      });
      expect(response.statusCode).toBe(400);
      expect(response.payload).toContain('free');
    });
  });

  describe('playground proxy', () => {
    it('requires an admin session', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/playground/chat',
        payload: { model: 'model-a', messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(response.statusCode).toBe(401);
    });

    it('rejects an empty conversation', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'POST',
        url: '/admin/playground/chat',
        headers: adminHeaders,
        payload: { model: 'model-a', messages: [] },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('security headers', () => {
    it('serves the console with a strict content security policy', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({ method: 'GET', url: '/' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-security-policy']).toContain("default-src 'self'");
      expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
    });

    it('keeps the console free of inline script, inline handlers and remote assets', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({ method: 'GET', url: '/' });
      const html = response.body;

      // The CSP allows no inline script, so the page must not contain one.
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      // No third-party origin is loaded: fonts, icons and scripts are all
      // first-party. A `https://…` placeholder inside an input is not a load,
      // so the assertion is about loadable attributes.
      expect(html).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
      expect(html).not.toMatch(/@import\s+url\(\s*["']?https?:/i);
      // Three placeholders, never a credential.
      expect(html).not.toContain(GATEWAY_TOKEN);
    });

    it('serves the harness panel that sets up Claude Code and Codex', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({ method: 'GET', url: '/' });
      const html = response.body;

      // A panel is part of the HTML contract: id, heading, and the anchors the
      // console's renderer fills in.
      expect(html).toContain('id="panel-harnesses"');
      expect(html).toContain('aria-labelledby="tab-harnesses"');
      for (const id of ['hn-claude-ps', 'hn-claude-sh', 'hn-codex', 'hn-openai']) {
        expect(html, `${id} must exist as a copy target`).toContain(`id="${id}"`);
        expect(html).toContain(`data-copy="${id}"`);
      }
      // The snippets are generated, so no placeholder text is baked in as if it
      // were a real credential.
      expect(html).toContain('&lt;your-gateway-token&gt;');
    });

    it('accepts the Anthropic header for /v1 but not a wrong value', async () => {
      const ctx = await buildApp();
      const good = await ctx.app.app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { 'x-api-key': GATEWAY_TOKEN },
        payload: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
      });
      // No provider is configured, so routing fails — but authentication passed,
      // which is what this test is about.
      expect(good.statusCode).not.toBe(401);

      const bad = await ctx.app.app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { 'x-api-key': `${GATEWAY_TOKEN}-wrong` },
        payload: { model: 'claude-x', messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(bad.statusCode).toBe(401);
      expect(bad.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
    });

    it('rejects a non-loopback Host header before routing runs', async () => {
      const ctx = await buildApp();
      const response = await ctx.app.app.inject({
        method: 'GET',
        url: '/v1/models',
        headers: { host: 'evil.example.com', authorization: `Bearer ${GATEWAY_TOKEN}` },
      });
      expect(response.statusCode).toBe(421);
    });
  });
});
