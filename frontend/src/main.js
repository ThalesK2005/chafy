import './android-bridge';
import './style.css';
import defaultBgImg from './assets/bg.jpg';
import chafyGirl from './assets/chafy-girl.png';
import mikuGif from './assets/miku.gif';
import loadingGif from './assets/loading.gif';
import {
  Login,
  Register,
  Logout,
  GetSavedSession,
  UpdateUsername,
  SearchMusic,
  GetStreamURL,
  GetLyrics,
  ListPlaylists,
  CreatePlaylist,
  DeletePlaylist,
  GetPlaylist,
  AddTrackToPlaylist,
  RemoveTrackFromPlaylist,
  ImportPlaylist,
  RefreshPlaylistCovers,
  DownloadTrack,
  ListOfflineTracks,
  DeleteOfflineTrack,
  GetSettings,
  SaveSettings,
  PickWallpaper,
  ResetWallpaper,
  GetWallpaperURL,
  GetImageProxyBase,
  GetServerURL,
  SetServerURL,
  CreateJam,
  CheckJam,
  LinkPlaylistSync,
  GetPlaylistSyncInfo,
  SyncPlaylist,
  SyncAllPlaylists,
  RecordPlay,
  GetRecentHistory,
  GetDiscover,
} from '../wailsjs/go/main/App';

const app = document.getElementById('app');
const audio = new Audio();
audio.crossOrigin = 'anonymous';
audio.preload = 'auto';

audio.volume = 0.8;

// Bloqueia menu de contexto (botão direito) e atalhos comuns de DevTools
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
});

window.addEventListener('keydown', (e) => {
  const key = (e.key || '').toLowerCase();
  const isDevToolsShortcut =
    e.key === 'F12' ||
    (e.ctrlKey && e.shiftKey && (key === 'i' || key === 'j' || key === 'c')) ||
    (e.metaKey && e.altKey && key === 'i');

  if (isDevToolsShortcut) {
    e.preventDefault();
  }
});

const PRESET_ACCENTS = ['#b7d7f7', '#f3b7c8', '#c6b7f7', '#a8e6cf', '#f7d59c', '#ff9e80'];

const state = {
  view: 'login',
  drawerOpen: false,
  queueOpen: false,
  tab: 'search', // 'search' | 'playlists' | 'playlist_detail' | 'offline' | 'discover' | 'customize'
  userId: null,
  user: null,
  isAuthenticated: false,
  isPlaying: false,
  isBuffering: false,
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'one'
  isLoadingDrawer: false,
  loadingLabel: 'carregando...',
  searchQuery: '',
  results: [],
  playlists: [],
  activePlaylist: null,
  activePlaylistTracks: [],
  activePlaylistSync: null,
  offlineTracks: [],
  discoverTracks: [],
  discoverBasedOn: [],
  recentTracks: [],
  queue: [],
  currentTrack: null,
  currentIndex: -1,
  volume: 80,
  downloadingIds: new Set(),
  playlistDownload: null, // { playlistId, done, total, failed, cancelRequested }
  lyricsKey: '',
  lyricsSynced: [],
  lyricsPlain: '',
  lyricsLoading: false,
  lastActiveLyricIdx: -1,
  modal: null,

  jam: {
    active: false,
    code: '',
    name: '',
    host: '',
    members: [],
  },

  serverURL: 'https://musica.ai-uta.online',
  customWallpaperURL: '',
  imgProxyBase: '',
  settings: {
    wallpaperFile: '',
    useCoverAsBg: false,
    dynamicColors: true,
    customAccent: '#b7d7f7',
    bgBlur: 18,
    bgBrightness: 56,
    showMiku: true,
    hideVisualizer: false,
  },
};

// Controle interno de áudio, Jam e Visualizador
let playToken = 0;
let isSeeking = false;
let pausedAt = 0;
let recoverAttempts = 0;
let isRecovering = false;
let stallTimer = null;
let lastFormattedSec = -1;
let cachedLyricNodes = [];
let jamSocket = null;
let jamReconnectTimer = null;
let jamManualLeave = false;

// Web Audio API + Canvas Visualizer
let audioCtx = null;
let analyser = null;
let freqData = null;
let timeData = null;
let vizRafId = null;
let vizPalette = {
  c1: [110, 245, 228],
  c2: [122, 178, 255],
  c3: [152, 134, 248],
};
const vizParticles = [];
let smoothBars = new Float32Array(36);
let smoothRadial = new Float32Array(64);
let smoothMini = new Float32Array(22);

// Detector de BPM em tempo real
let bpmAvgEnergy = 0;
let bpmLastPeak = 0;
let bpmIntervals = [];
let bpmCurrent = 0;
let bpmLastUiUpdate = 0;

const colorCache = new Map();
const extractCanvas = document.createElement('canvas');
extractCanvas.width = 24;
extractCanvas.height = 24;
const extractCtx = extractCanvas.getContext('2d', { willReadFrequently: true });

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function escapeHTML(str = '') {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function getDisplayName() {
  return state.user || 'Convidado';
}

function showToast(msg) {
  document.querySelector('.toast-msg')?.remove();
  const el = document.createElement('div');
  el.className = 'toast-msg';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function animeLoaderHTML(label, inline = false) {
  return `
    <div class="anime-loader ${inline ? 'inline' : ''}">
      <img src="${loadingGif}" alt="Carregando" />
      <span>${escapeHTML(label)}</span>
    </div>
  `;
}

function parseLRC(lrcText) {
  if (!lrcText) return [];
  const lines = [];
  for (const raw of lrcText.split('\n')) {
    const m = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
    if (!m) continue;
    const sec = Number(m[1]) * 60 + Number(m[2]);
    const text = m[3].trim();
    if (text) lines.push({ time: sec, text });
  }
  return lines;
}

function makeTrackUID(track) {
  return `${track.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

// --- Tema Dinâmico (Extração de Cores + Paleta do Visualizador) ---
function hexToRgb(hex) {
  const clean = (hex || '#b7d7f7').replace('#', '');
  const num = parseInt(clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean, 16);
  if (Number.isNaN(num)) return [183, 215, 247];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  h = ((h % 1) + 1) % 1;
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function applyAccentRGB(accentRgb, ambientRgb) {
  const root = document.documentElement;
  root.style.setProperty('--accent-rgb', accentRgb.join(', '));
  root.style.setProperty('--ambient-rgb', ambientRgb.join(', '));

  const [h, s] = rgbToHsl(accentRgb[0], accentRgb[1], accentRgb[2]);
  const sat = Math.min(0.92, Math.max(0.62, s));
  vizPalette = {
    c1: hslToRgb(h - 0.06, sat, 0.76),
    c2: hslToRgb(h + 0.03, sat, 0.68),
    c3: hslToRgb(h + 0.14, sat, 0.62),
  };
}

function applyStaticAccent() {
  const [r, g, b] = hexToRgb(state.settings.customAccent);
  const [h, s, l] = rgbToHsl(r, g, b);
  const ambient = hslToRgb(h, Math.min(0.75, s), Math.max(0.28, l * 0.6));
  applyAccentRGB([r, g, b], ambient);
}

function getActiveWallpaperURL() {
  if (state.settings.useCoverAsBg && state.currentTrack?.thumbnail) {
    return state.currentTrack.thumbnail;
  }
  return state.customWallpaperURL || defaultBgImg;
}

function applyVisualSettings() {
  const root = document.documentElement;
  root.style.setProperty('--bg-blur', `${state.settings.bgBlur}px`);
  root.style.setProperty('--bg-brightness', (state.settings.bgBrightness / 100).toFixed(2));
  root.style.setProperty('--vol-pct', `${state.volume}%`);

  const bgEl = document.getElementById('bg-backdrop');
  if (bgEl) {
    bgEl.style.backgroundImage = `url("${getActiveWallpaperURL()}")`;
  }

  const shell = document.querySelector('.aura-shell');
  if (shell) {
    shell.classList.toggle('minimal-stage', Boolean(state.settings.hideVisualizer));
  }

  const miku = document.getElementById('miku-dock');
  if (miku) {
    miku.classList.toggle('visible', state.isPlaying && state.settings.showMiku);
  }

  if (!state.settings.dynamicColors || !state.currentTrack?.thumbnail) {
    applyStaticAccent();
  } else {
    applyDynamicColorFromCover(state.currentTrack.thumbnail);
  }

  if (state.settings.hideVisualizer) {
    stopVisualizerLoop();
  } else if (state.view === 'player') {
    startVisualizerLoop();
  }
}

async function applyDynamicColorFromCover(coverUrl) {
  if (!state.settings.dynamicColors || !coverUrl) {
    applyStaticAccent();
    return;
  }
  if (colorCache.has(coverUrl)) {
    const { accent, ambient } = colorCache.get(coverUrl);
    applyAccentRGB(accent, ambient);
    return;
  }

  const proxied = state.imgProxyBase && /^https?:\/\//i.test(coverUrl)
    ? `${state.imgProxyBase}${encodeURIComponent(coverUrl)}`
    : coverUrl;

  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.crossOrigin = 'anonymous';
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = proxied;
    });

    extractCtx.clearRect(0, 0, 24, 24);
    extractCtx.drawImage(img, 0, 0, 24, 24);
    const { data } = extractCtx.getImageData(0, 0, 24, 24);

    const buckets = Array.from({ length: 24 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 160) continue;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const [h, s, l] = rgbToHsl(r, g, b);
      if (l < 0.12 || l > 0.88 || s < 0.16) continue;
      const weight = (s * s) * (1 - Math.abs(l - 0.5) * 1.4);
      const idx = Math.min(23, Math.floor(h * 24));
      buckets[idx].w += weight;
      buckets[idx].r += r * weight;
      buckets[idx].g += g * weight;
      buckets[idx].b += b * weight;
    }

    let best = null;
    for (const bk of buckets) {
      if (bk.w > 0 && (!best || bk.w > best.w)) best = bk;
    }

    if (!best) {
      applyStaticAccent();
      return;
    }

    const [h, s] = rgbToHsl(best.r / best.w, best.g / best.w, best.b / best.w);
    const accent = hslToRgb(h, Math.min(0.84, Math.max(0.48, s)), 0.74);
    const ambient = hslToRgb(h, Math.min(0.78, Math.max(0.38, s)), 0.42);

    colorCache.set(coverUrl, { accent, ambient });
    if (state.settings.dynamicColors && state.currentTrack?.thumbnail === coverUrl) {
      applyAccentRGB(accent, ambient);
    }
  } catch {
    applyStaticAccent();
  }
}

let saveSettingsTimer = null;
function persistSettingsDebounced() {
  clearTimeout(saveSettingsTimer);
  saveSettingsTimer = setTimeout(() => {
    SaveSettings(state.settings).catch(() => {});
  }, 180);
}

// --- Motor do Visualizador de Áudio (Web Audio API + Canvas) ---
function ensureAudioAnalyser() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return;
  }
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    audioCtx = new AC();
    const src = audioCtx.createMediaElementSource(audio);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.78;
    src.connect(analyser);
    analyser.connect(audioCtx.destination);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    timeData = new Uint8Array(analyser.fftSize);
    updateTelemetrySpecUI();
  } catch {
    analyser = null;
  }
}

function resetBPMDetector() {
  bpmAvgEnergy = 0;
  bpmLastPeak = 0;
  bpmIntervals = [];
  bpmCurrent = 0;
  const bpmEl = document.getElementById('stat-bpm');
  if (bpmEl) bpmEl.textContent = 'BPM: --';
}

function updateTelemetrySpecUI() {
  const specEl = document.getElementById('stat-spec');
  if (!specEl) return;
  const sr = audioCtx ? `${(audioCtx.sampleRate / 1000).toFixed(1)} kHz` : '48.0 kHz';
  const fmt = state.currentTrack
    ? (state.currentTrack.offline ? 'OFFLINE' : (state.currentTrack.quality || state.currentTrack.source || 'OPUS').toUpperCase())
    : 'STANDBY';
  specEl.textContent = `${sr} · ${fmt}`;
}

function detectLiveBPM(now) {
  if (!freqData || !state.isPlaying) return;
  let bass = 0;
  for (let i = 1; i <= 7; i++) bass += freqData[i];
  bass /= 7;

  bpmAvgEnergy = bpmAvgEnergy ? (bpmAvgEnergy * 0.94 + bass * 0.06) : bass;
  if (bass > bpmAvgEnergy * 1.28 && bass > 125 && (now - bpmLastPeak) > 270) {
    const dt = now - bpmLastPeak;
    bpmLastPeak = now;
    if (dt >= 270 && dt <= 1050) {
      let cand = 60000 / dt;
      while (cand < 78) cand *= 2;
      while (cand > 196) cand /= 2;
      bpmIntervals.push(cand);
      if (bpmIntervals.length > 14) bpmIntervals.shift();
    }
  }

  if (bpmIntervals.length >= 4 && (now - bpmLastUiUpdate) > 900) {
    bpmLastUiUpdate = now;
    const sorted = [...bpmIntervals].sort((a, b) => a - b);
    const mid = sorted[Math.floor(sorted.length / 2)];
    bpmCurrent = bpmCurrent ? Math.round(bpmCurrent * 0.65 + mid * 0.35) : Math.round(mid);
    const bpmEl = document.getElementById('stat-bpm');
    if (bpmEl) bpmEl.textContent = `BPM: ${bpmCurrent}`;
  }
}

function syncCanvasSize(canvas) {
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: rect.width, h: rect.height };
}

function stopVisualizerLoop() {
  if (vizRafId) {
    cancelAnimationFrame(vizRafId);
    vizRafId = null;
  }
}

function startVisualizerLoop() {
  if (vizRafId || state.settings.hideVisualizer || state.view !== 'player') return;

  const drawFrame = (now) => {
    if (state.settings.hideVisualizer || state.view !== 'player') {
      vizRafId = null;
      return;
    }

    const active = state.isPlaying && analyser && freqData && timeData;
    if (active) {
      analyser.getByteFrequencyData(freqData);
      analyser.getByteTimeDomainData(timeData);
      detectLiveBPM(now);
    }

    const [r1, g1, b1] = vizPalette.c1;
    const [r2, g2, b2] = vizPalette.c2;
    const [r3, g3, b3] = vizPalette.c3;

    let residualEnergy = 0;

    // 1. Espectro de barras inferior-direito + partículas
    const barsCanvas = document.getElementById('viz-bars');
    const bInfo = syncCanvasSize(barsCanvas);
    if (bInfo) {
      const { ctx, w, h } = bInfo;
      ctx.clearRect(0, 0, w, h);

      const count = smoothBars.length;
      const gap = 3.5;
      const barW = Math.max(3, (w - gap * (count - 1)) / count);
      const grad = ctx.createLinearGradient(0, h, 0, 0);
      grad.addColorStop(0, `rgba(${r3}, ${g3}, ${b3}, 0.88)`);
      grad.addColorStop(0.55, `rgba(${r2}, ${g2}, ${b2}, 0.94)`);
      grad.addColorStop(1, `rgba(${r1}, ${g1}, ${b1}, 1)`);

      ctx.fillStyle = grad;
      ctx.shadowColor = `rgba(${r1}, ${g1}, ${b1}, 0.65)`;
      ctx.shadowBlur = 10;

      for (let i = 0; i < count; i++) {
        let target = 0;
        if (active) {
          const bin = Math.min(freqData.length - 1, Math.floor(Math.pow(i / count, 1.35) * (freqData.length * 0.68)) + 1);
          target = freqData[bin] / 255;
        }
        smoothBars[i] += (target - smoothBars[i]) * (target > smoothBars[i] ? 0.38 : 0.14);
        residualEnergy += smoothBars[i];

        const bh = Math.max(3, smoothBars[i] * (h - 24));
        const x = i * (barW + gap);
        const y = h - bh;

        ctx.beginPath();
        ctx.roundRect(x, y, barW, bh, [barW * 0.5, barW * 0.5, 2, 2]);
        ctx.fill();

        if (active && smoothBars[i] > 0.62 && vizParticles.length < 36 && Math.random() < 0.22) {
          vizParticles.push({
            x: x + barW * 0.5 + (Math.random() - 0.5) * 4,
            y: y - 3,
            vy: 0.45 + Math.random() * 0.9,
            size: 1.3 + Math.random() * 1.8,
            alpha: 0.85,
          });
        }
      }

      ctx.shadowBlur = 6;
      for (let p = vizParticles.length - 1; p >= 0; p--) {
        const pt = vizParticles[p];
        pt.y -= pt.vy;
        pt.alpha -= 0.018;
        if (pt.alpha <= 0 || pt.y < 0) {
          vizParticles.splice(p, 1);
          continue;
        }
        residualEnergy += 0.1;
        ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, ${pt.alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
    }

    // 2. Anel radial em volta do disco giratório
    const discCanvas = document.getElementById('viz-disc');
    const dInfo = syncCanvasSize(discCanvas);
    if (dInfo) {
      const { ctx, w, h } = dInfo;
      ctx.clearRect(0, 0, w, h);
      const cx = w * 0.5;
      const cy = h * 0.5;
      const baseR = 54;
      const maxLen = Math.max(18, Math.min(cx, cy) - baseR - 6);

      ctx.strokeStyle = `rgba(${r1}, ${g1}, ${b1}, 0.16)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, baseR + maxLen * 0.72, 0, Math.PI * 2);
      ctx.stroke();

      const bars = smoothRadial.length;
      ctx.lineCap = 'round';
      for (let i = 0; i < bars; i++) {
        let target = 0;
        if (active) {
          const bin = Math.min(freqData.length - 1, Math.floor((i / bars) * (freqData.length * 0.55)) + 2);
          target = freqData[bin] / 255;
        }
        smoothRadial[i] += (target - smoothRadial[i]) * (target > smoothRadial[i] ? 0.35 : 0.14);
        residualEnergy += smoothRadial[i];

        const angle = (i / bars) * Math.PI * 2 - Math.PI / 2;
        const len = 3 + smoothRadial[i] * maxLen;
        const x1 = cx + Math.cos(angle) * baseR;
        const y1 = cy + Math.sin(angle) * baseR;
        const x2 = cx + Math.cos(angle) * (baseR + len);
        const y2 = cy + Math.sin(angle) * (baseR + len);

        const mix = (Math.sin(angle) + 1) * 0.5;
        const cr = Math.round(r1 * (1 - mix) + r3 * mix);
        const cg = Math.round(g1 * (1 - mix) + g3 * mix);
        const cb = Math.round(b1 * (1 - mix) + b3 * mix);

        ctx.strokeStyle = `rgba(${cr}, ${cg}, ${cb}, ${0.35 + smoothRadial[i] * 0.65})`;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
      }
    }

    // 3. Mini espectro dentro do card de BPM
    const miniCanvas = document.getElementById('viz-mini');
    const mInfo = syncCanvasSize(miniCanvas);
    if (mInfo) {
      const { ctx, w, h } = mInfo;
      ctx.clearRect(0, 0, w, h);
      const count = smoothMini.length;
      const step = w / count;
      const midY = h * 0.5;
      ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, 0.55)`;
      for (let i = 0; i < count; i++) {
        let target = 0.08;
        if (active) {
          const bin = Math.min(freqData.length - 1, i * 4 + 2);
          target = Math.max(0.08, freqData[bin] / 255);
        }
        smoothMini[i] += (target - smoothMini[i]) * 0.25;
        const bh = Math.max(2, smoothMini[i] * (h - 2));
        ctx.fillRect(i * step + 1, midY - bh * 0.5, Math.max(1.5, step - 3), bh);
      }
    }

    // 4. Onda dupla horizontal acima da barra de transporte
    const waveCanvas = document.getElementById('viz-wave');
    const wInfo = syncCanvasSize(waveCanvas);
    if (wInfo) {
      const { ctx, w, h } = wInfo;
      ctx.clearRect(0, 0, w, h);
      const midY = h * 0.5;
      const gradW = ctx.createLinearGradient(0, 0, w, 0);
      gradW.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, 0)`);
      gradW.addColorStop(0.15, `rgba(${r1}, ${g1}, ${b1}, 0.78)`);
      gradW.addColorStop(0.55, `rgba(${r2}, ${g2}, ${b2}, 0.85)`);
      gradW.addColorStop(0.85, `rgba(${r3}, ${g3}, ${b3}, 0.72)`);
      gradW.addColorStop(1, `rgba(${r3}, ${g3}, ${b3}, 0)`);

      const drawWave = (ampScale, phaseShift, alpha, widthPx) => {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = gradW;
        ctx.lineWidth = widthPx;
        ctx.shadowColor = `rgba(${r1}, ${g1}, ${b1}, 0.65)`;
        ctx.shadowBlur = 8;
        ctx.beginPath();
        const samples = 96;
        for (let i = 0; i <= samples; i++) {
          const t = i / samples;
          const x = t * w;
          const env = Math.sin(t * Math.PI);
          let v = 0;
          if (active) {
            const idx = Math.floor(t * (timeData.length - 1));
            v = ((timeData[idx] - 128) / 128) * (h * 0.48) * ampScale * env;
          } else {
            v = Math.sin(t * 14 + now * 0.0018 + phaseShift) * 1.4 * env;
          }
          const y = midY + v;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };

      drawWave(1.0, 0, 0.92, 1.8);
      drawWave(-0.62, 1.4, 0.45, 1.2);
    }

    if (!state.isPlaying && residualEnergy < 0.08 && vizParticles.length === 0) {
      vizRafId = null;
      return;
    }

    vizRafId = requestAnimationFrame(drawFrame);
  };

  vizRafId = requestAnimationFrame(drawFrame);
}

