// Ponte nativa para Android WebView (inativa no Desktop Wails)
const pendingCalls = new Map();
let nextCallId = 1;

window.__chafyNativeCallback = function (callId, ok, payloadJson) {
  const entry = pendingCalls.get(callId);
  if (!entry) return;
  pendingCalls.delete(callId);

  let parsed = null;
  if (payloadJson && payloadJson !== 'null' && payloadJson !== 'undefined') {
    try {
      parsed = JSON.parse(payloadJson);
    } catch {
      parsed = payloadJson;
    }
  }

  if (ok) {
    entry.resolve(parsed);
  } else {
    const msg =
      typeof parsed === 'string'
        ? parsed
        : parsed?.error || parsed?.message || 'Erro interno no app';
    entry.reject(new Error(msg));
  }
};

function invokeAndroid(method, ...args) {
  return new Promise((resolve, reject) => {
    if (!window.ChafyAndroid || typeof window.ChafyAndroid.invoke !== 'function') {
      reject(new Error('Ponte Android indisponível'));
      return;
    }
    const id = nextCallId++;
    pendingCalls.set(id, { resolve, reject });
    try {
      window.ChafyAndroid.invoke(id, method, JSON.stringify(args));
    } catch (err) {
      pendingCalls.delete(id);
      reject(err);
    }
  });
}

if (typeof window !== 'undefined' && window.ChafyAndroid) {
  document.documentElement.classList.add('is-mobile');

  const METHODS = [
    'AddTrackToPlaylist',
    'CheckJam',
    'CreateJam',
    'CreatePlaylist',
    'DeleteOfflineTrack',
    'DeletePlaylist',
    'DownloadTrack',
    'GetDiscover',
    'GetImageProxyBase',
    'GetLyrics',
    'GetPlaylist',
    'GetPlaylistSyncInfo',
    'GetRecentHistory',
    'GetSavedSession',
    'GetServerURL',
    'GetSettings',
    'GetStreamURL',
    'GetWallpaperURL',
    'ImportPlaylist',
    'LinkPlaylistSync',
    'ListOfflineTracks',
    'ListPlaylists',
    'Login',
    'Logout',
    'PickWallpaper',
    'RecordPlay',
    'RefreshPlaylistCovers',
    'Register',
    'RemoveTrackFromPlaylist',
    'ResetWallpaper',
    'SaveSettings',
    'SearchMusic',
    'SetServerURL',
    'SyncAllPlaylists',
    'SyncPlaylist',
    'UpdateUsername',
  ];

  const appApi = {};
  for (const name of METHODS) {
    appApi[name] = (...args) => invokeAndroid(name, ...args);
  }

  window.go = window.go || {};
  window.go.main = window.go.main || {};
  window.go.main.App = appApi;

  // No-ops seguros para controles de janela desktop
  window.runtime = window.runtime || {
    WindowMinimise: () => {},
    WindowToggleMaximise: () => {},
    Quit: () => {},
  };

  window.__chafyNotifyMedia = function (track, isPlaying) {
    try {
      const title = track?.title || 'Chafy';
      const artist = track?.artist || '';
      window.ChafyAndroid.updateMediaState(String(title), String(artist), Boolean(isPlaying));
    } catch {
      // ignora se a interface não suportar
    }
  };
}
