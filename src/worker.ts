import type { SSRManifest } from 'astro';
import { App } from 'astro/app';
import { handle } from '@astrojs/cloudflare/handler';
import { ChatRoom, TEAM_LOBBY_ROOM_NAME } from './durable-objects/ChatRoom';
import { verifySessionToken } from './lib/auth';

const SESSION_COOKIE = 'stagesync_session';

const FORWARDED_WS_HEADERS = [
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];

function readCookie(cookieHeader: string | null, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

async function handleChatWebSocket(request: Request, env: Env): Promise<Response> {
  // Same-origin guard for WebSocket upgrades (mirrors UniBooks routes/chat.ts)
  const origin = request.headers.get('Origin');
  const site = request.headers.get('Sec-Fetch-Site');
  const reqOrigin = new URL(request.url).origin;
  if (
    (origin && origin !== reqOrigin) ||
    (site && site !== 'same-origin' && site !== 'none')
  ) {
    return new Response('Forbidden: Cross-site request', { status: 403 });
  }

  const token = readCookie(request.headers.get('Cookie'), SESSION_COOKIE);
  const session = await verifySessionToken(token, env.SESSION_SECRET);
  if (!session) {
    return new Response('Unauthorized: Not signed in', { status: 401 });
  }

  // Forward only trusted session-derived parameters and WebSocket handshake headers to the DO
  const doUrl = new URL('https://chat.internal/ws');
  doUrl.searchParams.set('username', session.username);
  doUrl.searchParams.set('role', session.role);
  doUrl.searchParams.set('exp', String(session.exp));

  const headers = new Headers();
  for (const h of FORWARDED_WS_HEADERS) {
    const val = request.headers.get(h);
    if (val !== null) headers.set(h, val);
  }

  const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(TEAM_LOBBY_ROOM_NAME));
  return stub.fetch(new Request(doUrl.toString(), { method: 'GET', headers }));
}

export function createExports(manifest: SSRManifest) {
  const app = new App(manifest);
  return {
    default: {
      async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        if (
          url.pathname === '/api/chat/ws' &&
          request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
        ) {
          return handleChatWebSocket(request, env);
        }
        return handle(
          manifest,
          app,
          request as unknown as Parameters<typeof handle>[2],
          env as unknown as Parameters<typeof handle>[3],
          ctx as unknown as Parameters<typeof handle>[4]
        );
      },
    } satisfies ExportedHandler<Env>,
    ChatRoom,
  };
}

export { ChatRoom };
