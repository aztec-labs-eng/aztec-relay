import { type HttpTransport, type HttpTransportConfig, http } from 'viem';

/**
 * A viem `http` transport whose errors show the URL as `<origin>/<redacted>`, so that an API key in the URL stays out
 * of the logs.
 */
export function redactedHttp(url: string, config?: HttpTransportConfig): HttpTransport {
  const transport = http(url, config);
  const { origin, href } = new URL(url);
  if (href === `${origin}/`) {
    return transport;
  }
  const secrets = [...new Set([url, href])].sort((a, b) => b.length - a.length);
  const redacted = `${origin}/<redacted>`;
  return params => {
    const inner = transport(params);
    const request: typeof inner.request = async (args, options) => {
      try {
        return await inner.request(args, options);
      } catch (err) {
        redactErrorChain(err, secrets, redacted);
        throw err;
      }
    };
    return { ...inner, request };
  };
}

function redactErrorChain(err: unknown, secrets: string[], redacted: string): void {
  const redact = (text: string) => secrets.reduce((acc, secret) => acc.replaceAll(secret, redacted), text);
  const seen = new Set<unknown>();
  for (let current = err; current instanceof Error && !seen.has(current); current = current.cause) {
    seen.add(current);
    const fields = current as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.getOwnPropertyNames(current), 'message', 'stack'])) {
      const value = fields[key];
      if (typeof value === 'string') {
        fields[key] = redact(value);
      } else if (Array.isArray(value)) {
        fields[key] = value.map(item => (typeof item === 'string' ? redact(item) : item));
      }
    }
  }
}
