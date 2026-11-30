// Updating the original reply is idempotent, so delivery can be retried.
export async function deliverDiscordReply(applicationId, token, content, {
  send = fetch, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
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
      const retryAfter = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      if (attempt === 2 || (response.status !== 429 && response.status < 500)) return response.status;
      if (response.status === 429 && retryAfter > 0) {
        delay = retryAfter * 1000;
        if (delay > 2000) return response.status;
      }
    } catch (error) {
      if (attempt === 2) throw error;
    }
    await wait(delay);
  }
}
