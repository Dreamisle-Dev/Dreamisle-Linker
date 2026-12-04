// Dreamisle Linker：本地 WebSocket 联动桥接插件
// 向 Minecraft (Dreamisle Jukebox) 等本机客户端实时同步曲目、封面、逐字歌词并接收播放控制指令。
import { definePlugin } from 'dreamisle-plugin-sdk';
import { createLocalWsServer } from './ws-server.js';

const DEFAULT_PORT = 23761;
const PROTOCOL_VERSION = 1;
const PLAY_MODES = new Set(['loop', 'one', 'shuffle']);

let ctx = null;
let wsServer = null;
let syncTimer = null;
let unsubConfig = null;
let activeConfig = {
  port: DEFAULT_PORT,
  token: '',
  sendCover: true,
};

let cachedState = {
  playing: false,
  currentTimeMs: 0,
  durationMs: 0,
  volume: 1,
  playMode: 'loop',
  track: null,
};

let cachedLyric = {
  songPath: null,
  text: '',
  secondText: '',
  words: null,
};

let cachedCover = {
  songPath: null,
  pngBase64: '',
};

function sanitizePort(raw) {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1024 || n > 65535) return DEFAULT_PORT;
  return n;
}

function normalizeTrack(track) {
  if (!track || typeof track !== 'object') return null;
  return {
    uri: String(track.uri || ''),
    title: String(track.title || ''),
    artist: String(track.artist || 'Unknown'),
    album: track.album ? String(track.album) : '',
    durationMs:
      Number.isFinite(track.duration) && track.duration > 0 ? Math.round(track.duration * 1000) : 0,
  };
}

function buildStatePayload(type = 'state') {
  return {
    type,
    protocol: PROTOCOL_VERSION,
    serverTimeMs: Date.now(),
    playing: Boolean(cachedState.playing),
    currentTimeMs: Math.max(0, Math.round(cachedState.currentTimeMs || 0)),
    durationMs: Math.max(0, Math.round(cachedState.durationMs || 0)),
    volume: Number.isFinite(cachedState.volume) ? Number(cachedState.volume.toFixed(3)) : 1,
    playMode: PLAY_MODES.has(cachedState.playMode) ? cachedState.playMode : 'loop',
    track: cachedState.track,
  };
}

function buildSnapshotPayload() {
  const base = buildStatePayload('snapshot');
  const currentUri = cachedState.track?.uri || null;
  const lyricMatches = !cachedLyric.songPath || !currentUri || cachedLyric.songPath === currentUri;
  const coverMatches =
    activeConfig.sendCover &&
    cachedCover.pngBase64 &&
    (!currentUri || !cachedCover.songPath || cachedCover.songPath === currentUri);

  return {
    ...base,
    lyric: lyricMatches
      ? {
          text: cachedLyric.text || '',
          secondText: cachedLyric.secondText || '',
          words: Array.isArray(cachedLyric.words) ? cachedLyric.words : null,
        }
      : { text: '', secondText: '', words: null },
    coverPngBase64: coverMatches ? cachedCover.pngBase64 : '',
  };
}

async function refreshStateFromHost({ includeCoverAndLyric = false } = {}) {
  if (!ctx?.player) return;
  try {
    const st = await ctx.player.getState();
    if (st && typeof st === 'object') {
      const track = normalizeTrack(st.track);
      const rawDurationMs =
        Number.isFinite(st.durationSec) && st.durationSec > 0
          ? Math.round(st.durationSec * 1000)
          : track?.durationMs || 0;
      cachedState = {
        playing: Boolean(st.playing),
        currentTimeMs: Number.isFinite(st.currentTimeSec) ? Math.round(st.currentTimeSec * 1000) : 0,
        durationMs: rawDurationMs,
        volume: Number.isFinite(st.volume) ? st.volume : 1,
        playMode: PLAY_MODES.has(st.playMode) ? st.playMode : 'loop',
        track,
      };
    }
  } catch (err) {
    ctx.logger.debug(`getState failed: ${err?.message || err}`);
  }

  if (!includeCoverAndLyric) return;

  try {
    const lyric = await ctx.player.getLyricState();
    if (lyric && typeof lyric === 'object') {
      cachedLyric = {
        songPath: lyric.songPath || null,
        text: lyric.text || '',
        secondText: lyric.secondText || '',
        words: Array.isArray(lyric.words) ? lyric.words : null,
      };
    }
  } catch {}

  if (activeConfig.sendCover) {
    try {
      const cover = await ctx.player.getCoverPng();
      if (cover && typeof cover === 'object' && cover.pngBase64) {
        cachedCover = {
          songPath: cover.songPath || null,
          pngBase64: cover.pngBase64,
        };
      }
    } catch {}
  }
}

