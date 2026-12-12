import { SlashCommandBuilder } from 'discord.js';
import { getOrCreatePlayer } from '../player.js';
import { resolveQuery, search } from '../youtube.js';
import { requireVoiceChannel } from '../guards.js';
import { baseEmbed, formatDuration, totalDuration, trackEmbed } from '../format.js';
import { playerComponents } from '../components.js';

export const data = new SlashCommandBuilder()
  .setName('play')
  .setDescription('Play a link or search by name')
  .addStringOption((option) => option
    .setName('query')
    .setDescription('YouTube, SoundCloud or Spotify link, or search terms. Prefix with sc: to search SoundCloud')
    .setRequired(true)
    .setAutocomplete(true));

export const aliases = ['p'];
export const usage = 'play <link or search terms>';

// Discord asks again on every keystroke, and each search is a yt-dlp process of
// its own, so only the last one standing gets to run.
const TYPING_PAUSE_MS = 400;
const latestTyping = new Map();

export async function autocomplete(interaction) {
  const value = interaction.options.getFocused();
  if (!value || value.length < 3 || /^https?:\/\//i.test(value)) {
    await interaction.respond([]);
    return;
  }

  const userId = interaction.user.id;
  latestTyping.set(userId, interaction.id);
  await new Promise((resolve) => { setTimeout(resolve, TYPING_PAUSE_MS); });
  if (latestTyping.get(userId) !== interaction.id) {
    await interaction.respond([]);
    return;
  }
  latestTyping.delete(userId);

  try {
    const results = await search(value, 5, null);
    await interaction.respond(results.map((track) => ({
      name: `${track.title} (${formatDuration(track.duration)})`.slice(0, 100),
      value: track.url.slice(0, 100),
    })));
  } catch {
    await interaction.respond([]);
  }
}

export async function execute(ctx) {
  const voiceChannel = requireVoiceChannel(ctx);
  const query = ctx.getString('query', true);

  await ctx.defer();

  const result = await resolveQuery(query, `<@${ctx.user.id}>`);
  const player = getOrCreatePlayer(ctx.guild);
  player.textChannel = ctx.channel;

  await player.connect(voiceChannel);

  const wasIdle = !player.current;
  const added = player.enqueue(result.tracks);
  if (added === 0) throw new Error('The queue is full.');

  // A single track reply already reads "Now playing", so the announcement
  // would repeat it. A playlist reply names the playlist rather than the
  // track, so the announcement is left to post, and it carries the controls.
  const single = result.source !== 'playlist';
  if (wasIdle && single) player.suppressAnnounce = result.tracks[0];

  await player.start();

  if (result.source === 'playlist') {
    const note = result.truncated
      ? `\n\nSpotify only showed the first ${result.tracks.length} tracks, so anything after that is missing.`
      : '';
    const embed = baseEmbed(
      'Playlist queued',
      `**${result.playlistTitle}**\n${added} track(s), ${formatDuration(totalDuration(result.tracks.slice(0, added)))} total${note}`,
    );
    await ctx.reply({ embeds: [embed] });
    return;
  }

  const track = result.tracks[0];

  // The search for a Spotify track runs inside start, so by now it may have
  // failed, or been skipped by someone.
  if (wasIdle && player.current !== track) {
    player.suppressAnnounce = null;
    const text = track.error ? `Could not play **${track.title}**.` : `Skipped **${track.title}**.`;
    await ctx.reply({ embeds: [baseEmbed(null, text)] });
    return;
  }

  const title = wasIdle ? 'Now playing' : `Queued at position ${player.queue.length}`;
  await ctx.reply({
    embeds: [trackEmbed(title, track)],
    components: wasIdle ? playerComponents(player) : [],
  });

  // This reply is the now playing message, so the next track edits it rather
  // than posting a second one underneath.
  if (wasIdle) {
    player.nowPlayingMessage = await ctx.sentMessage();
    // It sits at the bottom of the channel, so chat from before does not bury it.
    player.messagesSinceNowPlaying = 0;
  }
}
