import { EventEmitter } from 'node:events';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { config } from './config.js';
import { createTrackStream, findSong, hydrateTrack } from './youtube.js';
import { getGuildSetting, setGuildSetting } from './store.js';

export const LoopMode = {
  Off: 'off',
  Track: 'track',
  Queue: 'queue',
};

// One dead video in a playlist is normal. This many in a row means something
// is broken, and working through the rest would only repeat the same error.
const MAX_FAILURES_IN_A_ROW = 5;

// A track that got this far proves playback works, even if it broke off later.
const PROOF_OF_PLAYBACK_MS = 30_000;

// Errors that tend to be gone a moment later, so worth another try.
const MAX_RETRIES = 2;
const PASSING_ERROR_RE = /HTTP Error (?:403|5\d\d)|timed out|connection reset|format is not available/i;

// How long a download may stall before the track counts as over, in 20 ms
// frames. The library's own limit is a tenth of a second, which turns any hiccup
// in the network into the end of the song.
const MAX_MISSED_FRAMES = 250;

const players = new Map();

/** Emits "create" with a fresh GuildPlayer so the bot can hook up listeners. */
export const playerEvents = new EventEmitter();

export class GuildPlayer extends EventEmitter {
  constructor(guild) {
    super();
    this.guild = guild;
    this.queue = [];
    // Tracks that already finished, newest last, so the previous button has
    // something to go back to.
    this.history = [];
    this.current = null;
    this.loop = LoopMode.Off;
    // Whatever this server last set, so leaving the channel or restarting the
    // bot does not quietly hand everyone the default level again.
    this.volume = getGuildSetting(guild.id, 'volume') ?? config.defaultVolume;
    this.textChannel = null;
    // The one message that shows what is playing, edited rather than reposted.
    this.nowPlayingMessage = null;
    this.nowPlayingPayload = null;
    this.nowPlayingUpdate = Promise.resolve();
    // Chat that arrived since, so the controls can be moved back into view
    // once they have scrolled away.
    this.messagesSinceNowPlaying = 0;
    this.voiceChannelId = null;
    this.connection = null;
    this.activeStream = null;
    this.startedAt = 0;
    this.pausedAt = 0;
    this.destroyed = false;
    this.leaveTimer = null;
    this.skipping = false;
    this.starting = false;
    this.volumeRamp = null;
    this.goingBack = false;
    this.failuresInARow = 0;
    this.streamError = null;
    this.retries = 0;
    this.preparing = false;
    // The last error posted, edited while more follow rather than repeated.
    this.errorMessage = null;
    // The track /play is about to announce in its own reply, so that it is not
    // announced twice.
    this.suppressAnnounce = null;
    // Whether everyone else has left the voice channel.
    this.alone = false;

    this.audioPlayer = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
        maxMissedFrames: MAX_MISSED_FRAMES,
      },
    });

    // Only noted here: the library always goes idle right after, and advancing
    // in both places would drop the track after this one as well.
    this.audioPlayer.on('error', (error) => { this.streamError = error; });

    this.audioPlayer.on(AudioPlayerStatus.Idle, (oldState) => {
      if (oldState.status === AudioPlayerStatus.Idle) return;

      const playedMs = oldState.resource.playbackDuration;
      const error = this.takeStreamError(playedMs);
      if (playedMs >= PROOF_OF_PLAYBACK_MS || !error) this.failuresInARow = 0;

      if (error && playedMs === 0 && this.retries < MAX_RETRIES
        && PASSING_ERROR_RE.test(error.message)) {
        this.retries += 1;
        this.queue.unshift(this.current);
        this.advance({ requeue: false });
        return;
      }
      this.retries = 0;

      const gaveUp = error ? this.reportFailure(error, this.current) : false;
      // Looping a track that never made a sound would retry it forever.
      this.advance({ requeue: !gaveUp && !(error && playedMs === 0) });
    });
  }

  /**
   * Why the track that just ended broke, or null when it ended normally. A
   * failed download looks just like a short track, so it has to be told apart
   * here or it gets skipped without a word.
   */
  takeStreamError(playedMs) {
    const error = this.streamError;
    this.streamError = null;
    if (this.destroyed || this.skipping || !this.current) return null;
    if (error) return error;

    const reason = this.activeStream?.getError()
      ?? (playedMs === 0 ? 'no audio came back.' : null);
    return reason ? new Error(reason) : null;
  }

  /** Announces a failed track. Returns true once it has given up on the queue. */
  reportFailure(error, track) {
    this.failuresInARow += 1;
    if (track) track.error = error;
    const gaveUp = this.failuresInARow >= MAX_FAILURES_IN_A_ROW;
    const dropped = gaveUp ? this.clearQueue() : 0;
    this.emit('error', error, track, { gaveUp, dropped, failures: this.failuresInARow });
    return gaveUp;
  }

  get playing() {
    return this.audioPlayer.state.status === AudioPlayerStatus.Playing;
  }

  get paused() {
    return this.audioPlayer.state.status === AudioPlayerStatus.Paused
      || this.audioPlayer.state.status === AudioPlayerStatus.AutoPaused;
  }

  /** Milliseconds elapsed in the current track. */
  get elapsed() {
    const resource = this.audioPlayer.state.resource;
    return resource ? resource.playbackDuration : 0;
  }

  async connect(voiceChannel) {
    this.clearLeaveTimer();

    if (this.connection && this.voiceChannelId === voiceChannel.id
      && this.connection.state.status === VoiceConnectionStatus.Ready) {
      return this.connection;
    }

    // For a guild that already has a connection this rejoins it on the new
    // channel and hands back the same instance, so playback survives a move.
    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: voiceChannel.guild.id,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    if (connection !== this.connection) {
      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        try {
          // Either a move to another channel or a real drop. Give the library
          // a moment to resume before tearing the player down.
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          this.destroy();
        }
      });

      // Without a listener a voice socket error would end the process. Whether
      // the connection survives shows in its state, which is handled above.
      connection.on('error', (error) => {
        console.error(`Voice connection error in guild ${this.guild.id}:`, error);
      });

      this.connection = connection;
      connection.subscribe(this.audioPlayer);
    }

    this.voiceChannelId = voiceChannel.id;

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      this.destroy();
      throw new Error('Could not connect to the voice channel in time.');
    }

    return connection;
  }

  enqueue(tracks) {
    const room = config.maxQueueSize - this.queue.length;
    const accepted = tracks.slice(0, Math.max(room, 0));
    this.queue.push(...accepted);
    if (this.current) this.prepareNext();
    return accepted.length;
  }

  async start() {
    if (this.current || this.starting) return;
    await this.playNext();
  }

  async playNext() {
    if (this.destroyed) return;
    this.starting = true;
    this.stopStream();

    const track = this.queue.shift();
    if (!track) {
      this.current = null;
      this.starting = false;
      this.failuresInARow = 0;
      this.emit('queueEnd');
      this.scheduleLeave();
      return;
    }

    this.current = track;

    let failure = null;
    await this.load(track).catch((error) => { failure = error; });
    // Nobody is left to play to, and a stream started now would never be stopped.
    if (this.destroyed) return;

    // Stopped, skipped or stepped back while the search was still running. The
    // audio player was idle then, so nothing else has acted on it.
    if (this.skipping) {
      this.retries = 0;
      return this.advance();
    }

    if (!failure) {
      try {
        this.play(track);
      } catch (error) {
        failure = error;
      }
    }

    if (failure) {
      this.current = null;
      this.reportFailure(failure, track);
      // Skip it without letting loop mode put it back in the queue.
      return this.playNext();
    }

    this.starting = false;
    this.emit('trackStart', track);
    this.prepareNext();
  }

  /**
   * Looks up the next track while the current one plays, so the search does not
   * turn into a gap. One at a time, however often the queue is rearranged.
   */
  async prepareNext() {
    const next = this.queue[0];
    if (this.destroyed || this.preparing || !next || next.streamUrl || next.lookupFailed) return;

    this.preparing = true;
    // A failure is reported when the track's turn comes, after another try.
    await this.lookUp(next).catch(() => { next.lookupFailed = true; });
    this.preparing = false;
    this.prepareNext();
  }

  /** Finds the audio for a track, sharing a search that is already under way. */
  lookUp(track) {
    track.lookup ??= findSong(track)
      .then((match) => {
        track.streamUrl = match.streamUrl ?? match.url;
        if (!track.duration) track.duration = match.duration;
      })
      .finally(() => { track.lookup = null; });
    return track.lookup;
  }

  /** Fills in whatever a track still lacks before it can be played. */
  async load(track) {
    // Spotify tracks arrive as metadata only. The audio is found one track
    // ahead at most, so a long playlist is not hundreds of searches up front.
    if (!track.streamUrl) await this.lookUp(track);

    // Flat listings can omit the title and length. Fill them in so the now
    // playing embed is right; a failure here is not worth aborting playback.
    if (track.needsMetadata) {
      await hydrateTrack(track).catch(() => {});
    }
  }

  /** Starts the download and hands it to the audio player. */
  play(track) {
    track.error = null;
    // The last try takes the slow road that YouTube does not turn away.
    const handle = createTrackStream(track, { thorough: this.retries === MAX_RETRIES });
    this.activeStream = handle;

    const resource = createAudioResource(handle.stream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      metadata: track,
    });
    this.stopVolumeRamp();
    // Set outright first so the very first samples are never at the old level,
    // then ease up once the resource is the one the player is subscribed to.
    resource.volume?.setVolumeLogarithmic(this.openingVolume() / 100);
    resource.encoder?.setBitrate(96_000);

    this.startedAt = Date.now();
    this.audioPlayer.play(resource);
    this.fadeIn(resource);
  }

  /** requeue false keeps a broken track out of the history and the loop. */
  advance({ requeue = true } = {}) {
    if (this.destroyed) return undefined;

    const finished = this.current;
    this.current = null;
    this.stopStream();

    // Stepping back has already put the tracks where they belong, so neither
    // the history nor the loop should touch them again.
    if (finished && requeue && !this.goingBack) {
      this.history.push(finished);
      if (this.history.length > 50) this.history.shift();

      if (!this.skipping && this.loop === LoopMode.Track) this.queue.unshift(finished);
      else if (this.loop === LoopMode.Queue) this.queue.push(finished);
    }

    this.skipping = false;
    this.goingBack = false;
    return this.playNext().catch((error) => this.reportFailure(error, finished));
  }

  skip() {
    if (!this.current) return false;
    this.skipping = true;
    this.audioPlayer.stop(true);
    return true;
  }

  /** Puts the current track back in the queue and replays the one before it. */
  previous() {
    const earlier = this.history.pop();
    if (!earlier) return false;

    // With nothing playing there is no track end to carry on from.
    if (!this.current) {
      this.queue.unshift(earlier);
      this.start().catch((error) => this.reportFailure(error, earlier));
      return true;
    }

    this.queue.unshift(earlier, this.current);

    this.goingBack = true;
    this.skipping = true;
    this.audioPlayer.stop(true);
    return true;
  }

  pause() {
    if (!this.playing) return false;
    return this.audioPlayer.pause(true);
  }

  resume() {
    if (!this.paused) return false;
    return this.audioPlayer.unpause();
  }

  stop() {
    this.queue.length = 0;
    this.loop = LoopMode.Off;
    // Left set with nothing to stop, this would skip over the next track's end.
    if (!this.current) return;
    this.skipping = true;
    this.audioPlayer.stop(true);
  }

  /** Volume in percent, where 100 is the untouched signal. Applies live. */
  setVolume(percent, { ramp = true } = {}) {
    this.volume = Math.min(Math.max(Math.round(percent), 0), config.maxVolume);
    setGuildSetting(this.guild.id, 'volume', this.volume);
    this.applyVolume(ramp);
    return this.volume;
  }

  /**
   * Level a track opens at. A loud setting is eased up to rather than dropped
   * on the listener, so a track does not burst in at full tilt.
   */
  openingVolume() {
    if (config.fadeInMs <= 0) return this.volume;
    return Math.min(config.fadeInFrom, this.volume);
  }

  /** Eases a freshly started track up to the set level, when it opened below it. */
  fadeIn(resource) {
    const control = resource.volume;
    if (!control) return;
    this.rampVolume(control, this.openingVolume() / 100, this.volume / 100, config.fadeInMs);
  }

  /** Eases the playing track to the current level instead of jumping to it. */
  applyVolume(ramp) {
    const control = this.audioPlayer.state.resource?.volume;
    if (!control) {
      this.stopVolumeRamp();
      return;
    }
    this.rampVolume(
      control,
      control.volumeLogarithmic,
      this.volume / 100,
      ramp ? config.volumeRampMs : 0,
    );
  }

  /**
   * Moves one volume control from start to target over a duration. The steps
   * follow the logarithmic scale rather than the raw gain, so the change sounds
   * evenly paced rather than rushing through the quiet end, and progress comes
   * from elapsed time so timer drift changes smoothness, never duration.
   */
  rampVolume(control, start, target, durationMs) {
    this.stopVolumeRamp();

    if (durationMs <= 0 || Math.abs(target - start) < 0.005) {
      control.setVolumeLogarithmic(target);
      return;
    }

    control.setVolumeLogarithmic(start);
    const startedAt = Date.now();

    this.volumeRamp = setInterval(() => {
      // A track change swaps the resource, and the old ramp has nothing to say
      // about the new one.
      if (this.audioPlayer.state.resource?.volume !== control) {
        this.stopVolumeRamp();
        return;
      }

      const progress = Math.min((Date.now() - startedAt) / durationMs, 1);
      control.setVolumeLogarithmic(start + (target - start) * progress);
      if (progress >= 1) this.stopVolumeRamp();
    }, 25);
  }

  stopVolumeRamp() {
    if (this.volumeRamp) {
      clearInterval(this.volumeRamp);
      this.volumeRamp = null;
    }
  }

  /** Empties the queue and leaves the current track alone. */
  clearQueue() {
    const removed = this.queue.length;
    this.queue.length = 0;
    return removed;
  }

  shuffle() {
    for (let i = this.queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
    }
    this.prepareNext();
    return this.queue.length;
  }

  remove(index) {
    if (index < 0 || index >= this.queue.length) return null;
    return this.queue.splice(index, 1)[0];
  }

  stopStream() {
    if (this.activeStream) {
      this.activeStream.destroy();
      this.activeStream = null;
    }
  }

  /** Starts the idle countdown. force also applies while a track is playing. */
  scheduleLeave(force = false) {
    this.clearLeaveTimer();
    if (config.leaveTimeout <= 0) return;
    this.leaveTimer = setTimeout(() => {
      if (force || (!this.current && this.queue.length === 0)) this.destroy();
    }, config.leaveTimeout);
  }

  /**
   * Called on every voice change in the server, most of which are someone muting
   * or moving elsewhere. Only the channel emptying or filling up may touch the
   * countdown, or a busy server keeps resetting it and the bot never leaves.
   */
  setAlone(alone) {
    if (alone === this.alone) return;
    this.alone = alone;
    if (alone) this.scheduleLeave(true);
    else if (this.current) this.clearLeaveTimer();
    else this.scheduleLeave();
  }

  clearLeaveTimer() {
    if (this.leaveTimer) {
      clearTimeout(this.leaveTimer);
      this.leaveTimer = null;
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearLeaveTimer();
    this.stopVolumeRamp();
    this.nowPlayingMessage = null;
    this.history.length = 0;
    this.queue.length = 0;
    this.current = null;
    this.stopStream();
    this.audioPlayer.stop(true);
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      this.connection.destroy();
    }
    this.connection = null;
    players.delete(this.guild.id);
    this.emit('destroy');
  }
}

export function getPlayer(guild) {
  return players.get(guild.id) ?? null;
}

export function getOrCreatePlayer(guild) {
  const existing = players.get(guild.id);
  if (existing && !existing.destroyed) return existing;
  const player = new GuildPlayer(guild);
  players.set(guild.id, player);
  playerEvents.emit('create', player);
  return player;
}

export function allPlayers() {
  return [...players.values()];
}