function startDriftSyncIfNeeded() {
  if (syncTimer || !wsServer || wsServer.clientCount() === 0) return;
  syncTimer = setInterval(async () => {
    if (!wsServer || wsServer.clientCount() === 0) {
      stopDriftSync();
      return;
    }
    await refreshStateFromHost();
    wsServer?.broadcast(buildStatePayload('state'));
  }, 1000);
  syncTimer.unref?.();
}

function stopDriftSync() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

async function handleClientMessage(client, rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    client.sendJson({ type: 'error', message: 'Invalid JSON' });
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ping') {
    client.sendJson({ type: 'pong', serverTimeMs: Date.now() });
    return;
  }

  if (msg.type !== 'cmd') return;
  const action = String(msg.action || '');

  try {
    switch (action) {
      case 'getSnapshot': {
        await refreshStateFromHost({ includeCoverAndLyric: true });
        client.sendJson(buildSnapshotPayload());
        return;
      }
      case 'toggle':
        await ctx.player.toggle();
        break;
      case 'play':
        await ctx.player.play();
        break;
      case 'pause':
        await ctx.player.pause();
        break;
      case 'next':
        await ctx.player.next();
        break;
      case 'prev':
        await ctx.player.prev();
        break;
      case 'seek': {
        const seconds = Number(msg.seconds);
        if (Number.isFinite(seconds) && seconds >= 0) {
          await ctx.player.seek(seconds);
        }
        break;
      }
      case 'setVolume': {
        const volume = Number(msg.volume);
        if (Number.isFinite(volume)) {
          await ctx.player.setVolume(Math.min(1, Math.max(0, volume)));
        }
        break;
      }
      case 'setPlayMode': {
        const mode = String(msg.mode || '');
        if (PLAY_MODES.has(mode)) {
          await ctx.player.setPlayMode(mode);
        }
        break;
      }
      default:
        client.sendJson({ type: 'error', message: `Unknown action: ${action}` });
        return;
    }

    // 指令执行后立即拉取最新状态并广播，保证游戏内 UI 零等待反馈
    await refreshStateFromHost();
    wsServer?.broadcast(buildStatePayload('state'));
  } catch (err) {
    ctx.logger.warn(`Command "${action}" failed: ${err?.message || err}`);
    client.sendJson({ type: 'error', action, message: err?.message || 'Command failed' });
  }
}

async function restartServer(nextConfig) {
  const port = sanitizePort(nextConfig?.port);
  const token = typeof nextConfig?.token === 'string' ? nextConfig.token.trim() : '';
  const sendCover = nextConfig?.sendCover !== false;
  activeConfig = { port, token, sendCover };

  stopDriftSync();
  if (wsServer) {
    const prev = wsServer;
    wsServer = null;
    await prev.stop();
  }

  const srv = createLocalWsServer({
    port,
    token,
    logger: ctx?.logger,
    onConnect: async (client, count) => {
      ctx?.logger.info(`Client connected (${count} active)`);
      await refreshStateFromHost({ includeCoverAndLyric: true });
      client.sendJson(buildSnapshotPayload());
      startDriftSyncIfNeeded();
    },
    onMessage: (client, text) => {
      void handleClientMessage(client, text);
    },
    onDisconnect: (_client, count) => {
      ctx?.logger.info(`Client disconnected (${count} active)`);
      if (count === 0) stopDriftSync();
    },
  });

  try {
    await srv.start();
    wsServer = srv;
    ctx?.logger.info(`Dreamisle Linker listening on ws://127.0.0.1:${port}/ws`);
  } catch (err) {
    ctx?.logger.error(`Failed to listen on 127.0.0.1:${port}: ${err?.message || err}`);
    await ctx?.ui?.toast?.(`Dreamisle Linker 端口 ${port} 启动失败：${err?.message || err}`).catch(() => {});
  }
}

