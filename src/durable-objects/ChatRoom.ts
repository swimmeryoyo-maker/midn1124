import { DurableObject } from 'cloudflare:workers';
import { formatTwIso } from '../lib/time';
import { completeClose } from './wsClose';

export type ChatMessageType = 'text' | 'image';

export interface ChatMessageItem {
  id: number;
  sender: string;
  sender_role: 'admin' | 'user';
  content: string;
  message_type: ChatMessageType;
  created_at: string;
}

interface ConnectionState {
  username: string;
  role: 'admin' | 'user';
  windowStart: number;
  windowCount: number;
  expiresAt?: number;
}

export const TEAM_LOBBY_ROOM_NAME = 'team-lobby';
export const MAX_TEXT_MESSAGE_LENGTH = 2000;
export const MAX_IMAGE_DATA_URL_LENGTH = 450_000;

const SEND_RATE_LIMIT = 20;
const SEND_RATE_WINDOW_MS = 10_000;
const MIN_RECONNECT_INTERVAL_MS = 800;

/** Close code for an expired session socket; client refreshes/reconnects. */
export const TOKEN_EXPIRED_CLOSE_CODE = 4001;

/**
 * Shared Team ChatRoom Durable Object using Cloudflare's WebSocket Hibernation API
 * and embedded SQLite storage (modeled after UniBooks/server/src/durable-objects/ChatRoom.ts).
 */