// --- Card "A Seguir" (próxima faixa no canto superior direito) ---
function updateUpNextWidgetUI() {
  const box = document.getElementById('upnext-widget');
  if (!box) return;

  const nextIdx = state.currentIndex >= 0 && state.currentIndex + 1 < state.queue.length
    ? state.currentIndex + 1
    : -1;
  const nextTrack = nextIdx >= 0 ? state.queue[nextIdx] : null;

  if (!nextTrack) {
    box.dataset.nextIdx = '';
    box.innerHTML = `
      <div class="widget-eyebrow">// A SEGUIR</div>
      <div class="upnext-row">
        <div class="upnext-cover">♫</div>
        <div class="upnext-meta">
          <div class="upnext-title" style="color:var(--text-secondary); font-weight:500;">Fila vazia</div>
          <div class="upnext-sub">Clique para abrir a fila</div>
        </div>
      </div>
    `;
    return;
  }

  box.dataset.nextIdx = String(nextIdx);
  box.innerHTML = `
    <div class="widget-eyebrow">// A SEGUIR</div>
    <div class="upnext-row">
      ${nextTrack.thumbnail
        ? `<img class="upnext-cover" src="${escapeHTML(nextTrack.thumbnail)}" alt="" />`
        : `<div class="upnext-cover">♫</div>`
      }
      <div class="upnext-meta">
        <div class="upnext-title">${escapeHTML(nextTrack.title)}</div>
        <div class="upnext-sub">Próxima música · ${escapeHTML(nextTrack.artist || '')}</div>
      </div>
      <span class="upnext-dur">${formatTime(nextTrack.duration)}</span>
    </div>
  `;
}

// --- Controles nativos da janela Wails ---
const winControlsHTML = `
  <div class="window-controls">
    <button class="win-btn" data-win="min" title="Minimizar">
      <svg width="12" height="12" viewBox="0 0 12 12"><path d="M1 6h10" stroke="currentColor" stroke-width="1.3"/></svg>
    </button>
    <button class="win-btn" data-win="max" title="Maximizar">
      <svg width="11" height="11" viewBox="0 0 12 12"><rect x="1.5" y="1.5" width="9" height="9" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
    </button>
    <button class="win-btn close" data-win="close" title="Fechar">
      <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2 2l8 8M10 2l-8 8" stroke="currentColor" stroke-width="1.3"/></svg>
    </button>
  </div>
`;

function bindWindowControls() {
  document.querySelector('[data-win="min"]')?.addEventListener('click', () => window.runtime?.WindowMinimise());
  document.querySelector('[data-win="max"]')?.addEventListener('click', () => window.runtime?.WindowToggleMaximise());
  document.querySelector('[data-win="close"]')?.addEventListener('click', () => window.runtime?.Quit());
}

// --- UI dinâmica ---
function setBuffering(active, label = 'carregando') {
  state.isBuffering = active;
  const pill = document.getElementById('buffer-pill');
  const lbl = document.getElementById('buffer-label');
  if (lbl) lbl.textContent = label;
  if (pill) pill.classList.toggle('visible', active);
}

function updateDrawersUI() {
  document.getElementById('library-drawer')?.classList.toggle('open', state.drawerOpen);
  document.getElementById('queue-drawer')?.classList.toggle('open', state.queueOpen);
  document.getElementById('drawer-backdrop')?.classList.toggle('open', state.drawerOpen || state.queueOpen);
  document.getElementById('btn-toggle-queue')?.classList.toggle('active', state.queueOpen);
  if (state.drawerOpen && state.tab === 'search') {
    setTimeout(() => document.getElementById('search-input')?.focus(), 120);
  }
}

function updateJamPillUI() {
  const pill = document.getElementById('btn-open-jam');
  if (!pill) return;
  if (state.jam.active) {
    pill.classList.add('live');
    pill.innerHTML = `
      <span class="live-dot"></span>
      <span>${escapeHTML(state.jam.name)} · ${state.jam.members.length || 1}</span>
    `;
  } else {
    pill.classList.remove('live');
    pill.innerHTML = `
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
        <circle cx="9" cy="7" r="4"/>
        <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
        <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
      </svg>
      <span>Jam</span>
    `;
  }
}

function updateQueueBadgeUI() {
  const badge = document.getElementById('queue-count-badge');
  if (badge) {
    const remaining = state.currentIndex >= 0
      ? Math.max(0, state.queue.length - state.currentIndex - 1)
      : state.queue.length;
    badge.textContent = String(remaining);
  }
  updateUpNextWidgetUI();
}

function updatePlayButtonUI() {
  const btn = document.getElementById('btn-play');
  if (btn) {
    btn.innerHTML = state.isPlaying
      ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
      : '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="7,4 20,12 7,20"/></svg>';
  }
  const dock = document.getElementById('miku-dock');
  if (dock) dock.classList.toggle('visible', state.isPlaying && state.settings.showMiku);

  const disc = document.getElementById('vinyl-disc');
  if (disc) disc.classList.toggle('spinning', state.isPlaying);

  const eq = document.getElementById('queue-now-eq');
  if (eq) eq.classList.toggle('playing', state.isPlaying);

  if (state.isPlaying && !state.settings.hideVisualizer) {
    startVisualizerLoop();
  }
}

function updateModeButtonsUI() {
  const shuf = document.getElementById('btn-shuffle');
  const rep = document.getElementById('btn-repeat');
  if (shuf) shuf.classList.toggle('active', state.shuffle);
  if (rep) {
    rep.classList.toggle('active', state.repeat !== 'off');
    rep.title = state.repeat === 'one' ? 'Repetir faixa atual' : (state.repeat === 'all' ? 'Repetir fila' : 'Repetir desligado');
  }
}

function updateActiveTrackRowDOM() {
  const rows = document.querySelectorAll('#drawer-body .track-row');
  if (!rows.length) return;
  const curId = state.currentTrack?.id || '';
  const curRowId = String(state.currentTrack?.rowId || '');
  rows.forEach((row) => {
    const matchId = row.dataset.trackId === curId;
    const matchRow = state.tab !== 'playlist_detail' || row.dataset.rowId === curRowId;
    row.classList.toggle('active', Boolean(curId) && matchId && matchRow);
  });
}