export default definePlugin({
  async activate(pluginCtx) {
    ctx = pluginCtx;
    const cfg = await ctx.config.getAll();
    await refreshStateFromHost({ includeCoverAndLyric: true });
    await restartServer(cfg);

    await ctx.ui
      .setCommands([
        {
          id: 'link-status',
          label: '查看 Dreamisle Linker 连接状态',
          description: '显示本地 WebSocket 服务端口与当前已连接客户端数量',
        },
      ])
      .catch(() => {});

    unsubConfig = ctx.config.onChange((updated) => {
      const nextPort = sanitizePort(updated?.port);
      const nextToken = typeof updated?.token === 'string' ? updated.token.trim() : '';
      const nextSendCover = updated?.sendCover !== false;
      const needRestart =
        nextPort !== activeConfig.port || nextToken !== activeConfig.token || !wsServer;
      activeConfig = { port: nextPort, token: nextToken, sendCover: nextSendCover };
      if (needRestart) {
        void restartServer(activeConfig);
      }
    });
  },

  async deactivate() {
    if (unsubConfig) {
      unsubConfig();
      unsubConfig = null;
    }
    stopDriftSync();
    if (wsServer) {
      const prev = wsServer;
      wsServer = null;
      await prev.stop();
    }
    ctx = null;
  },

  lifecycle: {
    async onTrackChange(payload) {
      const track = normalizeTrack(payload?.track);
      cachedState = {
        ...cachedState,
        currentTimeMs: 0,
        durationMs: track?.durationMs || cachedState.durationMs,
        track,
      };
      cachedLyric = { songPath: track?.uri || null, text: '', secondText: '', words: null };
      cachedCover = { songPath: track?.uri || null, pngBase64: '' };
      wsServer?.broadcast(buildSnapshotPayload());
    },

    async onPlaybackState(payload) {
      if (!payload || typeof payload !== 'object') return;
      cachedState = {
        ...cachedState,
        playing: Boolean(payload.playing),
        currentTimeMs: Number.isFinite(payload.currentTimeSec)
          ? Math.round(payload.currentTimeSec * 1000)
          : cachedState.currentTimeMs,
        durationMs: Number.isFinite(payload.durationSec)
          ? Math.round(payload.durationSec * 1000)
          : cachedState.durationMs,
        ...(payload.track ? { track: normalizeTrack(payload.track) } : {}),
      };
      wsServer?.broadcast(buildStatePayload('state'));
    },

    async onLyricLine(payload) {
      if (!payload || typeof payload !== 'object') return;
      cachedLyric = {
        songPath: payload.songPath || cachedState.track?.uri || null,
        text: String(payload.text || ''),
        secondText: String(payload.secondText || ''),
        words: Array.isArray(payload.words) && payload.words.length > 0 ? payload.words : null,
      };
      wsServer?.broadcast({
        type: 'lyric',
        serverTimeMs: Date.now(),
        songPath: cachedLyric.songPath,
        text: cachedLyric.text,
        secondText: cachedLyric.secondText,
        words: cachedLyric.words,
      });
    },

    async onCoverChange(payload) {
      if (!activeConfig.sendCover || !payload?.pngBase64) return;
      cachedCover = {
        songPath: payload.songPath || cachedState.track?.uri || null,
        pngBase64: String(payload.pngBase64),
      };
      wsServer?.broadcast({
        type: 'cover',
        songPath: cachedCover.songPath,
        coverPngBase64: cachedCover.pngBase64,
      });
    },
  },

  ui: {
    async onCommand({ commandId }) {
      if (commandId === 'link-status') {
        const count = wsServer ? wsServer.clientCount() : 0;
        const msg = wsServer
          ? `Dreamisle Linker 运行中 (127.0.0.1:${activeConfig.port}) · 已连接 ${count} 个客户端`
          : `Dreamisle Linker 未在监听（请检查端口 ${activeConfig.port} 是否被占用）`;
        await ctx?.ui?.toast?.(msg);
      }
    },
  },
});
