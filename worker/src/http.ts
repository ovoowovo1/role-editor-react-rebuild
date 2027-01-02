export interface CorsEnv {
  ALLOWED_ORIGINS?: string;
}

export type CorsHeaders = Record<string, string>;

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://role-editor-react-rebuild.ovoowovo.workers.dev',
  'https://twilightwarscloudflarereact.pages.dev',
  'https://twilightwars.ovoowovo.com'
];

export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

export function getAllowedOrigins(env: CorsEnv): string[] {
  return (env.ALLOWED_ORIGINS ?? DEFAULT_ALLOWED_ORIGINS.join(','))
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
}

export function getCorsHeaders(request: Request, env: CorsEnv): CorsHeaders | null {
  const origin = request.headers.get('Origin');
  if (!origin || !getAllowedOrigins(env).includes(origin)) return null;

  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin'
  };
}

export function jsonResponseWithCors(corsHeaders: CorsHeaders | null, body: unknown, init: ResponseInit = {}): Response {
  return Response.json(body, {
    ...init,
    headers: {
      ...SECURITY_HEADERS,
      ...(corsHeaders ?? {}),
      ...init.headers
    }
  });
}

export function getClientIpKey(request: Request, fallback = 'unknown'): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  if (xff) return xff;
  return fallback;
}

export function jsonResponse(request: Request, env: CorsEnv, body: unknown, init: ResponseInit = {}): Response {
  return jsonResponseWithCors(getCorsHeaders(request, env), body, init);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type ReadJsonObjectResult = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export async function readJsonObject(request: Request, options: { allowEmpty?: boolean } = {}): Promise<ReadJsonObjectResult> {
  try {
    let parsed: unknown;
    if (options.allowEmpty) {
      const text = await request.text();
      if (!text.trim()) return { ok: true, value: {} };
      parsed = JSON.parse(text);
    } else {
      parsed = await request.json();
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'Request body must be a JSON object' };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: 'Invalid JSON body' };
  }
}
