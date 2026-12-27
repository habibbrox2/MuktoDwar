/**
 * Outbound URL policy tests.
 *
 * The gateway is an HTTP client whose destination comes from configuration
 * and from an admin form. These tests pin the SSRF boundary: metadata and
 * link-local addresses are always refused, private ranges only for a
 * self-hosted provider, and a public endpoint must use https.
 */

import { describe, expect, it } from 'vitest';
import {
  assertSafeOutboundUrl,
  isSafeOutboundUrl,
  LOCAL_PROVIDER_POLICY,
  PUBLIC_ONLY_POLICY,
  SELF_HOSTED_POLICY,
  UnsafeUrlError,
} from '../src/security/safe-url.js';

describe('outbound URL policy', () => {
  it('accepts a public https endpoint', () => {
    const url = assertSafeOutboundUrl('https://api.groq.com/openai/v1/', PUBLIC_ONLY_POLICY);
    expect(url.hostname).toBe('api.groq.com');
    expect(isSafeOutboundUrl('https://generativelanguage.googleapis.com/v1beta/openai/', PUBLIC_ONLY_POLICY)).toBe(true);
  });

  it('refuses every cloud metadata address, whatever the policy', () => {
    const hostile = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fe80::1]/',
      'http://instance-data/latest',
    ];
    for (const candidate of hostile) {
      expect(() => assertSafeOutboundUrl(candidate, SELF_HOSTED_POLICY)).toThrow(UnsafeUrlError);
    }
  });

  it('refuses a non-HTTP scheme', () => {
    for (const candidate of ['file:///etc/passwd', 'ftp://example.com/x', 'gopher://example.com']) {
      expect(() => assertSafeOutboundUrl(candidate, PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
    }
  });

  it('refuses credentials embedded in the URL', () => {
    expect(() => assertSafeOutboundUrl('https://user:pass@api.example.com/v1', PUBLIC_ONLY_POLICY)).toThrow(
      UnsafeUrlError,
    );
  });

  it('refuses a fragment, which never reaches a server anyway', () => {
    expect(() => assertSafeOutboundUrl('https://api.example.com/v1#frag', PUBLIC_ONLY_POLICY)).toThrow(
      UnsafeUrlError,
    );
  });

  it('refuses loopback for a hosted provider but allows it for a local one', () => {
    expect(() => assertSafeOutboundUrl('http://127.0.0.1:11434/v1', PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
    expect(assertSafeOutboundUrl('http://127.0.0.1:11434/v1', LOCAL_PROVIDER_POLICY).hostname).toBe('127.0.0.1');
    expect(assertSafeOutboundUrl('http://localhost:1234/v1', LOCAL_PROVIDER_POLICY).hostname).toBe('localhost');
  });

  it('refuses private ranges unless the provider is self-hosted', () => {
    for (const candidate of [
      'http://10.0.0.5/v1',
      'http://172.16.4.4/v1',
      'http://192.168.1.20/v1',
      'http://100.64.0.1/v1',
      'http://ollama.internal/v1',
    ]) {
      expect(() => assertSafeOutboundUrl(candidate, PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
      expect(() => assertSafeOutboundUrl(candidate, LOCAL_PROVIDER_POLICY)).toThrow(UnsafeUrlError);
      expect(isSafeOutboundUrl(candidate, SELF_HOSTED_POLICY)).toBe(true);
    }
  });

  it('refuses cleartext to a public host, which would expose the key', () => {
    expect(() => assertSafeOutboundUrl('http://api.example.com/v1', PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
    // Cleartext to loopback is the documented shape of a local provider.
    expect(isSafeOutboundUrl('http://127.0.0.1:11434/v1', LOCAL_PROVIDER_POLICY)).toBe(true);
  });

  it('refuses an unspecified address', () => {
    expect(() => assertSafeOutboundUrl('http://0.0.0.0:8787/v1', SELF_HOSTED_POLICY)).toThrow(UnsafeUrlError);
    expect(() => assertSafeOutboundUrl('http://[::]:8787/v1', SELF_HOSTED_POLICY)).toThrow(UnsafeUrlError);
  });

  it('refuses a URL that is not absolute or is absurdly long', () => {
    expect(() => assertSafeOutboundUrl('/v1/chat', PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
    const long = `https://example.com/${'a'.repeat(4000)}`;
    expect(() => assertSafeOutboundUrl(long, PUBLIC_ONLY_POLICY)).toThrow(UnsafeUrlError);
  });
});
