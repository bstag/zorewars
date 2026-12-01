// Updating the original reply is idempotent, so delivery can be retried.
export async function deliverDiscordReply(applicationId, token, content, {
  send = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  defer, expiresAt = Date.now() + 14 * 60_000,
} = {}) {
  const url = `https://discord.com/api/v10/webhooks/${applicationId}/${encodeURIComponent(token)}/messages/@original`;
  const body = JSON.stringify({ content, allowed_mentions: { parse: [] } });
  for (let attempt = 0; ; attempt++) {
    let delay = 250 * (attempt + 1);
    try {
      const response = await send(url, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body,
        signal: AbortSignal.timeout(3500),
      });
      let retryAfter = Number(response.headers.get('retry-after'));
      if (response.status === 429 && !(retryAfter > 0)) {
        retryAfter = Number((await response.json().catch(() => null))?.retry_after);
      } else await response.body?.cancel();
      if (response.status !== 429 && (attempt >= 2 || response.status < 500)) return response.status;
      if (response.status === 429) {
        delay = retryAfter > 0 ? Math.ceil(retryAfter * 1000) : Math.max(1000, delay);
        const retryAt = Date.now() + delay;
        if (retryAt >= expiresAt) return 429;
        if (defer) {
          await defer({ token, content, retryAt, expiresAt });
          return 202;
        }
      }
    } catch (error) {
      if (attempt >= 2) throw error;
    }
    await wait(delay);
  }
}
