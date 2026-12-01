import { DurableObject } from 'cloudflare:workers';
import { handleDiscord, sendToBattleOrigin } from './discord.js';
import { publicStandings } from './discord-hills.js';

import { deliverDiscordReply } from '../src/engine/discord-reply.js';
import { isSnowflake } from '../src/engine/discord-verify.js';

// One alarm per interaction. The token and result expire together.
export class DiscordReply extends DurableObject {
  async schedule(reply) {
    await this.ctx.storage.transaction(async txn => {
      await txn.put('reply', reply);
      await txn.setAlarm(reply.retryAt);
    });
  }

  async alarm() {
    const reply = await this.ctx.storage.get('reply');
    if (!reply) return;
    let status;
    if (Date.now() < reply.expiresAt) {
      status = await deliverDiscordReply(this.env.DISCORD_APPLICATION_ID, reply.token, reply.content, {
        expiresAt: reply.expiresAt, defer: next => this.schedule(next),
      }).catch(() => 503);
      if (status === 202) return;
      if (status >= 500 && Date.now() + 5000 < reply.expiresAt) {
        await this.ctx.storage.setAlarm(Date.now() + 5000);
        return;
      }
    }
    await this.ctx.storage.delete('reply');
    console.info({ event: 'delayed_discord_reply', status: status ?? 'expired' });
  }
}

// The container can hand a rate-limited result back to the Worker before sleeping.
async function scheduleContainerReply(request, env) {
  if (request.method !== 'POST' || !env.DISCORD_HILL_SECRET ||
      request.headers.get('Authorization') !== 'Bearer ' + env.DISCORD_HILL_SECRET) {
    return new Response('Unauthorized', { status: 401 });
  }
  const { id, token, content, retryAt, expiresAt } = await request.json();
  const now = Date.now();
  if (!isSnowflake(id) || typeof token !== 'string' || !token || token.length > 1024 ||
      typeof content !== 'string' || content.length > 2000 || !Number.isSafeInteger(retryAt) ||
      !Number.isSafeInteger(expiresAt) || retryAt >= expiresAt || expiresAt <= now || expiresAt > now + 15 * 60_000) {
    return new Response('Invalid reply', { status: 400 });
  }
  await env.DISCORD_REPLIES.getByName(id).schedule({ token, content, retryAt, expiresAt });
  return new Response(null, { status: 202 });
}

const PORT = 8788;
const IDLE_MS = 60000;

export class BattleContainer extends DurableObject {
  async fetch(request) {
    const container = this.ctx.container;
    const hill = new URL(request.url).pathname === '/internal/hill-match';
    const requestId = request.headers.get('x-zorewars-request-id');
    const started = performance.now();
    const coldStart = !container.running;
    if (!container.running) {
      container.start({
        enableInternet: true,
        env: {
          DISCORD_APPLICATION_ID: this.env.DISCORD_APPLICATION_ID,
          DISCORD_GUILD_ID: this.env.DISCORD_GUILD_ID,
          DISCORD_PUBLIC_KEY: this.env.DISCORD_PUBLIC_KEY,
          DISCORD_REPLY_RELAY: 'https://battle.zorewar.app/internal/discord-reply',
          DISCORD_HILL_SECRET: this.env.DISCORD_HILL_SECRET ?? '',
        },
      });
    }
    await container.setInactivityTimeout(IDLE_MS);
    const port = container.getTcpPort(PORT);
    const deadline = Date.now() + (hill ? 7000 : 12000);
    while (Date.now() < deadline) {
      try {
        const health = await port.fetch('http://container/health', { signal: AbortSignal.timeout(1000) });
        if (health.ok) {
          console.info({ event: 'arena_ready', requestId, coldStart, durationMs: Math.round(performance.now() - started) });
          return port.fetch(new Request(request, { signal: AbortSignal.timeout(hill ? 19000 : 3000) }));
        }
      } catch {
        // The container can be running before Node starts listening.
      }
      await scheduler.wait(200);
    }
    console.warn({ event: 'arena_start_timeout', requestId, coldStart, durationMs: Math.round(performance.now() - started) });
    return new Response('Arena is starting', { status: 503 });
  }
}

export default {
  async fetch(request, env, ctx) {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/internal/discord-reply') return scheduleContainerReply(request, env);
    if (pathname.startsWith('/ladder/')) {
      const started = performance.now();
      // The page's Cache-Control (30 s) decides how long this copy is served.
      const cache = request.method === 'GET' ? caches.default : null;
      const cached = await cache?.match(request);
      if (cached) return cached;
      const response = await publicStandings(request, env.HILLS_DB)
        .catch((error) => {
          // Say why in the log (an uninitialised database, for one).
          console.error({ event: 'ladder_view_failed', reason: String(error?.message ?? error) });
          return new Response('Hill storage is unavailable', { status: 503 });
        });
      const hill = pathname === '/ladder/nano' ? 'nano' : pathname === '/ladder/tiny' ? 'tiny' : undefined;
      if (hill) console.info({ event: 'ladder_view', hill, status: response.status, durationMs: Math.round(performance.now() - started) });
      if (cache && response.status === 200) ctx.waitUntil(cache.put(request, response.clone()));
      return response;
    }
    return handleDiscord(request, env, ctx, forwarded => sendToBattleOrigin(forwarded, env));
  },
};