function updateStageMetaUI() {
  const coverBox = document.getElementById('player-cover');
  const discArt = document.getElementById('vinyl-disc-art');
  const titleEl = document.getElementById('player-title');
  const artistEl = document.getElementById('player-artist');
  const badgeEl = document.getElementById('player-badge');
  const dlBtn = document.getElementById('btn-current-dl');
  if (!coverBox || !titleEl || !artistEl || !badgeEl) return;

  const t = state.currentTrack;
  if (!t) {
    coverBox.innerHTML = `<div class="cover-placeholder">♫</div>`;
    if (discArt) discArt.innerHTML = `<span style="color:var(--text-muted); font-size:22px;">♫</span>`;
    titleEl.textContent = 'Chafy';
    artistEl.textContent = 'ABRA A BIBLIOTECA PARA TOCAR';
    badgeEl.style.display = 'none';
    if (dlBtn) dlBtn.classList.remove('done');
    updateTelemetrySpecUI();
    updateUpNextWidgetUI();
    applyVisualSettings();
    return;
  }

  coverBox.innerHTML = t.thumbnail
    ? `<img src="${escapeHTML(t.thumbnail)}" alt="" />`
    : `<div class="cover-placeholder">♫</div>`;
  if (discArt) {
    discArt.innerHTML = t.thumbnail
      ? `<img src="${escapeHTML(t.thumbnail)}" alt="" />`
      : `<span style="color:var(--text-muted); font-size:22px;">♫</span>`;
  }
  titleEl.textContent = t.title || 'Sem título';
  artistEl.textContent = (t.artist || 'Desconhecido').toUpperCase();

  const tag = t.offline ? 'OFFLINE' : (t.quality || t.source || '').toUpperCase();
  if (tag) {
    badgeEl.textContent = tag;
    badgeEl.className = `source-badge ${t.offline ? 'offline' : ''}`;
    badgeEl.style.display = 'inline-block';
  } else {
    badgeEl.style.display = 'none';
  }

  if (dlBtn) {
    dlBtn.classList.toggle('done', Boolean(t.offline));
    dlBtn.innerHTML = state.downloadingIds.has(t.id)
      ? `<img src="${loadingGif}" alt="" style="width:15px;height:15px;object-fit:contain;" />`
      : (t.offline
        ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="20 6 9 17 4 12"/></svg>'
        : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>');
  }

  updateTelemetrySpecUI();
  updateUpNextWidgetUI();
  applyVisualSettings();
}

// --- Jam WebSocket ---
function getJamWsURL(code, displayName) {
  const base = (state.serverURL || 'https://musica.ai-uta.online').replace(/\/+$/, '');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/ws/jam/${encodeURIComponent(code)}?user=${encodeURIComponent(displayName)}`;
}

function sendJamAction(payload) {
  if (!state.jam.active || !jamSocket || jamSocket.readyState !== WebSocket.OPEN) {
    return false;
  }
  jamSocket.send(JSON.stringify(payload));
  return true;
}

function leaveJam(silent = false) {
  jamManualLeave = true;
  clearTimeout(jamReconnectTimer);
  if (jamSocket) {
    try { jamSocket.close(); } catch {}
    jamSocket = null;
  }
  const wasActive = state.jam.active;
  state.jam = { active: false, code: '', name: '', host: '', members: [] };
  updateJamPillUI();
  renderQueueDrawer();
  if (wasActive && !silent) showToast('Você saiu da Jam.');
}

async function loadTrackForJam(track, targetPos, shouldPlay) {
  const token = ++playToken;
  clearStallWatchdog();
  resetBPMDetector();
  recoverAttempts = 0;
  isRecovering = false;
  lastFormattedSec = -1;

  state.currentTrack = track;
  state.isPlaying = false;
  updateStageMetaUI();
  updatePlayButtonUI();
  updateActiveTrackRowDOM();
  setBuffering(true, 'sincronizando Jam');
  loadLyricsForCurrent();

  try {
    ensureAudioAnalyser();
    const streamUrl = await GetStreamURL(track.id, track.streamUrl || '');
    if (token !== playToken) return;

    audio.pause();
    audio.src = streamUrl;
    audio.load();

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); resolve(); }, 10000);
      const onReady = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error('erro ao carregar áudio da Jam')); };
      const cleanup = () => {
        clearTimeout(timeout);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('error', onErr);
      };
      audio.addEventListener('canplay', onReady, { once: true });
      audio.addEventListener('loadedmetadata', onReady, { once: true });
      audio.addEventListener('error', onErr, { once: true });
    });

    if (token !== playToken) return;
    if (targetPos > 0.6 && Number.isFinite(audio.duration) && targetPos < audio.duration - 1) {
      audio.currentTime = targetPos;
    }

    if (shouldPlay) {
      await audio.play();
      if (token !== playToken) return;
      state.isPlaying = true;
      RecordPlay(track).catch(() => {});
    } else {
      audio.pause();
      state.isPlaying = false;
    }
    setBuffering(false);
    updatePlayButtonUI();
  } catch (err) {
    if (token !== playToken || err?.name === 'AbortError') return;
    setBuffering(false);
    state.isPlaying = false;
    updatePlayButtonUI();
    showToast(`Erro na sincronização: ${err?.message || err}`);
  }
}

function applyJamSnapshot(snap) {
  state.jam.active = true;
  state.jam.code = snap.code || state.jam.code;
  state.jam.name = snap.name || state.jam.name;
  state.jam.host = snap.host || state.jam.host;
  state.jam.members = Array.isArray(snap.members) ? snap.members : [];
  state.queue = Array.isArray(snap.queue) ? snap.queue : [];
  state.currentIndex = typeof snap.current_index === 'number' ? snap.current_index : -1;

  if (snap.event) showToast(snap.event);

  updateJamPillUI();
  updateQueueBadgeUI();
  renderQueueDrawer();

  const targetTrack = state.currentIndex >= 0 ? state.queue[state.currentIndex] : null;
  if (!targetTrack) {
    audio.pause();
    state.currentTrack = null;
    state.isPlaying = false;
    updateStageMetaUI();
    updatePlayButtonUI();
    renderLyricsStage();
    return;
  }

  const sameTrack = state.currentTrack
    && state.currentTrack.id === targetTrack.id
    && (state.currentTrack.uid || '') === (targetTrack.uid || '');

  const targetPos = Number(snap.position) || 0;
  const shouldPlay = Boolean(snap.is_playing);

  if (!sameTrack) {
    loadTrackForJam(targetTrack, targetPos, shouldPlay);
    return;
  }

  if (!isSeeking && Number.isFinite(audio.duration) && Math.abs(audio.currentTime - targetPos) > 1.8) {
    audio.currentTime = Math.min(targetPos, Math.max(0, audio.duration - 0.5));
  }

  if (shouldPlay && audio.paused) {
    ensureAudioAnalyser();
    audio.play().catch(() => recoverCurrentStream(targetPos));
  } else if (!shouldPlay && !audio.paused) {
    audio.pause();
  }
}

function connectJamSocket(code, initialName = '', initialHost = '') {
  jamManualLeave = false;
  clearTimeout(jamReconnectTimer);
  if (jamSocket) {
    try { jamSocket.close(); } catch {}
    jamSocket = null;
  }

  const displayName = getDisplayName();
  const wsUrl = getJamWsURL(code, displayName);
  const ws = new WebSocket(wsUrl);
  jamSocket = ws;

  state.jam.code = code.toUpperCase();
  if (initialName) state.jam.name = initialName;
  if (initialHost) state.jam.host = initialHost;

  ws.onopen = () => {
    state.jam.active = true;
    updateJamPillUI();
    renderQueueDrawer();
  };

  ws.onmessage = (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data.type === 'error') {
        showToast(data.detail || 'Erro na Jam');
        leaveJam(true);
        return;
      }
      if (data.type === 'state') {
        applyJamSnapshot(data);
      }
    } catch {}
  };

  ws.onclose = (ev) => {
    if (jamSocket !== ws) return;
    jamSocket = null;
    if (jamManualLeave || ev.code === 4004 || ev.code === 4001) {
      state.jam.active = false;
      updateJamPillUI();
      renderQueueDrawer();
      return;
    }
    showToast('Conexão com a Jam caiu. Reconectando...');
    jamReconnectTimer = setTimeout(() => {
      if (!jamManualLeave && state.jam.code) {
        connectJamSocket(state.jam.code, state.jam.name, state.jam.host);
      }
    }, 3000);
  };
}

// --- Ações da Fila ---
function sanitizeTrackForQueue(track) {
  return {
    id: track.id,
    rowId: track.rowId || 0,
    uid: makeTrackUID(track),
    title: track.title || 'Sem título',
    artist: track.artist || 'Desconhecido',
    album: track.album || '',
    thumbnail: track.thumbnail || '',
    rawCover: track.rawCover || '',
    duration: track.duration || 0,
    source: track.source || 'youtube',
    quality: track.quality || '',
    hires: Boolean(track.hires),
    streamUrl: track.streamUrl || '',
    offline: Boolean(track.offline),
    addedBy: getDisplayName(),
  };
}

function addTrackToQueue(track) {
  if (!track) return;
  const item = sanitizeTrackForQueue(track);

  if (state.jam.active) {
    sendJamAction({ type: 'queue_add', track: item });
    return;
  }

  state.queue.push(item);
  updateQueueBadgeUI();
  renderQueueDrawer();

  if (!state.currentTrack) {
    playFromList(state.queue, state.queue.length - 1, false);
  } else {
    showToast(`Na fila: ${item.title}`);
  }
}

function removeFromQueueAt(index) {
  if (state.jam.active) {
    sendJamAction({ type: 'queue_remove', index });
    return;
  }
  if (index < 0 || index >= state.queue.length) return;
  state.queue.splice(index, 1);

  if (state.queue.length === 0) {
    audio.pause();
    state.currentIndex = -1;
    state.currentTrack = null;
    state.isPlaying = false;
    updateStageMetaUI();
    updatePlayButtonUI();
    renderLyricsStage();
  } else if (index < state.currentIndex) {
    state.currentIndex -= 1;
  } else if (index === state.currentIndex) {
    const nextIdx = Math.min(state.currentIndex, state.queue.length - 1);
    playFromList(state.queue, nextIdx, false);
    return;
  }

  updateQueueBadgeUI();
  renderQueueDrawer();
}

function clearUpcomingQueue() {
  if (state.jam.active) {
    sendJamAction({ type: 'queue_clear' });
    return;
  }
  if (state.currentTrack && state.currentIndex >= 0 && state.queue[state.currentIndex]) {
    state.queue = [state.queue[state.currentIndex]];
    state.currentIndex = 0;
  } else {
    state.queue = [];
    state.currentIndex = -1;
  }
  updateQueueBadgeUI();
  renderQueueDrawer();
  showToast('Fila limpa.');
}

// --- Letras ---
function renderLyricsStage() {
  const box = document.getElementById('lyrics-box');
  cachedLyricNodes = [];
  if (!box) return;

  if (!state.currentTrack) {
    box.innerHTML = `<div class="lyric-empty">A letra aparecerá aqui quando a música começar.</div>`;
    return;
  }
  if (state.lyricsLoading) {
    box.innerHTML = animeLoaderHTML('buscando letra...');
    return;
  }
  if (state.lyricsSynced.length > 0) {
    box.innerHTML = state.lyricsSynced.map((l, i) => `
      <div class="lyric-line ${i === state.lastActiveLyricIdx ? 'active' : ''}" data-seek="${l.time}">
        ${escapeHTML(l.text)}
      </div>
    `).join('');
    cachedLyricNodes = Array.from(box.querySelectorAll('.lyric-line'));
    cachedLyricNodes.forEach((el) => {
      el.addEventListener('click', () => {
        const sec = Number(el.dataset.seek);
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          audio.currentTime = sec;
          if (state.jam.active) sendJamAction({ type: 'seek', position: sec });
        }
      });
    });
    return;
  }
  if (state.lyricsPlain) {
    box.innerHTML = `<div class="lyric-plain">${escapeHTML(state.lyricsPlain)}</div>`;
    return;
  }
  box.innerHTML = `<div class="lyric-empty">Letra não encontrada para esta faixa.</div>`;
}

async function loadLyricsForCurrent() {
  const track = state.currentTrack;
  if (!track) return;
  const key = `${track.title}::${track.artist}`;
  if (state.lyricsKey === key) {
    renderLyricsStage();
    return;
  }

  state.lyricsKey = key;
  state.lyricsLoading = true;
  state.lyricsSynced = [];
  state.lyricsPlain = '';
  state.lastActiveLyricIdx = -1;
  renderLyricsStage();

  try {
    const res = await GetLyrics(track.title, track.artist || '');
    if (state.lyricsKey === key) {
      state.lyricsSynced = parseLRC(res?.synced || '');
      state.lyricsPlain = res?.plain || '';
    }
  } catch {
  } finally {
    if (state.lyricsKey === key) {
      state.lyricsLoading = false;
      renderLyricsStage();
    }
  }
}

function syncLyricsHighlight() {
  if (cachedLyricNodes.length === 0) return;
  const t = audio.currentTime;
  let idx = -1;
  for (let i = 0; i < state.lyricsSynced.length; i++) {
    if (t >= state.lyricsSynced[i].time) idx = i;
    else break;
  }
  if (idx === state.lastActiveLyricIdx) return;

  if (state.lastActiveLyricIdx >= 0 && cachedLyricNodes[state.lastActiveLyricIdx]) {
    cachedLyricNodes[state.lastActiveLyricIdx].classList.remove('active');
  }
  state.lastActiveLyricIdx = idx;
  if (idx >= 0 && cachedLyricNodes[idx]) {
    cachedLyricNodes[idx].classList.add('active');
    cachedLyricNodes[idx].scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

// --- Motor de Áudio Robusto ---
function withCacheBuster(urlStr) {
  if (!urlStr || urlStr.includes('/offline/')) return urlStr;
  const sep = urlStr.includes('?') ? '&' : '?';
  return `${urlStr}${sep}_r=${Date.now()}`;
}

function clearStallWatchdog() {
  if (stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = null;
  }
}

function scheduleStallWatchdog(expectedToken) {
  clearStallWatchdog();
  if (!state.currentTrack || state.currentTrack.offline) return;
  const startTime = audio.currentTime;
  stallTimer = setTimeout(() => {
    if (expectedToken !== playToken || audio.paused || isRecovering) return;
    if (audio.readyState < 3 && Math.abs(audio.currentTime - startTime) < 0.05) {
      recoverCurrentStream(audio.currentTime);
    }
  }, 5500);
}

async function recoverCurrentStream(resumeAt = 0) {
  const track = state.currentTrack;
  if (!track || isRecovering || recoverAttempts >= 2) return false;

  isRecovering = true;
  recoverAttempts += 1;
  const token = ++playToken;
  const targetTime = Number.isFinite(resumeAt) && resumeAt > 0.5 ? resumeAt : 0;

  setBuffering(true, 'reconectando...');
  try {
    ensureAudioAnalyser();
    const rawUrl = await GetStreamURL(track.id, track.streamUrl || '');
    if (token !== playToken) return false;

    audio.src = withCacheBuster(rawUrl);
    audio.load();

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, 15000);
      const onReady = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error('erro ao recarregar')); };
      const cleanup = () => {
        clearTimeout(timeout);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('error', onErr);
      };
      audio.addEventListener('canplay', onReady, { once: true });
      audio.addEventListener('loadedmetadata', onReady, { once: true });
      audio.addEventListener('error', onErr, { once: true });
    });

    if (token !== playToken) return false;
    if (targetTime > 0 && Number.isFinite(audio.duration) && targetTime < audio.duration - 1) {
      audio.currentTime = targetTime;
    }

    await audio.play();
    if (token !== playToken) return false;

    state.isPlaying = true;
    setBuffering(false);
    updatePlayButtonUI();
    return true;
  } catch {
    if (token === playToken) {
      state.isPlaying = false;
      setBuffering(false);
      updatePlayButtonUI();
    }
    return false;
  } finally {
    isRecovering = false;
  }
}

async function playFromList(list, index, closeDrawer = true) {
  const track = list[index];
  if (!track) return;

  if (state.jam.active) {
    if (closeDrawer) {
      state.drawerOpen = false;
      updateDrawersUI();
    }
    if (list === state.queue) {
      sendJamAction({ type: 'queue_jump', index });
    } else {
      sendJamAction({ type: 'play_now', track: sanitizeTrackForQueue(track) });
    }
    return;
  }

  const token = ++playToken;
  clearStallWatchdog();
  resetBPMDetector();
  recoverAttempts = 0;
  isRecovering = false;
  pausedAt = 0;
  lastFormattedSec = -1;

  state.queue = list === state.queue
    ? list
    : list.map((item) => ({ ...item, uid: item.uid || makeTrackUID(item) }));
  state.currentTrack = state.queue[index];
  state.currentIndex = index;
  state.isPlaying = false;
  if (closeDrawer) {
    state.drawerOpen = false;
    updateDrawersUI();
  }

  document.documentElement.style.setProperty('--progress-pct', '0%');
  const slider = document.getElementById('progress-slider');
  if (slider) slider.value = '0';
  const curEl = document.getElementById('time-current');
  const durEl = document.getElementById('time-duration');
  if (curEl) curEl.textContent = '0:00';
  if (durEl) durEl.textContent = formatTime(track.duration || 0);

  updateStageMetaUI();
  updatePlayButtonUI();
  updateActiveTrackRowDOM();
  updateQueueBadgeUI();
  renderQueueDrawer();
  setBuffering(true, 'carregando');
  loadLyricsForCurrent();

  try {
    ensureAudioAnalyser();
    const streamUrl = await GetStreamURL(track.id, track.streamUrl || '');
    if (token !== playToken) return;

    audio.pause();
    audio.src = streamUrl;
    audio.load();
    await audio.play();
    if (token !== playToken) return;

    state.isPlaying = true;
    setBuffering(false);
    updatePlayButtonUI();
    RecordPlay(track).catch(() => {});
  } catch (err) {
    if (token !== playToken || err?.name === 'AbortError') return;
    const recovered = await recoverCurrentStream(0);
    if (recovered) {
      RecordPlay(track).catch(() => {});
    } else if (token === playToken) {
      state.isPlaying = false;
      setBuffering(false);
      updatePlayButtonUI();
      showToast(`Erro ao tocar: ${err?.message || err}`);
    }
  }
}

async function togglePlay() {
  if (!state.currentTrack) {
    state.drawerOpen = true;
    updateDrawersUI();
    return;
  }

  if (state.jam.active) {
    sendJamAction({
      type: 'toggle_play',
      is_playing: audio.paused,
      position: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
    });
    return;
  }

  if (audio.paused) {
    ensureAudioAnalyser();
    const savedTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const pausedMs = pausedAt ? Date.now() - pausedAt : 0;
    const isRemote = !state.currentTrack.offline && !audio.src.includes('/offline/');

    if (!audio.src || audio.error || audio.networkState === HTMLMediaElement.NETWORK_NO_SOURCE || (isRemote && pausedMs > 45000)) {
      recoverAttempts = 0;
      const ok = await recoverCurrentStream(savedTime);
      if (!ok) showToast('Não foi possível retomar o áudio.');
      return;
    }

    const token = playToken;
    setBuffering(true, 'retomando');
    try {
      await audio.play();
      if (token !== playToken) return;
      state.isPlaying = true;
      pausedAt = 0;
      setBuffering(false);
      updatePlayButtonUI();
      scheduleStallWatchdog(token);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      recoverAttempts = 0;
      const ok = await recoverCurrentStream(savedTime);
      if (!ok) {
        setBuffering(false);
        showToast('Erro ao retomar reprodução.');
      }
    }
  } else {
    clearStallWatchdog();
    pausedAt = Date.now();
    audio.pause();
  }
}

function playNext(fromEnded = false) {
  if (state.jam.active) {
    if (!fromEnded || state.jam.host === getDisplayName()) {
      sendJamAction({ type: 'next' });
    }
    return;
  }

  if (state.queue.length === 0) return;
  if (fromEnded && state.repeat === 'one') {
    audio.currentTime = 0;
    audio.play().catch(() => recoverCurrentStream(0));
    return;
  }
  if (state.shuffle && state.queue.length > 1) {
    let next = state.currentIndex;
    while (next === state.currentIndex) {
      next = Math.floor(Math.random() * state.queue.length);
    }
    playFromList(state.queue, next, false);
    return;
  }
  const next = state.currentIndex + 1;
  if (next >= state.queue.length) {
    if (fromEnded && state.repeat === 'off') {
      state.isPlaying = false;
      updatePlayButtonUI();
      return;
    }
    playFromList(state.queue, 0, false);
  } else {
    playFromList(state.queue, next, false);
  }
}

function playPrev() {
  if (state.jam.active) {
    if (audio.currentTime > 3) sendJamAction({ type: 'seek', position: 0 });
    else sendJamAction({ type: 'prev' });
    return;
  }
  if (state.queue.length === 0) return;
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  const prev = (state.currentIndex - 1 + state.queue.length) % state.queue.length;
  playFromList(state.queue, prev, false);
}

audio.addEventListener('waiting', () => {
  if (!audio.paused) {
    setBuffering(true, 'carregando');
    scheduleStallWatchdog(playToken);
  }
});
audio.addEventListener('stalled', () => {
  if (!audio.paused) {
    setBuffering(true, 'reconectando');
    scheduleStallWatchdog(playToken);
  }
});
audio.addEventListener('playing', () => {
  clearStallWatchdog();
  recoverAttempts = 0;
  pausedAt = 0;
  setBuffering(false);
  state.isPlaying = true;
  updatePlayButtonUI();
  window.__chafyNotifyMedia?.(state.currentTrack, true);
});
audio.addEventListener('canplay', () => {
  if (!isRecovering) setBuffering(false);
});
audio.addEventListener('pause', () => {
  clearStallWatchdog();
  if (!pausedAt) pausedAt = Date.now();
  setBuffering(false);
  state.isPlaying = false;
  updatePlayButtonUI();
  window.__chafyNotifyMedia?.(state.currentTrack, false);
});
audio.addEventListener('error', () => {
  if (isRecovering || !state.currentTrack || !audio.src) return;
  const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  if (state.isPlaying || !audio.paused) {
    recoverCurrentStream(resumeAt);
  }
});
audio.addEventListener('ended', () => {
  clearStallWatchdog();
  const expectedDur = state.currentTrack?.duration || 0;
  if (expectedDur > 20 && audio.currentTime > 2 && audio.currentTime < expectedDur - 12 && recoverAttempts < 2 && !state.currentTrack?.offline) {
    recoverCurrentStream(audio.currentTime);
    return;
  }
  playNext(true);
});
audio.addEventListener('timeupdate', () => {
  if (!isSeeking) {
    const curSec = Math.floor(audio.currentTime);
    if (curSec !== lastFormattedSec) {
      lastFormattedSec = curSec;
      const curEl = document.getElementById('time-current');
      if (curEl) curEl.textContent = formatTime(audio.currentTime);
    }

    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const pct = (audio.currentTime / audio.duration) * 100;
      const slider = document.getElementById('progress-slider');
      const durEl = document.getElementById('time-duration');
      if (durEl && durEl.dataset.d !== String(Math.floor(audio.duration))) {
        durEl.dataset.d = String(Math.floor(audio.duration));
        durEl.textContent = formatTime(audio.duration);
      }
      if (slider) slider.value = String(pct);
      document.documentElement.style.setProperty('--progress-pct', `${pct.toFixed(2)}%`);
    }
  }
  syncLyricsHighlight();
});

// Atalhos globais de teclado
window.addEventListener('keydown', (e) => {
  if (state.view !== 'player') return;
  const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
  if (e.key === 'Escape') {
    if (state.modal) {
      if (!state.modal.forced) {
        state.modal = null;
        renderModal();
      }
      return;
    }
    if (state.drawerOpen || state.queueOpen) {
      state.drawerOpen = false;
      state.queueOpen = false;
      updateDrawersUI();
    }
  }
  if (!typing && e.code === 'Space') {
    e.preventDefault();
    togglePlay();
  }
  if (!typing && e.key.toLowerCase() === 'q') {
    state.queueOpen = !state.queueOpen;
    if (state.queueOpen) state.drawerOpen = false;
    updateDrawersUI();
    renderQueueDrawer();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    state.queueOpen = false;
    state.drawerOpen = true;
    state.tab = 'search';
    updateDrawerTabsUI();
    renderDrawerBody();
    updateDrawersUI();
  }
});

// --- Ações da Biblioteca ---
async function openPlaylistsTab() {
  state.tab = 'playlists';
  state.isLoadingDrawer = true;
  state.loadingLabel = 'carregando playlists...';
  updateDrawerTabsUI();
  renderDrawerBody();

  try {
    state.playlists = (await ListPlaylists()) || [];
  } catch (err) {
    showToast(`Erro ao listar playlists: ${err}`);
  } finally {
    state.isLoadingDrawer = false;
    renderDrawerBody();
  }
}

async function openPlaylistDetail(playlistId) {
  state.tab = 'playlist_detail';
  state.isLoadingDrawer = true;
  state.loadingLabel = 'abrindo playlist...';
  updateDrawerTabsUI();
  renderDrawerBody();

  try {
    const [detail, syncInfo] = await Promise.all([
      GetPlaylist(playlistId),
      GetPlaylistSyncInfo(playlistId).catch(() => ({ linked: false, source_url: '', last_synced: 0 })),
    ]);
    state.activePlaylist = detail.playlist;
    state.activePlaylistTracks = detail.tracks || [];
    state.activePlaylistSync = syncInfo;
  } catch (err) {
    showToast(`Erro ao abrir playlist: ${err}`);
    state.tab = 'playlists';
  } finally {
    state.isLoadingDrawer = false;
    renderDrawerBody();
  }
}

async function openOfflineTab() {
  state.tab = 'offline';
  state.isLoadingDrawer = true;
  state.loadingLabel = 'lendo músicas offline...';
  updateDrawerTabsUI();
  renderDrawerBody();

  try {
    state.offlineTracks = (await ListOfflineTracks()) || [];
  } catch (err) {
    showToast(`Erro ao carregar offline: ${err}`);
  } finally {
    state.isLoadingDrawer = false;
    renderDrawerBody();
  }
}

async function openDiscoverTab(forceRefresh = false) {
  state.tab = 'discover';
  state.isLoadingDrawer = true;
  state.loadingLabel = forceRefresh ? 'gerando novas descobertas...' : 'carregando descobertas...';
  updateDrawerTabsUI();
  renderDrawerBody();

  try {
    const [disc, recent] = await Promise.all([
      GetDiscover(forceRefresh),
      GetRecentHistory().catch(() => []),
    ]);
    state.discoverTracks = disc?.tracks || [];
    state.discoverBasedOn = disc?.based_on || [];
    state.recentTracks = recent || [];
    if (forceRefresh) showToast('Descobertas renovadas!');
  } catch (err) {
    showToast(`Erro ao gerar descobertas: ${err}`);
  } finally {
    state.isLoadingDrawer = false;
    renderDrawerBody();
  }
}

async function runSyncForActivePlaylist() {
  const pl = state.activePlaylist;
  if (!pl) return;
  setBuffering(true, 'sincronizando faixas novas...');
  try {
    const res = await SyncPlaylist(pl.id);
    state.activePlaylistTracks = res.tracks || [];
    renderDrawerBody();
    showToast(res.added > 0 ? `+${res.added} faixas novas sincronizadas!` : 'Playlist já está atualizada!');
  } catch (err) {
    showToast(`Erro ao sincronizar: ${err}`);
  } finally {
    setBuffering(false);
  }
}

async function handleDownloadTrack(track) {
  if (!track || state.downloadingIds.has(track.id)) return;
  state.downloadingIds.add(track.id);
  setBuffering(true, 'baixando faixa');
  updateStageMetaUI();
  renderDrawerBody();

  try {
    await DownloadTrack(track);
    track.offline = true;
    if (state.currentTrack && state.currentTrack.id === track.id) {
      state.currentTrack.offline = true;
    }
    showToast(`Baixada para Offline: ${track.title}`);
    state.offlineTracks = (await ListOfflineTracks()) || [];
  } catch (err) {
    showToast(`Falha no download: ${err}`);
  } finally {
    state.downloadingIds.delete(track.id);
    setBuffering(false);
    updateStageMetaUI();
    renderDrawerBody();
  }
}

async function handleDownloadPlaylist(pl, tracks) {
  if (!pl || !Array.isArray(tracks) || tracks.length === 0) {
    return showToast('Playlist vazia.');
  }

  // Se já estiver baixando essa playlist, o clique solicita cancelamento
  if (state.playlistDownload && state.playlistDownload.playlistId === pl.id) {
    state.playlistDownload.cancelRequested = true;
    showToast('Cancelando downloads restantes...');
    renderDrawerBody();
    return;
  }

  if (state.playlistDownload) {
    return showToast('Já existe um download de playlist em andamento.');
  }

  const pending = tracks.filter((t) => t && !t.offline && !state.downloadingIds.has(t.id));
  if (pending.length === 0) {
    return showToast('Todas as músicas desta playlist já estão disponíveis offline!');
  }

  const job = {
    playlistId: pl.id,
    done: 0,
    total: pending.length,
    failed: 0,
    cancelRequested: false,
  };
  state.playlistDownload = job;
  setBuffering(true, `baixando playlist 0/${job.total}`);
  renderDrawerBody();

  let cursor = 0;
  const concurrency = 2;

  async function worker() {
    while (true) {
      if (job.cancelRequested) break;
      const idx = cursor++;
      if (idx >= pending.length) break;
      const track = pending[idx];
      if (!track || track.offline) continue;

      state.downloadingIds.add(track.id);
      renderDrawerBody();
      try {
        const res = await DownloadTrack(track);
        if (res && res.id) track.id = res.id;
        track.offline = true;
        if (state.currentTrack && (state.currentTrack.id === track.id || (track.rowId && state.currentTrack.rowId === track.rowId))) {
          state.currentTrack.offline = true;
        }
      } catch {
        job.failed++;
      } finally {
        state.downloadingIds.delete(track.id);
        job.done++;
        setBuffering(true, `baixando playlist ${job.done}/${job.total}`);
        updateStageMetaUI();
        renderDrawerBody();
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
    try {
      state.offlineTracks = (await ListOfflineTracks()) || [];
    } catch {}

    const okCount = job.done - job.failed;
    if (job.cancelRequested) {
      showToast(`Download cancelado (${okCount}/${job.total} faixas baixadas).`);
    } else if (job.failed > 0) {
      showToast(`${okCount}/${job.total} faixas baixadas (${job.failed} falharam).`);
    } else {
      showToast(`Playlist baixada para Offline! (${okCount} faixas)`);
    }
  } finally {
    state.playlistDownload = null;
    setBuffering(false);
    updateStageMetaUI();
    renderDrawerBody();
  }
}

async function openAddToPlaylistModal(track) {
  if (!track) return showToast('Nenhuma música selecionada.');
  try {
    state.playlists = (await ListPlaylists()) || [];
  } catch {}
  state.modal = { type: 'add_to_pl', track };
  renderModal();
}

function openJamAction() {
  if (!state.isAuthenticated) {
    state.modal = { type: 'jam_login_required' };
    renderModal();
    return;
  }
  if (state.jam.active) {
    state.drawerOpen = false;
    state.queueOpen = !state.queueOpen;
    updateDrawersUI();
    renderQueueDrawer();
    return;
  }
  state.modal = { type: 'jam_hub', subtab: 'create' };
  renderModal();
}

// --- Telas de Auth (fundo escuro dedicado + nome de usuário) ---
function renderLogin() {
  stopVisualizerLoop();
  app.innerHTML = `
    <div class="auth-bg-dark"></div>
    <div class="auth-shell">
      <div class="auth-topbar">${winControlsHTML}</div>
      <div class="auth-body">
        <div class="auth-art">
          <img src="${chafyGirl}" alt="Chafy" />
        </div>
        <form class="auth-card" id="login-form">
          <h1>Chafy</h1>
          <input class="auth-input" type="text" id="login-identifier" placeholder="Usuário ou email" required />
          <input class="auth-input" type="password" id="login-pass" placeholder="Senha" required />
          <div class="auth-links">
            <button type="button" class="auth-link" id="btn-guest">Continuar sem login.</button>
            <button type="button" class="auth-link" id="btn-go-register">Cadastrar.</button>
          </div>
          <button type="submit" class="auth-submit">Entrar</button>
        </form>
      </div>
    </div>
  `;

  bindWindowControls();
  applyVisualSettings();
  document.getElementById('btn-go-register').onclick = () => { state.view = 'register'; render(); };
  document.getElementById('btn-guest').onclick = () => {
    state.userId = null;
    state.user = 'Convidado';
    state.isAuthenticated = false;
    state.view = 'player';
    state.drawerOpen = !state.currentTrack;
    render();
  };
  document.getElementById('login-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const user = await Login(
        document.getElementById('login-identifier').value,
        document.getElementById('login-pass').value
      );
      state.userId = user.id;
      state.isAuthenticated = true;
      state.view = 'player';

      if (user.username) {
        state.user = user.username;
        state.drawerOpen = !state.currentTrack;
        render();
      } else {
        state.user = 'Usuário';
        state.drawerOpen = false;
        render();
        state.modal = { type: 'set_username', forced: true };
        renderModal();
      }
    } catch (err) {
      alert(err);
    }
  };
}

function renderRegister() {
  stopVisualizerLoop();
  app.innerHTML = `
    <div class="auth-bg-dark"></div>
    <div class="auth-shell">
      <div class="auth-topbar">${winControlsHTML}</div>
      <div class="auth-body">
        <div class="auth-art">
          <img src="${chafyGirl}" alt="Chafy" />
        </div>
        <form class="auth-card" id="register-form">
          <h1>Criar conta</h1>
          <input class="auth-input" type="text" id="reg-username" placeholder="Nome de usuário" minlength="2" maxlength="24" required />
          <input class="auth-input" type="email" id="reg-email" placeholder="Email" required />
          <input class="auth-input" type="password" id="reg-pass" placeholder="Senha" required />
          <input class="auth-input" type="password" id="reg-pass2" placeholder="Confirmar senha" required />
          <div class="auth-links">
            <button type="button" class="auth-link" id="btn-guest">Continuar sem login.</button>
            <button type="button" class="auth-link" id="btn-go-login">Já tenho conta.</button>
          </div>
          <button type="submit" class="auth-submit">Cadastrar</button>
        </form>
      </div>
    </div>
  `;

  bindWindowControls();
  applyVisualSettings();
  document.getElementById('btn-go-login').onclick = () => { state.view = 'login'; render(); };
  document.getElementById('btn-guest').onclick = () => {
    state.userId = null;
    state.user = 'Convidado';
    state.isAuthenticated = false;
    state.view = 'player';
    state.drawerOpen = !state.currentTrack;
    render();
  };
  document.getElementById('register-form').onsubmit = async (e) => {
    e.preventDefault();
    const p1 = document.getElementById('reg-pass').value;
    const p2 = document.getElementById('reg-pass2').value;
    if (p1 !== p2) return alert('As senhas não coincidem.');
    try {
      const user = await Register(
        document.getElementById('reg-username').value,
        document.getElementById('reg-email').value,
        p1
      );
      state.userId = user.id;
      state.user = user.username;
      state.isAuthenticated = true;
      state.view = 'player';
      state.drawerOpen = !state.currentTrack;
      render();
    } catch (err) {
      alert(err);
    }
  };
}

// --- Gaveta Direita: Fila Visual + Jam ---
function renderQueueDrawer() {
  const body = document.getElementById('queue-body');
  if (!body) return;

  const upcoming = state.queue
    .map((t, idx) => ({ track: t, idx }))
    .filter(({ idx }) => idx > state.currentIndex);

  const jamSectionHTML = state.jam.active
    ? `
      <div class="jam-banner">
        <div class="jam-banner-top">
          <div class="jam-room-title">
            <span class="live-dot"></span>
            <span>${escapeHTML(state.jam.name)}</span>
          </div>
          <button class="jam-code-chip" id="btn-copy-jam-code" title="Clique para copiar o código">
            <span>#${escapeHTML(state.jam.code)}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
          </button>
        </div>
        <div class="jam-members-row">
          <div class="jam-avatars">
            ${state.jam.members.map((m) => `
              <span class="jam-member-chip">
                <span class="jam-avatar">${escapeHTML(m.slice(0, 1))}</span>
                <span>${escapeHTML(m)}</span>
                ${m === state.jam.host ? '<span class="jam-host-crown" title="Host">★</span>' : ''}
              </span>
            `).join('')}
          </div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <button class="aura-btn" id="btn-jam-resync" style="font-size:11px;">Sincronizar agora</button>
          <button class="aura-btn danger" id="btn-leave-jam" style="font-size:11px;">Sair da Jam</button>
        </div>
      </div>
    `
    : `
      <div class="pref-card" style="flex-direction:row; align-items:center; justify-content:space-between;">
        <div>
          <div style="font-size:13px; color:#fff; font-weight:500;">Ouvir junto com amigos</div>
          <div class="pref-sub">${state.isAuthenticated ? 'Crie uma Jam ou entre por código' : 'Faça login para liberar a Jam'}</div>
        </div>
        <button class="aura-btn primary" id="btn-queue-open-jam">Abrir Jam</button>
      </div>
    `;

  const nowPlayingHTML = state.currentTrack
    ? `
      <div>
        <div class="section-bar"><span class="section-label">Tocando agora</span></div>
        <div class="queue-now-card">
          ${state.currentTrack.thumbnail
            ? `<img class="queue-now-cover" src="${escapeHTML(state.currentTrack.thumbnail)}" alt="" />`
            : `<div class="queue-now-cover" style="display:flex;align-items:center;justify-content:center;color:var(--text-muted);">♫</div>`
          }
          <div class="queue-now-meta">
            <div class="queue-now-title">${escapeHTML(state.currentTrack.title)}</div>
            <div class="queue-now-artist">${escapeHTML(state.currentTrack.artist || 'Desconhecido')}</div>
            ${state.jam.active && state.currentTrack.addedBy
              ? `<span class="added-by-pill">por ${escapeHTML(state.currentTrack.addedBy)}</span>`
              : ''}
          </div>
          <div id="queue-now-eq" class="eq-bars ${state.isPlaying ? 'playing' : ''}">
            <span></span><span></span><span></span>
          </div>
        </div>
      </div>
    `
    : '';

  const upcomingHTML = `
    <div>
      <div class="section-bar">
        <span class="section-label">A seguir · ${upcoming.length}</span>
        ${upcoming.length > 0 ? `<button class="aura-btn" id="btn-clear-queue" style="padding:4px 10px; font-size:11px;">Limpar</button>` : ''}
      </div>
      ${upcoming.length === 0
        ? `<div class="drawer-empty" style="padding:26px 10px;">
            A fila está vazia.<br/>Clique no ícone <strong>+ Fila</strong> em qualquer música da Biblioteca para adicionar aqui.
          </div>`
        : `<div class="queue-list">
            ${upcoming.map(({ track, idx }, pos) => `
              <div class="queue-item" data-q-jump="${idx}">
                <span class="queue-num">${pos + 1}</span>
                <img class="track-thumb" style="width:38px;height:38px;" loading="lazy" src="${escapeHTML(track.thumbnail || '')}" alt="" onerror="this.style.visibility='hidden'" />
                <div class="track-row-meta">
                  <div class="track-row-title">${escapeHTML(track.title)}</div>
                  <div class="track-row-sub">
                    <span>${escapeHTML(track.artist || 'Desconhecido')}</span>
                    ${state.jam.active && track.addedBy ? `<span class="added-by-pill" style="margin-top:0;">${escapeHTML(track.addedBy)}</span>` : ''}
                  </div>
                </div>
                <span class="track-duration">${formatTime(track.duration)}</span>
                <button class="mini-btn" data-q-remove="${idx}" title="Remover da fila">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>
            `).join('')}
          </div>`
      }
    </div>
  `;

  body.innerHTML = `<div class="prefs-stack">${jamSectionHTML}${nowPlayingHTML}${upcomingHTML}</div>`;

  document.getElementById('btn-copy-jam-code')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(state.jam.code).catch(() => {});
    showToast(`Código ${state.jam.code} copiado!`);
  });
  document.getElementById('btn-leave-jam')?.addEventListener('click', () => leaveJam(false));
  document.getElementById('btn-jam-resync')?.addEventListener('click', () => {
    sendJamAction({ type: 'sync' });
    showToast('Sincronizando com a sala...');
  });
  document.getElementById('btn-queue-open-jam')?.addEventListener('click', () => openJamAction());
  document.getElementById('btn-clear-queue')?.addEventListener('click', () => clearUpcomingQueue());

  body.querySelectorAll('[data-q-jump]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      playFromList(state.queue, Number(el.dataset.qJump), false);
    });
  });
  body.querySelectorAll('[data-q-remove]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeFromQueueAt(Number(btn.dataset.qRemove));
    });
  });
}

// --- Conteúdo da Gaveta Esquerda (Biblioteca) ---
function updateDrawerTabsUI() {
  document.querySelectorAll('[data-drawer-tab]').forEach((el) => {
    const t = el.dataset.drawerTab;
    const active = state.tab === t || (t === 'playlists' && state.tab === 'playlist_detail');
    el.classList.toggle('active', active);
  });
}

function renderTrackListHTML(tracks, mode = 'search') {
  return `
    <div class="track-list">
      ${tracks.map((t, idx) => {
        const active = state.currentTrack && state.currentTrack.id === t.id && (mode !== 'playlist' || state.currentTrack.rowId === t.rowId);
        const downloading = state.downloadingIds.has(t.id);
        return `
          <div class="track-row ${active ? 'active' : ''}" data-play-idx="${idx}" data-track-id="${escapeHTML(t.id)}" data-row-id="${t.rowId || ''}">
            <img class="track-thumb" loading="lazy" src="${escapeHTML(t.thumbnail || '')}" alt="" onerror="this.style.visibility='hidden'" />
            <div class="track-row-meta">
              <div class="track-row-title">${escapeHTML(t.title)}</div>
              <div class="track-row-sub">
                <span>${escapeHTML(t.artist || 'Desconhecido')}</span>
                ${t.offline ? '<span class="source-badge offline">OFFLINE</span>' : ''}
              </div>
            </div>
            <div class="track-row-actions">
              <button class="mini-btn" data-queue-idx="${idx}" title="${state.jam.active ? 'Adicionar à fila da Jam' : 'Adicionar à fila'}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="3" y1="6" x2="15" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="11" y2="18"/>
                  <line x1="18" y1="13" x2="18" y2="21"/><line x1="14" y1="17" x2="22" y2="17"/>
                </svg>
              </button>
              ${mode !== 'offline' ? `
                <button class="mini-btn" data-add-idx="${idx}" title="Adicionar à playlist">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>
                </button>
                <button class="mini-btn ${t.offline ? 'done' : ''}" data-dl-idx="${idx}" title="${t.offline ? 'Já disponível offline' : 'Baixar para offline'}">
                  ${downloading
                    ? `<img src="${loadingGif}" alt="" style="width:16px;height:16px;object-fit:contain;" />`
                    : (t.offline
                      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg>'
                      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>')
                  }
                </button>
              ` : `
                <button class="mini-btn" data-del-offline="${idx}" title="Remover arquivo offline">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/></svg>
                </button>
              `}
              ${mode === 'playlist' ? `
                <button class="mini-btn" data-rem-pl="${idx}" title="Remover da playlist">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              ` : ''}
            </div>
            <span class="track-duration">${formatTime(t.duration)}</span>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function bindTrackListEvents(container, tracks, mode) {
  container.querySelectorAll('[data-play-idx]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      playFromList(tracks, Number(el.dataset.playIdx), true);
    });
  });

  container.querySelectorAll('[data-queue-idx]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      addTrackToQueue(tracks[Number(btn.dataset.queueIdx)]);
    });
  });

  container.querySelectorAll('[data-add-idx]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openAddToPlaylistModal(tracks[Number(btn.dataset.addIdx)]);
    });
  });

  container.querySelectorAll('[data-dl-idx]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleDownloadTrack(tracks[Number(btn.dataset.dlIdx)]);
    });
  });

  if (mode === 'offline') {
    container.querySelectorAll('[data-del-offline]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const t = tracks[Number(btn.dataset.delOffline)];
        if (!t) return;
        await DeleteOfflineTrack(t.id);
        showToast('Faixa removida do offline.');
        openOfflineTab();
      });
    });
  }

  if (mode === 'playlist') {
    container.querySelectorAll('[data-rem-pl]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const t = tracks[Number(btn.dataset.remPl)];
        if (!t || !state.activePlaylist) return;
        try {
          await RemoveTrackFromPlaylist(state.activePlaylist.id, t.rowId);
          state.activePlaylistTracks = state.activePlaylistTracks.filter((x) => x.rowId !== t.rowId);
          renderDrawerBody();
          showToast('Removida da playlist.');
        } catch (err) {
          showToast(`Erro: ${err}`);
        }
      });
    });
  }
}

function renderCustomizeTab(container) {
  const s = state.settings;
  const wpPreviewUrl = state.customWallpaperURL || defaultBgImg;
  const wpLabel = state.customWallpaperURL ? 'Wallpaper personalizado' : 'Wallpaper padrão';

  container.innerHTML = `
    <div class="prefs-stack">
      <div class="pref-card">
        <div class="pref-card-title">Wallpaper</div>
        <div class="wp-preview" style="background-image:url('${wpPreviewUrl}')">
          <span class="wp-preview-badge">${wpLabel}</span>
        </div>
        <div style="display:flex; gap:8px;">
          <button class="aura-btn primary" id="btn-pick-wp" style="flex:1;">Escolher imagem / GIF</button>
          <button class="aura-btn" id="btn-reset-wp">Padrão</button>
        </div>

        <label class="pref-row">
          <div>
            <div>Capa da música como fundo</div>
            <div class="pref-sub">Troca o papel de parede conforme a faixa</div>
          </div>
          <span class="toggle-switch">
            <input type="checkbox" id="chk-cover-bg" ${s.useCoverAsBg ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </span>
        </label>

        <div class="pref-slider-row">
          <div class="pref-slider-head">
            <span>Desfoque do fundo</span>
            <span id="val-blur">${s.bgBlur}px</span>
          </div>
          <input type="range" class="aura-slider" id="rng-blur" min="0" max="40" value="${s.bgBlur}" />
        </div>

        <div class="pref-slider-row">
          <div class="pref-slider-head">
            <span>Brilho do fundo</span>
            <span id="val-bright">${s.bgBrightness}%</span>
          </div>
          <input type="range" class="aura-slider" id="rng-bright" min="20" max="95" value="${s.bgBrightness}" />
        </div>
      </div>

      <div class="pref-card">
        <div class="pref-card-title">Cores & Efeitos</div>
        <label class="pref-row">
          <div>
            <div>Visualizador & Widgets</div>
            <div class="pref-sub">Espectro de barras, disco giratório, BPM e próxima faixa</div>
          </div>
          <span class="toggle-switch">
            <input type="checkbox" id="chk-viz" ${!s.hideVisualizer ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </span>
        </label>

        <label class="pref-row">
          <div>
            <div>Cores dinâmicas da música</div>
            <div class="pref-sub">Adapta o brilho e visualizador pela capa</div>
          </div>
          <span class="toggle-switch">
            <input type="checkbox" id="chk-dyn-color" ${s.dynamicColors ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </span>
        </label>

        <div>
          <div class="pref-sub" style="margin-bottom:7px;">Cor de destaque padrão / manual</div>
          <div class="swatch-row">
            ${PRESET_ACCENTS.map((hex) => `
              <button type="button" class="swatch-btn ${s.customAccent.toLowerCase() === hex ? 'active' : ''}" data-swatch="${hex}" style="background:${hex};" title="${hex}"></button>
            `).join('')}
            <input type="color" id="inp-custom-color" value="${escapeHTML(s.customAccent)}" title="Escolher cor livre" style="width:26px; height:26px; border:none; background:transparent; cursor:pointer; padding:0;" />
          </div>
        </div>

        <label class="pref-row">
          <div>
            <div>Miku dançando</div>
            <div class="pref-sub">Exibe no canto enquanto a música toca</div>
          </div>
          <span class="toggle-switch">
            <input type="checkbox" id="chk-miku" ${s.showMiku ? 'checked' : ''} />
            <span class="toggle-track"></span>
          </span>
        </label>
      </div>

      <div class="pref-card">
        <div class="pref-card-title">Servidor AuraHiFi</div>
        <form id="form-server-url" style="display:flex; gap:6px;">
          <input class="modal-input" id="inp-server-url" type="url" value="${escapeHTML(state.serverURL)}" placeholder="https://musica.ai-uta.online" required />
          <button type="submit" class="aura-btn">Salvar</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('btn-pick-wp').onclick = async () => {
    try {
      const url = await PickWallpaper();
      if (!url) return;
      state.customWallpaperURL = url;
      state.settings.useCoverAsBg = false;
      await SaveSettings(state.settings);
      applyVisualSettings();
      renderDrawerBody();
      showToast('Wallpaper atualizado!');
    } catch (err) {
      showToast(`Erro: ${err}`);
    }
  };
  document.getElementById('btn-reset-wp').onclick = async () => {
    try {
      await ResetWallpaper();
      state.customWallpaperURL = '';
      applyVisualSettings();
      renderDrawerBody();
      showToast('Wallpaper restaurado para o padrão.');
    } catch (err) {
      showToast(`Erro: ${err}`);
    }
  };
  document.getElementById('chk-cover-bg').onchange = (e) => {
    state.settings.useCoverAsBg = e.target.checked;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('rng-blur').oninput = (e) => {
    state.settings.bgBlur = Number(e.target.value);
    document.getElementById('val-blur').textContent = `${state.settings.bgBlur}px`;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('rng-bright').oninput = (e) => {
    state.settings.bgBrightness = Number(e.target.value);
    document.getElementById('val-bright').textContent = `${state.settings.bgBrightness}%`;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('chk-viz').onchange = (e) => {
    state.settings.hideVisualizer = !e.target.checked;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('chk-dyn-color').onchange = (e) => {
    state.settings.dynamicColors = e.target.checked;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('chk-miku').onchange = (e) => {
    state.settings.showMiku = e.target.checked;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  container.querySelectorAll('[data-swatch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.customAccent = btn.dataset.swatch;
      state.settings.dynamicColors = false;
      applyVisualSettings();
      persistSettingsDebounced();
      renderDrawerBody();
    });
  });
  document.getElementById('inp-custom-color').oninput = (e) => {
    state.settings.customAccent = e.target.value;
    state.settings.dynamicColors = false;
    const dynChk = document.getElementById('chk-dyn-color');
    if (dynChk) dynChk.checked = false;
    applyVisualSettings();
    persistSettingsDebounced();
  };
  document.getElementById('form-server-url').onsubmit = async (e) => {
    e.preventDefault();
    const val = document.getElementById('inp-server-url').value.trim();
    try {
      await SetServerURL(val);
      state.serverURL = await GetServerURL();
      showToast('URL do servidor salva!');
    } catch (err) {
      showToast(`Erro: ${err}`);
    }
  };
}

function renderDrawerBody() {
  const container = document.getElementById('drawer-body');
  if (!container) return;

  if (state.isLoadingDrawer) {
    container.innerHTML = animeLoaderHTML(state.loadingLabel);
    return;
  }

  if (state.tab === 'customize') {
    renderCustomizeTab(container);
    return;
  }

  if (state.tab === 'discover') {
    const basedText = state.discoverBasedOn.length
      ? `Baseado em: ${state.discoverBasedOn.join(', ')}`
      : 'Baseado no que você ouve e nas suas playlists';

    container.innerHTML = `
      <div class="prefs-stack">
        <div>
          <div class="section-bar">
            <div style="min-width:0; flex:1;">
              <div class="section-label">Descobertas do Chafy</div>
              <div class="pref-sub">${escapeHTML(basedText)}</div>
            </div>
            <button class="aura-btn primary" id="btn-refresh-discover">Renovar</button>
          </div>
          ${state.discoverTracks.length === 0
            ? `<div class="drawer-empty" style="padding:20px 10px;">Ouça algumas músicas ou importe uma playlist para o Chafy montar suas recomendações.</div>`
            : `<div id="discover-list-slot">${renderTrackListHTML(state.discoverTracks, 'search')}</div>`
          }
        </div>

        ${state.recentTracks.length > 0 ? `
          <div>
            <div class="section-bar">
              <span class="section-label">Tocadas recentemente · ${state.recentTracks.length}</span>
            </div>
            <div id="recent-list-slot">${renderTrackListHTML(state.recentTracks, 'search')}</div>
          </div>
        ` : ''}
      </div>
    `;

    document.getElementById('btn-refresh-discover').onclick = () => openDiscoverTab(true);
    const discSlot = document.getElementById('discover-list-slot');
    if (discSlot) bindTrackListEvents(discSlot, state.discoverTracks, 'search');
    const recSlot = document.getElementById('recent-list-slot');
    if (recSlot) bindTrackListEvents(recSlot, state.recentTracks, 'search');
    return;
  }

  if (state.tab === 'search') {
    if (state.results.length === 0) {
      container.innerHTML = `
        <div class="drawer-empty">
          Digite o nome de uma música, artista ou cole um link do Spotify acima e aperte <strong>Enter</strong>.
        </div>
      `;
      return;
    }
    container.innerHTML = `
      <div class="section-bar">
        <span class="section-label">Resultados · ${state.results.length}</span>
      </div>
      ${renderTrackListHTML(state.results, 'search')}
    `;
    bindTrackListEvents(container, state.results, 'search');
    return;
  }

  if (state.tab === 'playlists') {
    container.innerHTML = `
      <div class="section-bar">
        <span class="section-label">Playlists</span>
        <div style="display:flex; gap:5px;">
          <button class="aura-btn" id="btn-sync-all-pl" title="Atualizar playlists vinculadas">Sync</button>
          <button class="aura-btn" id="btn-import-pl">Importar</button>
          <button class="aura-btn primary" id="btn-new-pl">+ Nova</button>
        </div>
      </div>
      ${state.playlists.length === 0
        ? `<div class="drawer-empty">Nenhuma playlist ainda. Crie uma ou importe do Spotify / YouTube Music.</div>`
        : `<div class="playlist-list">
            ${state.playlists.map((p) => `
              <div class="playlist-row" data-open-pl="${p.id}">
                ${p.cover
                  ? `<img class="playlist-row-cover" loading="lazy" src="${escapeHTML(p.cover)}" alt="" />`
                  : `<div class="playlist-row-cover">♫</div>`}
                <div class="playlist-row-info">
                  <div class="playlist-name">${escapeHTML(p.name)}</div>
                  <div class="playlist-meta">${p.trackCount} faixas · ${escapeHTML(p.source || 'custom')}</div>
                </div>
              </div>
            `).join('')}
          </div>`
      }
    `;

    document.getElementById('btn-new-pl').onclick = () => { state.modal = { type: 'create_pl' }; renderModal(); };
    document.getElementById('btn-import-pl').onclick = () => { state.modal = { type: 'import_pl' }; renderModal(); };
    document.getElementById('btn-sync-all-pl').onclick = async () => {
      setBuffering(true, 'sincronizando playlists...');
      try {
        const res = await SyncAllPlaylists();
        showToast(
          res.synced_playlists === 0
            ? 'Nenhuma playlist com link vinculado ainda.'
            : `${res.synced_playlists} playlists sincronizadas (+${res.added_tracks} novas)!`
        );
        openPlaylistsTab();
      } catch (err) {
        showToast(`Erro no sync: ${err}`);
      } finally {
        setBuffering(false);
      }
    };
    container.querySelectorAll('[data-open-pl]').forEach((row) => {
      row.addEventListener('click', () => openPlaylistDetail(Number(row.dataset.openPl)));
    });
    return;
  }

  if (state.tab === 'playlist_detail' && state.activePlaylist) {
    const pl = state.activePlaylist;
    const isLinked = Boolean(state.activePlaylistSync?.linked);
    const totalTracks = state.activePlaylistTracks.length;
    const offlineCount = state.activePlaylistTracks.filter((t) => t.offline).length;
    const allOffline = totalTracks > 0 && offlineCount === totalTracks;
    const isDownloadingThis = state.playlistDownload?.playlistId === pl.id;
    const dlBtnLabel = isDownloadingThis
      ? (state.playlistDownload.cancelRequested
          ? 'Cancelando...'
          : `Baixando ${state.playlistDownload.done}/${state.playlistDownload.total} · Parar`)
      : (allOffline ? '✓ Offline' : '↓ Baixar tudo');

    container.innerHTML = `
      <div class="section-bar">
        <button class="aura-btn" id="btn-back-pl">← Voltar</button>
        <div style="display:flex; gap:5px; flex-wrap:wrap;">
          ${totalTracks > 0 ? `<button class="aura-btn ${isDownloadingThis ? 'danger' : (allOffline ? '' : 'primary')}" id="btn-dl-all-pl" ${allOffline && !isDownloadingThis ? 'disabled' : ''}>${dlBtnLabel}</button>` : ''}
          <button class="aura-btn primary" id="btn-sync-pl">${isLinked ? 'Sincronizar' : 'Vincular Sync'}</button>
          <button class="aura-btn" id="btn-refresh-covers">Capas</button>
          <button class="aura-btn danger" id="btn-del-pl">Excluir</button>
        </div>
      </div>
      <div style="display:flex; align-items:baseline; justify-content:space-between; gap:8px; margin:4px 0 12px;">
        <div style="font-family:var(--font-serif); font-size:22px; color:#fff; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
          ${escapeHTML(pl.name)}
        </div>
        ${totalTracks > 0 ? `<span style="font-family:var(--font-mono); font-size:11px; color:var(--text-secondary); flex-shrink:0;">${offlineCount}/${totalTracks} offline</span>` : ''}
      </div>
      ${totalTracks === 0
        ? `<div class="drawer-empty">Playlist vazia. Clique no + em qualquer faixa para adicionar.</div>`
        : renderTrackListHTML(state.activePlaylistTracks, 'playlist')
      }
    `;

    document.getElementById('btn-back-pl').onclick = () => openPlaylistsTab();
    const dlAllBtn = document.getElementById('btn-dl-all-pl');
    if (dlAllBtn) {
      dlAllBtn.onclick = () => handleDownloadPlaylist(pl, state.activePlaylistTracks);
    }
    document.getElementById('btn-sync-pl').onclick = () => {
      if (!state.activePlaylistSync?.linked) {
        state.modal = { type: 'link_sync', playlist: pl };
        renderModal();
        return;
      }
      runSyncForActivePlaylist();
    };
    document.getElementById('btn-refresh-covers').onclick = async () => {
      setBuffering(true, 'atualizando capas');
      try {
        state.activePlaylistTracks = (await RefreshPlaylistCovers(pl.id)) || [];
        renderDrawerBody();
        showToast('Capas atualizadas!');
      } catch (err) {
        showToast(`Erro: ${err}`);
      } finally {
        setBuffering(false);
      }
    };
    document.getElementById('btn-del-pl').onclick = async () => {
      if (!confirm(`Excluir a playlist "${pl.name}"?`)) return;
      try {
        await DeletePlaylist(pl.id);
        showToast('Playlist excluída.');
        openPlaylistsTab();
      } catch (err) {
        showToast(`Erro: ${err}`);
      }
    };
    bindTrackListEvents(container, state.activePlaylistTracks, 'playlist');
    return;
  }

  if (state.tab === 'offline') {
    container.innerHTML = `
      <div class="section-bar">
        <span class="section-label">Offline · ${state.offlineTracks.length}</span>
      </div>
      ${state.offlineTracks.length === 0
        ? `<div class="drawer-empty">Nenhuma música baixada ainda. Clique no ícone ↓ em qualquer faixa.</div>`
        : renderTrackListHTML(state.offlineTracks, 'offline')
      }
    `;
    bindTrackListEvents(container, state.offlineTracks, 'offline');
  }
}

// --- Modais ---
function renderModal() {
  document.getElementById('modal-root')?.remove();
  if (!state.modal) return;

  const root = document.createElement('div');
  root.id = 'modal-root';
  root.className = 'modal-backdrop';

  if (state.modal.type === 'set_username') {
    const forced = Boolean(state.modal.forced);
    const currentVal = state.user && state.user !== 'Usuário' && state.user !== 'Convidado' ? state.user : '';
    root.innerHTML = `
      <form class="modal-box" id="form-set-username">
        <h3>${forced ? 'Escolha seu nome de usuário' : 'Alterar nome de usuário'}</h3>
        <div style="font-size:12px; color:var(--text-secondary); line-height:1.45;">
          Esse nome aparece no player e nas salas Jam no lugar do seu e-mail.
        </div>
        <input class="modal-input" id="inp-new-username" type="text" value="${escapeHTML(currentVal)}" placeholder="Seu apelido (ex: cha)" minlength="2" maxlength="24" required autofocus />
        <div class="modal-footer">
          ${forced ? '' : '<button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>'}
          <button type="submit" class="aura-btn primary">Salvar</button>
        </div>
      </form>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal')?.addEventListener('click', () => {
      state.modal = null;
      renderModal();
    });
    document.getElementById('form-set-username').onsubmit = async (e) => {
      e.preventDefault();
      const val = document.getElementById('inp-new-username').value.trim();
      e.submitter.disabled = true;
      try {
        const updated = await UpdateUsername(state.userId, val);
        state.user = updated.username;
        state.modal = null;
        renderModal();
        const badge = document.getElementById('drawer-user-btn');
        if (badge) badge.textContent = `@${state.user}`;
        showToast(`Nome atualizado para @${state.user}`);
        if (forced && !state.currentTrack) {
          state.drawerOpen = true;
          updateDrawersUI();
        }
      } catch (err) {
        alert(err);
        e.submitter.disabled = false;
      }
    };
  } else if (state.modal.type === 'jam_login_required') {
    root.innerHTML = `
      <div class="modal-box">
        <h3>Login necessário</h3>
        <div style="font-size:13px; color:var(--text-secondary); line-height:1.5;">
          Para criar ou entrar em uma <strong>Jam</strong> com seus amigos, você precisa entrar com uma conta no Chafy.
        </div>
        <div class="modal-footer">
          <button type="button" class="aura-btn" id="btn-close-modal">Agora não</button>
          <button type="button" class="aura-btn primary" id="btn-go-auth">Fazer login</button>
        </div>
      </div>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    document.getElementById('btn-go-auth').onclick = () => {
      state.modal = null;
      renderModal();
      state.drawerOpen = false;
      state.queueOpen = false;
      state.view = 'login';
      render();
    };
  } else if (state.modal.type === 'jam_hub') {
    const subtab = state.modal.subtab || 'create';
    root.innerHTML = `
      <div class="modal-box">
        <h3>Jam com amigos</h3>
        <div class="modal-tabs">
          <button type="button" class="modal-tab ${subtab === 'create' ? 'active' : ''}" data-jam-tab="create">Criar Jam</button>
          <button type="button" class="modal-tab ${subtab === 'join' ? 'active' : ''}" data-jam-tab="join">Entrar com código</button>
        </div>

        ${subtab === 'create' ? `
          <form id="form-jam-create" style="display:flex; flex-direction:column; gap:10px;">
            <div style="font-size:12px; color:var(--text-secondary);">
              Deixe o nome vazio para criar automaticamente como <strong>Jam#01</strong>. Um código será gerado na hora para mandar pros amigos.
            </div>
            <input class="modal-input" id="inp-jam-name" placeholder="Nome da Jam (opcional)" maxlength="32" autofocus />
            <div class="modal-footer">
              <button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>
              <button type="submit" class="aura-btn primary">Criar Jam</button>
            </div>
          </form>
        ` : `
          <form id="form-jam-join" style="display:flex; flex-direction:column; gap:10px;">
            <div style="font-size:12px; color:var(--text-secondary);">
              Digite o código de 6 caracteres que seu amigo compartilhou:
            </div>
            <input class="modal-input code-input" id="inp-jam-code" placeholder="EX: A4K9P2" maxlength="10" required autofocus />
            <div class="modal-footer">
              <button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>
              <button type="submit" class="aura-btn primary">Entrar</button>
            </div>
          </form>
        `}
      </div>
    `;
    document.body.appendChild(root);

    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    root.querySelectorAll('[data-jam-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.modal.subtab = btn.dataset.jamTab;
        renderModal();
      });
    });

    document.getElementById('form-jam-create')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nameVal = document.getElementById('inp-jam-name').value.trim();
      e.submitter.disabled = true;
      try {
        const info = await CreateJam(nameVal, getDisplayName());
        state.modal = null;
        renderModal();
        connectJamSocket(info.code, info.name, info.host);
        navigator.clipboard?.writeText(info.code).catch(() => {});
        state.drawerOpen = false;
        state.queueOpen = true;
        updateDrawersUI();
        renderQueueDrawer();
        showToast(`${info.name} criada! Código ${info.code} copiado.`);
      } catch (err) {
        alert(err);
        e.submitter.disabled = false;
      }
    });

    document.getElementById('form-jam-join')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const codeVal = document.getElementById('inp-jam-code').value.trim().toUpperCase().replace(/^#/, '');
      if (!codeVal) return;
      e.submitter.disabled = true;
      try {
        const info = await CheckJam(codeVal);
        state.modal = null;
        renderModal();
        connectJamSocket(info.code, info.name, info.host);
        state.drawerOpen = false;
        state.queueOpen = true;
        updateDrawersUI();
        renderQueueDrawer();
        showToast(`Entrando em ${info.name}...`);
      } catch (err) {
        alert(err);
        e.submitter.disabled = false;
      }
    });
  } else if (state.modal.type === 'link_sync') {
    const pl = state.modal.playlist;
    root.innerHTML = `
      <form class="modal-box" id="form-link-sync">
        <h3>Vincular Sync automático</h3>
        <div style="font-size:12px; color:var(--text-secondary); line-height:1.45;">
          Cole o link público do Spotify ou YouTube de <strong>${escapeHTML(pl.name)}</strong>. Depois basta clicar em Sincronizar para puxar só as músicas novas.
        </div>
        <input class="modal-input" id="inp-sync-url" type="url" placeholder="https://open.spotify.com/playlist/..." required autofocus />
        <div class="modal-footer">
          <button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>
          <button type="submit" class="aura-btn primary">Vincular e sincronizar</button>
        </div>
      </form>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    document.getElementById('form-link-sync').onsubmit = async (e) => {
      e.preventDefault();
      const linkVal = document.getElementById('inp-sync-url').value.trim();
      if (!linkVal) return;
      e.submitter.disabled = true;
      try {
        await LinkPlaylistSync(pl.id, linkVal);
        state.activePlaylistSync = { linked: true, source_url: linkVal, last_synced: Date.now() };
        state.modal = null;
        renderModal();
        runSyncForActivePlaylist();
      } catch (err) {
        alert(err);
        e.submitter.disabled = false;
      }
    };
  } else if (state.modal.type === 'create_pl') {
    root.innerHTML = `
      <form class="modal-box" id="form-create-pl">
        <h3>Nova playlist</h3>
        <input class="modal-input" id="inp-pl-name" placeholder="Nome da playlist" required autofocus />
        <div class="modal-footer">
          <button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>
          <button type="submit" class="aura-btn primary">Criar</button>
        </div>
      </form>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    document.getElementById('form-create-pl').onsubmit = async (e) => {
      e.preventDefault();
      const name = document.getElementById('inp-pl-name').value.trim();
      if (!name) return;
      try {
        await CreatePlaylist(name);
        state.modal = null;
        renderModal();
        showToast(`Playlist "${name}" criada!`);
        openPlaylistsTab();
      } catch (err) {
        alert(err);
      }
    };
  } else if (state.modal.type === 'import_pl') {
    root.innerHTML = `
      <form class="modal-box" id="form-import-pl">
        <h3>Importar playlist</h3>
        <input class="modal-input" id="inp-import-url" type="url" placeholder="Link da playlist do Spotify ou YouTube Music" required />
        <input class="modal-input" id="inp-import-name" placeholder="Nome personalizado (opcional)" />
        <div id="import-loader-slot"></div>
        <div class="modal-footer">
          <button type="button" class="aura-btn" id="btn-close-modal">Cancelar</button>
          <button type="submit" class="aura-btn primary">Importar</button>
        </div>
      </form>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    document.getElementById('form-import-pl').onsubmit = async (e) => {
      e.preventDefault();
      const urlVal = document.getElementById('inp-import-url').value.trim();
      const nameVal = document.getElementById('inp-import-name').value.trim();
      document.getElementById('import-loader-slot').innerHTML = animeLoaderHTML('importando faixas e capas...', true);
      e.submitter.disabled = true;
      try {
        const res = await ImportPlaylist(urlVal, nameVal);
        state.modal = null;
        renderModal();
        showToast(`Importadas ${res.imported} faixas em "${res.name}"!`);
        openPlaylistDetail(res.id);
      } catch (err) {
        alert(err);
        document.getElementById('import-loader-slot').innerHTML = '';
        e.submitter.disabled = false;
      }
    };
  } else if (state.modal.type === 'add_to_pl') {
    const track = state.modal.track;
    root.innerHTML = `
      <div class="modal-box">
        <h3>Adicionar à playlist</h3>
        <div style="font-size:12px; color:var(--text-secondary);">${escapeHTML(track.title)}</div>
        <div class="modal-list">
          ${state.playlists.length === 0
            ? `<div style="font-size:12.5px; color:var(--text-secondary); padding:6px 0;">Você ainda não tem playlists. Crie uma abaixo:</div>`
            : state.playlists.map((p) => `
                <button type="button" class="modal-pl-item" data-pick-pl="${p.id}">
                  <span>${escapeHTML(p.name)}</span>
                  <span style="font-size:11px; color:var(--text-muted); font-family:var(--font-mono);">${p.trackCount}</span>
                </button>
              `).join('')
          }
        </div>
        <form id="form-quick-pl" style="display:flex; gap:8px;">
          <input class="modal-input" id="inp-quick-pl" placeholder="Ou criar nova playlist..." />
          <button type="submit" class="aura-btn primary">Criar</button>
        </form>
        <div class="modal-footer">
          <button type="button" class="aura-btn" id="btn-close-modal">Fechar</button>
        </div>
      </div>
    `;
    document.body.appendChild(root);
    document.getElementById('btn-close-modal').onclick = () => { state.modal = null; renderModal(); };
    root.querySelectorAll('[data-pick-pl]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await AddTrackToPlaylist(Number(btn.dataset.pickPl), track);
          state.modal = null;
          renderModal();
          showToast('Adicionada à playlist!');
        } catch (err) {
          alert(err);
        }
      });
    });
    document.getElementById('form-quick-pl').onsubmit = async (e) => {
      e.preventDefault();
      const name = document.getElementById('inp-quick-pl').value.trim();
      if (!name) return;
      try {
        const pl = await CreatePlaylist(name);
        await AddTrackToPlaylist(pl.id, track);
        state.modal = null;
        renderModal();
        showToast(`Adicionada em "${pl.name}"!`);
      } catch (err) {
        alert(err);
      }
    };
  }

  root.addEventListener('click', (e) => {
    if (e.target === root && !state.modal?.forced) {
      state.modal = null;
      renderModal();
    }
  });
}

// --- Shell Principal do Player ---
function renderPlayer() {
  app.innerHTML = `
    <div id="bg-backdrop" class="bg-backdrop" style="background-image:url('${getActiveWallpaperURL()}')"></div>
    <div class="bg-ambient"></div>

    <div class="aura-shell ${state.settings.hideVisualizer ? 'minimal-stage' : ''}">
      <header class="aura-topbar">
        <div class="topbar-left">
          <button class="library-pill" id="btn-toggle-drawer" title="Abrir Biblioteca (Ctrl+K)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>
            </svg>
            <span>Biblioteca</span>
          </button>
          <button class="library-pill" id="btn-open-customize" title="Personalizar aparência e wallpaper">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
              <circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/>
              <circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/>
              <path d="M12 2a10 10 0 0 0 0 20 1.5 1.5 0 0 0 1.5-1.5c0-.4-.15-.76-.4-1.03a1.5 1.5 0 0 1 1.12-2.47H16a6 6 0 0 0 6-6c0-4.97-4.48-9-10-9Z"/>
            </svg>
            <span>Visual</span>
          </button>
          <button class="library-pill jam-pill" id="btn-open-jam" title="Ouvir junto com amigos"></button>
          <div id="buffer-pill" class="buffer-pill">
            <img src="${loadingGif}" alt="" />
            <span id="buffer-label">carregando</span>
          </div>
        </div>
        ${winControlsHTML}
      </header>

      <main class="stage-grid">
        <section class="stage-left">
          <div class="cover-frame" id="player-cover"></div>
          <div class="track-header-row">
            <h1 class="stage-title" id="player-title">Chafy</h1>
            <div class="stage-action-icons">
              <button class="circle-icon-btn" id="btn-current-dl" title="Baixar para offline">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>
                </svg>
              </button>
              <button class="circle-icon-btn" id="btn-current-add" title="Adicionar à playlist">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M12 5v14M5 12h14"/>
                </svg>
              </button>
            </div>
          </div>
          <div class="stage-submeta">
            <span class="stage-artist" id="player-artist">ABRA A BIBLIOTECA PARA TOCAR</span>
            <span class="source-badge" id="player-badge" style="display:none;"></span>
          </div>
        </section>

        <section class="stage-right">
          <div class="lyrics-eyebrow">// LETRA</div>
          <div id="lyrics-box" class="lyrics-scroll"></div>
        </section>

        <aside class="stage-widgets">
          <div class="widget-cards-top">
            <div class="glass-widget clickable" id="upnext-widget" title="Clique para tocar a próxima ou abrir a fila"></div>
          </div>

          <div id="miku-dock" class="miku-dock">
            <img src="${mikuGif}" alt="Miku" />
          </div>

          <div class="bars-stage">
            <canvas id="viz-bars"></canvas>
          </div>
        </aside>
      </main>

      <div class="bottom-wave-wrap">
        <canvas id="viz-wave"></canvas>
      </div>

      <div id="miku-dock" class="miku-dock">
        <img src="${mikuGif}" alt="Miku" />
      </div>

      <footer class="transport-bar">
        <div></div>

        <div class="transport-center">
          <div class="transport-buttons">
            <button class="ctrl-btn" id="btn-shuffle" title="Aleatório">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/>
                <polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/>
                <line x1="4" y1="4" x2="9" y2="9"/>
              </svg>
            </button>
            <button class="ctrl-btn" id="btn-prev" title="Anterior">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <rect x="4" y="5" width="2.4" height="14"/><polygon points="20,5 8,12 20,19"/>
              </svg>
            </button>
            <button class="play-circle" id="btn-play" title="Tocar / Pausar"></button>
            <button class="ctrl-btn" id="btn-next" title="Próxima">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <polygon points="4,5 16,12 4,19"/><rect x="17.6" y="5" width="2.4" height="14"/>
              </svg>
            </button>
            <button class="ctrl-btn" id="btn-repeat" title="Repetir">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
                <polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
              </svg>
            </button>
          </div>
          <div class="progress-row">
            <span id="time-current">0:00</span>
            <input type="range" class="aura-slider" id="progress-slider" min="0" max="100" step="0.1" value="0" />
            <span id="time-duration">0:00</span>
          </div>
        </div>

        <div class="transport-volume">
          <button class="queue-toggle-btn" id="btn-toggle-queue" title="Abrir Fila (Q)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
              <circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/>
            </svg>
            <span>Fila</span>
            <span class="queue-count-badge" id="queue-count-badge">0</span>
          </button>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
            <path d="M15.5 8.5a5 5 0 0 1 0 7"/>
          </svg>
          <input type="range" class="aura-slider" id="volume-slider" min="0" max="100" value="${state.volume}" />
        </div>
      </footer>
    </div>

    <div id="drawer-backdrop" class="drawer-backdrop"></div>

    <aside id="library-drawer" class="library-drawer">
      <div class="drawer-top">
        <h2 class="drawer-title">Biblioteca</h2>
        <button class="ctrl-btn" id="btn-close-drawer" title="Fechar (Esc)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>

      <form class="drawer-search" id="search-form">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>
        </svg>
        <input type="text" id="search-input" value="${escapeHTML(state.searchQuery)}" placeholder="Buscar música, artista ou Spotify..." />
      </form>

      <div class="drawer-tabs">
        <button class="tab-pill" data-drawer-tab="search">Busca</button>
        <button class="tab-pill" data-drawer-tab="playlists">Playlists</button>
        <button class="tab-pill" data-drawer-tab="offline">Offline</button>
        <button class="tab-pill" data-drawer-tab="discover">Descobrir</button>
      </div>

      <div class="drawer-body" id="drawer-body"></div>

      <div class="drawer-footer">
        <button class="user-badge-btn" id="drawer-user-btn" title="${state.isAuthenticated ? 'Clique para alterar nome de usuário' : 'Modo convidado'}">
          ${state.isAuthenticated ? `@${escapeHTML(state.user || 'usuario')}` : 'Convidado'}
        </button>
        <button class="aura-btn" id="btn-logout">Sair</button>
      </div>
    </aside>

    <aside id="queue-drawer" class="queue-drawer">
      <div class="drawer-top">
        <h2 class="drawer-title">Fila & Jam</h2>
        <button class="ctrl-btn" id="btn-close-queue" title="Fechar (Esc)">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="drawer-body" id="queue-body"></div>
    </aside>
  `;

  bindWindowControls();
  updateStageMetaUI();
  updatePlayButtonUI();
  updateModeButtonsUI();
  updateJamPillUI();
  updateQueueBadgeUI();
  updateDrawerTabsUI();
  renderLyricsStage();
  renderDrawerBody();
  renderQueueDrawer();
  updateDrawersUI();
  if (!state.settings.hideVisualizer) startVisualizerLoop();

  document.getElementById('upnext-widget').onclick = () => {
    const idxStr = document.getElementById('upnext-widget')?.dataset.nextIdx;
    if (idxStr !== '' && idxStr !== undefined) {
      playFromList(state.queue, Number(idxStr), false);
    } else {
      state.drawerOpen = false;
      state.queueOpen = true;
      updateDrawersUI();
      renderQueueDrawer();
    }
  };

  document.getElementById('btn-toggle-drawer').onclick = () => {
    state.queueOpen = false;
    state.drawerOpen = !state.drawerOpen;
    updateDrawersUI();
  };
  document.getElementById('btn-open-customize').onclick = () => {
    state.queueOpen = false;
    state.tab = 'customize';
    state.drawerOpen = true;
    updateDrawerTabsUI();
    renderDrawerBody();
    updateDrawersUI();
  };
  document.getElementById('btn-open-jam').onclick = () => openJamAction();
  document.getElementById('btn-toggle-queue').onclick = () => {
    state.drawerOpen = false;
    state.queueOpen = !state.queueOpen;
    updateDrawersUI();
    if (state.queueOpen) renderQueueDrawer();
  };
  document.getElementById('btn-close-drawer').onclick = () => {
    state.drawerOpen = false;
    updateDrawersUI();
  };
  document.getElementById('btn-close-queue').onclick = () => {
    state.queueOpen = false;
    updateDrawersUI();
  };
  document.getElementById('drawer-backdrop').onclick = () => {
    state.drawerOpen = false;
    state.queueOpen = false;
    updateDrawersUI();
  };

  document.getElementById('btn-play').onclick = togglePlay;
  document.getElementById('btn-next').onclick = () => playNext(false);
  document.getElementById('btn-prev').onclick = playPrev;
  document.getElementById('btn-shuffle').onclick = () => {
    state.shuffle = !state.shuffle;
    updateModeButtonsUI();
    showToast(state.shuffle ? 'Modo aleatório ativado' : 'Modo aleatório desativado');
  };
  document.getElementById('btn-repeat').onclick = () => {
    state.repeat = state.repeat === 'off' ? 'all' : (state.repeat === 'all' ? 'one' : 'off');
    updateModeButtonsUI();
    showToast(
      state.repeat === 'one' ? 'Repetindo faixa atual' :
      (state.repeat === 'all' ? 'Repetindo fila' : 'Repetir desativado')
    );
  };

  document.getElementById('btn-current-add').onclick = () => openAddToPlaylistModal(state.currentTrack);
  document.getElementById('btn-current-dl').onclick = () => {
    if (state.currentTrack) handleDownloadTrack(state.currentTrack);
  };

  document.querySelectorAll('[data-drawer-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.drawerTab;
      if (target === 'playlists') openPlaylistsTab();
      else if (target === 'offline') openOfflineTab();
      else if (target === 'discover') openDiscoverTab(false);
      else {
        state.tab = target;
        updateDrawerTabsUI();
        renderDrawerBody();
      }
    });
  });

  const progSlider = document.getElementById('progress-slider');
  const startSeek = () => { isSeeking = true; };
  const commitSeek = () => {
    if (!isSeeking) return;
    isSeeking = false;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const pct = Number(progSlider.value);
      const targetSec = (pct / 100) * audio.duration;
      audio.currentTime = targetSec;
      document.documentElement.style.setProperty('--progress-pct', `${pct.toFixed(2)}%`);
      if (state.jam.active) sendJamAction({ type: 'seek', position: targetSec });
    }
  };
  progSlider.addEventListener('pointerdown', startSeek);
  progSlider.addEventListener('input', () => {
    isSeeking = true;
    const pct = Number(progSlider.value);
    document.documentElement.style.setProperty('--progress-pct', `${pct.toFixed(2)}%`);
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      const curEl = document.getElementById('time-current');
      if (curEl) curEl.textContent = formatTime((pct / 100) * audio.duration);
    }
  });
  progSlider.addEventListener('change', commitSeek);
  progSlider.addEventListener('pointerup', commitSeek);

  document.getElementById('volume-slider').oninput = (e) => {
    state.volume = Number(e.target.value);
    audio.volume = state.volume / 100;
    document.documentElement.style.setProperty('--vol-pct', `${state.volume}%`);
  };

  document.getElementById('search-form').onsubmit = async (e) => {
    e.preventDefault();
    const q = document.getElementById('search-input').value.trim();
    if (!q) return;
    state.tab = 'search';
    state.searchQuery = q;
    state.isLoadingDrawer = true;
    state.loadingLabel = `buscando "${q}"...`;
    updateDrawerTabsUI();
    renderDrawerBody();

    try {
      state.results = (await SearchMusic(q)) || [];
    } catch (err) {
      showToast(`Erro na busca: ${err}`);
      state.results = [];
    } finally {
      state.isLoadingDrawer = false;
      renderDrawerBody();
    }
  };

  document.getElementById('drawer-user-btn').onclick = () => {
    if (!state.isAuthenticated || !state.userId) return;
    state.modal = { type: 'set_username', forced: false };
    renderModal();
  };

  document.getElementById('btn-logout').onclick = () => {
    Logout().catch(() => {});
    leaveJam(true);
    clearStallWatchdog();
    stopVisualizerLoop();
    audio.pause();
    state.isPlaying = false;
    state.drawerOpen = false;
    state.queueOpen = false;
    state.userId = null;
    state.user = null;
    state.isAuthenticated = false;
    state.view = 'login';
    render();
  };
}

function render() {
  if (state.view === 'login') renderLogin();
  else if (state.view === 'register') renderRegister();
  else renderPlayer();
}

window.__chafyMediaAction = function (action) {
  if (state.view !== 'player') return;
  switch (action) {
    case 'toggle':
      togglePlay();
      break;
    case 'play':
      if (!state.isPlaying) togglePlay();
      break;
    case 'pause':
      if (state.isPlaying) togglePlay();
      break;
    case 'next':
      playNext(false);
      break;
    case 'prev':
      playPrev();
      break;
  }
};

window.__chafyHandleBack = function () {
  if (state.modal) {
    state.modal = null;
    renderModal();
    return true;
  }
  if (state.drawerOpen || state.queueOpen) {
    state.drawerOpen = false;
    state.queueOpen = false;
    document.getElementById('library-drawer')?.classList.remove('open');
    document.getElementById('queue-drawer')?.classList.remove('open');
    document.getElementById('drawer-backdrop')?.classList.remove('open');
    document.getElementById('btn-toggle-queue')?.classList.remove('active');
    return true;
  }
  return false;
};

async function initApp() {
  let needsUsernameModal = false;
  try {
    const [settings, wpURL, proxyBase, srvURL, savedUser] = await Promise.all([
      GetSettings(),
      GetWallpaperURL(),
      GetImageProxyBase(),
      GetServerURL(),
      GetSavedSession().catch(() => null),
    ]);
    if (settings) state.settings = { ...state.settings, ...settings };
    state.customWallpaperURL = wpURL || '';
    state.imgProxyBase = proxyBase || '';
    state.serverURL = srvURL || state.serverURL;

    if (savedUser && savedUser.id) {
      state.userId = savedUser.id;
      state.isAuthenticated = true;
      state.view = 'player';
      if (savedUser.username) {
        state.user = savedUser.username;
      } else {
        state.user = 'Usuário';
        needsUsernameModal = true;
      }
    }
  } catch {}
  applyVisualSettings();
  render();
  if (needsUsernameModal) {
    state.modal = { type: 'set_username', forced: true };
    renderModal();
  }
}

initApp();