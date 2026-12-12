import { config } from './config.js';

const ERROR_WINDOW_MS = 60_000;

/**
 * Posts a playback error, or edits the previous one while they keep coming, so
 * a broken playlist leaves one message behind instead of one per track.
 */
export async function showError(player, payload) {
  const channel = player.textChannel;
  if (!channel) return;

  const previous = player.errorMessage;
  const entry = { channelId: channel.id, at: Date.now(), message: null };
  player.errorMessage = entry;

  // Kept as a promise, so an error arriving while the first is still being
  // sent waits for that message instead of posting a second one.
  const reusable = previous?.channelId === channel.id
    && entry.at - previous.at < ERROR_WINDOW_MS;
  entry.message = (async () => {
    const existing = reusable ? await previous.message : null;
    const edited = await existing?.edit(payload).catch(() => null);
    return edited ?? channel.send(payload).catch(() => null);
  })();
  await entry.message;
}

/**
 * Keeps one message per guild showing what is playing, editing it on every
 * track change rather than pushing a fresh message into the channel each time.
 * Falls back to a new message when there is nothing to edit: no message yet,
 * it was deleted, or the last play command came from a different channel.
 */
export function showNowPlaying(player, payload) {
  // One at a time, or two quick track changes could each post a message and
  // leave one behind. Only the latest matters, so anything overtaken is dropped.
  player.nowPlayingPayload = payload;
  player.nowPlayingUpdate = player.nowPlayingUpdate
    .then(() => (player.nowPlayingPayload === payload ? update(player, payload) : null))
    .catch((error) => console.error('Could not update the now playing message:', error));
  return player.nowPlayingUpdate;
}

async function update(player, payload) {
  if (player.destroyed) return;
  const channel = player.textChannel;
  if (!channel) return;

  const existing = player.nowPlayingMessage;
  const buried = player.messagesSinceNowPlaying >= config.repostAfter;

  if (existing && existing.channelId === channel.id && !buried) {
    try {
      await existing.edit(payload);
      return;
    } catch {
      player.nowPlayingMessage = null;
    }
  }

  const replaced = player.nowPlayingMessage;
  player.nowPlayingMessage = await channel.send(payload).catch(() => null);
  player.messagesSinceNowPlaying = 0;

  // Only once the new one is up, so a failed send does not leave the guild
  // with no controls at all.
  if (replaced && player.nowPlayingMessage) await replaced.delete().catch(() => {});
}
