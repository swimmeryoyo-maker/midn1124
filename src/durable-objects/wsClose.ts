// Answers a client's close frame from a Durable Object's webSocketClose
// (referenced from UniBooks/server/src/durable-objects/wsClose.ts).
// 1005 and 1006 are reserved status codes that cannot be sent in a close frame,
// so they are answered with 1000.
export function completeClose(ws: WebSocket, code: number, reason: string): void {
  const sendable = code === 1005 || code === 1006 || code < 1000 ? 1000 : code;
  try {
    ws.close(sendable, reason);
  } catch {
    // Socket already closed
  }
}