export class ChatRoom extends DurableObject<Env> {
  private restRateLimits = new Map<string, { windowStart: number; windowCount: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // WebSocket Hibernation API keepalive:
    // Answered directly by the Cloudflare runtime WITHOUT waking a hibernating DO.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender TEXT NOT NULL,
        sender_role TEXT NOT NULL DEFAULT 'user',
        content TEXT NOT NULL,
        message_type TEXT NOT NULL DEFAULT 'text',
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `);

    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS reads (
        username TEXT PRIMARY KEY,
        last_read_id INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )
    `);
  }

  // ─── HTTP & WebSocket Upgrade (reached via internal DO stub fetch) ───────

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket Upgrade (Hibernation API)
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const username = (url.searchParams.get('username') || '').trim();
      const role: 'admin' | 'user' = url.searchParams.get('role') === 'admin' ? 'admin' : 'user';
      if (!username) {
        return new Response('Missing username', { status: 400 });
      }

      const lastConnectKey = `lastConnect:${username}`;
      const lastConnect = (await this.ctx.storage.get<number>(lastConnectKey)) || 0;
      if (Date.now() - lastConnect < MIN_RECONNECT_INTERVAL_MS) {
        return new Response('Too Many Requests: reconnecting too fast', { status: 429 });
      }
      await this.ctx.storage.put(lastConnectKey, Date.now());

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      // Hibernation-safe acceptance: all per-socket state lives on the attachment
      this.ctx.acceptWebSocket(server);
      const expSeconds = Number(url.searchParams.get('exp'));
      const state: ConnectionState = {
        username,
        role,
        windowStart: Date.now(),
        windowCount: 0,
        expiresAt: Number.isFinite(expSeconds) && expSeconds > 0 ? expSeconds * 1000 : undefined,
      };
      server.serializeAttachment(state);
      if (state.expiresAt !== undefined) {
        await this.scheduleExpiry(state.expiresAt);
      }

      // Notify everyone of updated online presence
      this.broadcastPresence();

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. GET /messages (paginated history)
    if (request.method === 'GET' && url.pathname.endsWith('/messages')) {
      return this.handleHistory(url);
    }

    // 3. POST /messages (REST fallback send; also broadcasts to hibernating/active WS)
    if (request.method === 'POST' && url.pathname.endsWith('/messages')) {
      const username = (url.searchParams.get('username') || '').trim();
      const role: 'admin' | 'user' = url.searchParams.get('role') === 'admin' ? 'admin' : 'user';
      if (!username) return Response.json({ ok: false, error: 'Missing username' }, { status: 400 });

      if (this.isRestRateLimited(username)) {
        return Response.json({ ok: false, error: '⚠️ 傳送速度過快，請稍候再試' }, { status: 429 });
      }

      let body: { content?: unknown; messageType?: unknown; clientId?: unknown } = {};
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return Response.json({ ok: false, error: '無效的 JSON 內容' }, { status: 400 });
      }

      const check = this.validateContent(body.content, body.messageType);
      if (!check.ok) {
        return Response.json({ ok: false, error: check.error }, { status: 400 });
      }

      const msg = this.storeAndBroadcast(
        username,
        role,
        check.content,
        check.messageType,
        typeof body.clientId === 'string' ? body.clientId : undefined
      );
      return Response.json({ ok: true, message: msg });
    }

    // 4. DELETE /messages/:id
    if (request.method === 'DELETE' && url.pathname.includes('/messages/')) {
      const username = (url.searchParams.get('username') || '').trim();
      const role: 'admin' | 'user' = url.searchParams.get('role') === 'admin' ? 'admin' : 'user';
      const idStr = url.pathname.split('/').pop() || '';
      const msgId = parseInt(idStr, 10);
      if (!Number.isFinite(msgId) || msgId <= 0) {
        return Response.json({ ok: false, error: '無效的訊息編號' }, { status: 400 });
      }
      const res = this.deleteMessage(msgId, username, role);
      if (!res.ok) {
        return Response.json({ ok: false, error: res.error }, { status: res.status });
      }
      return Response.json({ ok: true });
    }

    // 5. POST /read
    if (request.method === 'POST' && url.pathname.endsWith('/read')) {
      const username = (url.searchParams.get('username') || '').trim();
      if (!username) return Response.json({ ok: false, error: 'Missing username' }, { status: 400 });
      let lastReadId = 0;
      try {
        const body = (await request.json()) as { lastReadId?: unknown };
        if (typeof body.lastReadId === 'number' && Number.isFinite(body.lastReadId)) {
          lastReadId = body.lastReadId;
        }
      } catch {
        // empty body allowed
      }
      const marked = this.markRead(username, lastReadId);
      return Response.json({ ok: true, lastReadId: marked });
    }

    // 6. GET /unread
    if (request.method === 'GET' && url.pathname.endsWith('/unread')) {
      const username = (url.searchParams.get('username') || '').trim();
      if (!username) return Response.json({ ok: true, unreadCount: 0, onlineUsers: [] });
      return Response.json({
        ok: true,
        unreadCount: this.getUnreadCount(username),
        onlineUsers: this.getOnlineUsers(),
      });
    }

    // 7. POST /profile-updated (broadcast display name & avatar update to all active sockets)
    if (request.method === 'POST' && url.pathname.endsWith('/profile-updated')) {
      try {
        const body = (await request.json()) as {
          username?: string;
          displayName?: string;
          avatar?: string;
        };
        if (body.username) {
          this.broadcast({
            type: 'profile_updated',
            username: body.username,
            displayName: body.displayName || body.username,
            avatar: body.avatar || '',
          });
        }
      } catch {
        // ignore malformed payload
      }
      return Response.json({ ok: true });
    }

    return new Response('Not found', { status: 404 });
  }

  // ─── WebSocket Hibernation API Handlers ──────────────────────────────────

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const state = ws.deserializeAttachment() as ConnectionState | undefined;
    if (!state?.username || typeof message !== 'string') return;

    if (state.expiresAt !== undefined && Date.now() >= state.expiresAt) {
      try {
        ws.close(TOKEN_EXPIRED_CLOSE_CODE, 'Session expired');
      } catch {
        // already closing
      }
      return;
    }

    if (this.isSocketRateLimited(ws, state)) {
      this.sendSafe(ws, { type: 'error', message: '⚠️ 傳送速度過快，請稍候再試' });
      return;
    }

    try {
      const data = JSON.parse(message) as {
        type?: string;
        content?: unknown;
        message_type?: unknown;
        clientId?: unknown;
        id?: unknown;
        lastReadId?: unknown;
      };

      if (data.type === 'read') {
        const requested =
          typeof data.lastReadId === 'number' && Number.isFinite(data.lastReadId)
            ? data.lastReadId
            : 0;
        this.markRead(state.username, requested);
        return;
      }

      if (data.type === 'message') {
        const check = this.validateContent(data.content, data.message_type);
        if (!check.ok) {
          this.sendSafe(ws, {
            type: 'error',
            clientId: typeof data.clientId === 'string' ? data.clientId : undefined,
            message: check.error,
          });
          return;
        }
        const clientId = typeof data.clientId === 'string' ? data.clientId : undefined;
        this.storeAndBroadcast(state.username, state.role, check.content, check.messageType, clientId);
        return;
      }

      if (data.type === 'delete') {
        const msgId = Number(data.id);
        if (!Number.isFinite(msgId) || msgId <= 0) return;
        const res = this.deleteMessage(msgId, state.username, state.role);
        if (!res.ok) {
          this.sendSafe(ws, { type: 'error', message: res.error });
        }
      }
    } catch {
      this.sendSafe(ws, { type: 'error', message: '訊息格式錯誤' });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    completeClose(ws, code, reason);
    this.broadcastPresence(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    completeClose(ws, 1011, 'WebSocket error');
    this.broadcastPresence(ws);
  }

  async alarm(): Promise<void> {
    const next = this.liveSockets()
      .map((ws) => (ws.deserializeAttachment() as ConnectionState | undefined)?.expiresAt)
      .filter((t): t is number => typeof t === 'number')
      .sort((a, b) => a - b)[0];
    if (next !== undefined) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  // ─── Internal Helpers ────────────────────────────────────────────────────

  private async scheduleExpiry(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  private liveSockets(exclude?: WebSocket): WebSocket[] {
    const now = Date.now();
    const live: WebSocket[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const state = ws.deserializeAttachment() as ConnectionState | undefined;
      if (state?.expiresAt !== undefined && state.expiresAt <= now) {
        try {
          ws.close(TOKEN_EXPIRED_CLOSE_CODE, 'Session expired');
        } catch {
          // already closing
        }
      } else {
        live.push(ws);
      }
    }
    return live;
  }

  private getOnlineUsers(exclude?: WebSocket): string[] {
    const set = new Set<string>();
    for (const ws of this.liveSockets(exclude)) {
      const state = ws.deserializeAttachment() as ConnectionState | undefined;
      if (state?.username) set.add(state.username);
    }
    return Array.from(set);
  }

  private broadcast(payload: Record<string, unknown>, exclude?: WebSocket): void {
    const encoded = JSON.stringify(payload);
    for (const ws of this.liveSockets(exclude)) {
      try {
        ws.send(encoded);
      } catch {
        // socket closing
      }
    }
  }

  private broadcastPresence(exclude?: WebSocket): void {
    const onlineUsers = this.getOnlineUsers(exclude);
    this.broadcast({ type: 'presence', onlineUsers }, exclude);
  }

  private sendSafe(ws: WebSocket, payload: Record<string, unknown>): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket closing
    }
  }

  private isSocketRateLimited(ws: WebSocket, state: ConnectionState): boolean {
    const now = Date.now();
    if (now - state.windowStart > SEND_RATE_WINDOW_MS) {
      state.windowStart = now;
      state.windowCount = 1;
    } else {
      state.windowCount += 1;
    }
    ws.serializeAttachment(state);
    return state.windowCount > SEND_RATE_LIMIT;
  }

  private isRestRateLimited(username: string): boolean {
    const now = Date.now();
    const entry = this.restRateLimits.get(username);
    if (!entry || now - entry.windowStart > SEND_RATE_WINDOW_MS) {
      this.restRateLimits.set(username, { windowStart: now, windowCount: 1 });
      return false;
    }
    entry.windowCount += 1;
    return entry.windowCount > SEND_RATE_LIMIT;
  }

  private validateContent(
    rawContent: unknown,
    rawType: unknown
  ): { ok: true; content: string; messageType: ChatMessageType } | { ok: false; error: string } {
    const messageType: ChatMessageType = rawType === 'image' ? 'image' : 'text';
    if (typeof rawContent !== 'string') {
      return { ok: false, error: '⚠️ 訊息內容格式錯誤' };
    }
    if (messageType === 'text') {
      const trimmed = rawContent.trim();
      if (!trimmed) return { ok: false, error: '⚠️ 訊息內容不能為空' };
      if (trimmed.length > MAX_TEXT_MESSAGE_LENGTH) {
        return { ok: false, error: `⚠️ 訊息長度上限為 ${MAX_TEXT_MESSAGE_LENGTH} 字` };
      }
      return { ok: true, content: trimmed, messageType: 'text' };
    }
    if (!rawContent.startsWith('data:image/') || rawContent.length > MAX_IMAGE_DATA_URL_LENGTH) {
      return { ok: false, error: '⚠️ 圖片格式不支援或檔案過大' };
    }
    return { ok: true, content: rawContent, messageType: 'image' };
  }

  private storeAndBroadcast(
    sender: string,
    senderRole: 'admin' | 'user',
    content: string,
    messageType: ChatMessageType,
    clientId?: string
  ): ChatMessageItem {
    const createdAt = formatTwIso();
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (sender, sender_role, content, message_type, deleted, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
      sender,
      senderRole,
      content,
      messageType,
      createdAt
    );

    const idRow = [...this.ctx.storage.sql.exec('SELECT last_insert_rowid() AS id')][0];
    const id = Number(idRow?.id || 0);

    this.markRead(sender, id);

    const msg: ChatMessageItem = {
      id,
      sender,
      sender_role: senderRole,
      content,
      message_type: messageType,
      created_at: createdAt,
    };

    this.broadcast({ type: 'message', message: msg, clientId });
    return msg;
  }

  private deleteMessage(
    msgId: number,
    username: string,
    role: 'admin' | 'user'
  ): { ok: true } | { ok: false; status: number; error: string } {
    const row = [
      ...this.ctx.storage.sql.exec(
        'SELECT id, sender, deleted FROM messages WHERE id = ?',
        msgId
      ),
    ][0] as { id: number; sender: string; deleted: number } | undefined;

    if (!row || row.deleted) {
      return { ok: false, status: 404, error: '找不到此訊息' };
    }
    if (row.sender !== username && role !== 'admin') {
      return { ok: false, status: 403, error: '⛔ 僅能刪除自己發送的訊息' };
    }

    this.ctx.storage.sql.exec(
      "UPDATE messages SET deleted = 1, content = '' WHERE id = ?",
      msgId
    );
    this.broadcast({ type: 'deleted', id: msgId });
    return { ok: true };
  }

  private markRead(username: string, requestedLastId = 0): number {
    let targetId = requestedLastId;
    if (!targetId) {
      const row = [
        ...this.ctx.storage.sql.exec(
          'SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE deleted = 0'
        ),
      ][0];
      targetId = Number(row?.max_id || 0);
    }

    const now = formatTwIso();
    this.ctx.storage.sql.exec(
      `INSERT INTO reads (username, last_read_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(username) DO UPDATE SET
         last_read_id = MAX(reads.last_read_id, excluded.last_read_id),
         updated_at = excluded.updated_at`,
      username,
      targetId,
      now
    );
    return targetId;
  }

  private getUnreadCount(username: string): number {
    const readRow = [
      ...this.ctx.storage.sql.exec(
        'SELECT last_read_id FROM reads WHERE username = ?',
        username
      ),
    ][0];
    const lastReadId = Number(readRow?.last_read_id || 0);

    const countRow = [
      ...this.ctx.storage.sql.exec(
        'SELECT COUNT(*) AS cnt FROM messages WHERE deleted = 0 AND sender != ? AND id > ?',
        username,
        lastReadId
      ),
    ][0];
    return Number(countRow?.cnt || 0);
  }

  private handleHistory(url: URL): Response {
    const requestedLimit = parseInt(url.searchParams.get('limit') || '50', 10);
    const limit = Math.min(Math.max(Number.isFinite(requestedLimit) ? requestedLimit : 50, 1), 100);
    const beforeParam = url.searchParams.get('beforeId');
    const beforeId = beforeParam !== null ? parseInt(beforeParam, 10) : null;
    const hasBefore = beforeId !== null && Number.isFinite(beforeId);

    const probeLimit = limit + 1;
    const rows = [
      ...(hasBefore
        ? this.ctx.storage.sql.exec(
            `SELECT id, sender, sender_role, content, message_type, created_at
             FROM messages
             WHERE deleted = 0 AND id < ?
             ORDER BY id DESC
             LIMIT ?`,
            beforeId,
            probeLimit
          )
        : this.ctx.storage.sql.exec(
            `SELECT id, sender, sender_role, content, message_type, created_at
             FROM messages
             WHERE deleted = 0
             ORDER BY id DESC
             LIMIT ?`,
            probeLimit
          )),
    ];

    const hasMore = rows.length > limit;
    const messages: ChatMessageItem[] = rows
      .slice(0, limit)
      .reverse()
      .map((r) => ({
        id: Number(r.id),
        sender: String(r.sender),
        sender_role: r.sender_role === 'admin' ? 'admin' : 'user',
        content: String(r.content),
        message_type: r.message_type === 'image' ? 'image' : 'text',
        created_at: String(r.created_at),
      }));

    return Response.json({
      ok: true,
      messages,
      hasMore,
      onlineUsers: this.getOnlineUsers(),
    });
  }
}
