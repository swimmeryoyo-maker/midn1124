/// <reference path="../.astro/types.d.ts" />

type Runtime = import('@astrojs/cloudflare').Runtime<Env>;

declare namespace App {
  interface Locals extends Runtime {}
}

interface Env {
  DB: D1Database;
  CHAT_ROOM: DurableObjectNamespace<import('./durable-objects/ChatRoom').ChatRoom>;
  ASSETS: Fetcher;
  APP_NAME?: string;
  SESSION_SECRET?: string;
}
