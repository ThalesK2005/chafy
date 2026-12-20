package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"chafy/internal/db"
	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/crypto/bcrypt"
)

const defaultServerURL = "https://musica.ai-uta.online"

type UISettings struct {
	WallpaperFile  string `json:"wallpaperFile"`
	UseCoverAsBg   bool   `json:"useCoverAsBg"`
	DynamicColors  bool   `json:"dynamicColors"`
	CustomAccent   string `json:"customAccent"`
	BgBlur         int    `json:"bgBlur"`
	BgBrightness   int    `json:"bgBrightness"`
	ShowMiku       bool   `json:"showMiku"`
	HideVisualizer bool   `json:"hideVisualizer"`
}

type AppConfig struct {
	ServerURL           string     `json:"server_url"`
	SettingsInitialized bool       `json:"settings_initialized"`
	Settings            UISettings `json:"settings"`
}

type App struct {
	ctx            context.Context
	db             *sql.DB
	httpClient     *http.Client
	downloadClient *http.Client
	streamClient   *http.Client
	serverURL      string
	settings       UISettings
	cfgMu          sync.RWMutex
	localPort      int
}

type User struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Email    string `json:"email"`
}

type Track struct {
	ID        string `json:"id"`
	RowID     int64  `json:"rowId,omitempty"`
	Title     string `json:"title"`
	Artist    string `json:"artist"`
	Album     string `json:"album,omitempty"`
	Thumbnail string `json:"thumbnail"`
	RawCover  string `json:"rawCover,omitempty"`
	Duration  int    `json:"duration"`
	Source    string `json:"source,omitempty"`
	Quality   string `json:"quality,omitempty"`
	Hires     bool   `json:"hires,omitempty"`
	StreamURL string `json:"streamUrl,omitempty"`
	Offline   bool   `json:"offline,omitempty"`
}

type Playlist struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Source     string `json:"source"`
	Cover      string `json:"cover"`
	TrackCount int    `json:"trackCount"`
}

type PlaylistDetail struct {
	Playlist Playlist `json:"playlist"`
	Tracks   []Track  `json:"tracks"`
}

type ImportResult struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Imported int    `json:"imported"`
	Source   string `json:"source"`
}

type Lyrics struct {
	Synced string `json:"synced"`
	Plain  string `json:"plain"`
}

type JamInfo struct {
	Code        string `json:"code"`
	Name        string `json:"name"`
	Host        string `json:"host"`
	MemberCount int    `json:"member_count"`
}

type SyncInfo struct {
	Linked     bool   `json:"linked"`
	SourceURL  string `json:"source_url"`
	LastSynced int64  `json:"last_synced"`
}

type SyncResult struct {
	Added  int     `json:"added"`
	Total  int     `json:"total"`
	Tracks []Track `json:"tracks"`
}

type SyncAllResult struct {
	SyncedPlaylists int `json:"synced_playlists"`
	AddedTracks     int `json:"added_tracks"`
}

type DiscoverResponse struct {
	Tracks      []Track  `json:"tracks"`
	GeneratedAt int64    `json:"generated_at"`
	BasedOn     []string `json:"based_on"`
}

func defaultUISettings() UISettings {
	return UISettings{
		WallpaperFile:  "",
		UseCoverAsBg:   false,
		DynamicColors:  true,
		CustomAccent:   "#b7d7f7",
		BgBlur:         18,
		BgBrightness:   56,
		ShowMiku:       true,
		HideVisualizer: false,
	}
}

func NewApp() *App {
	transport := &http.Transport{
		MaxIdleConns:          24,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	return &App{
		httpClient:     &http.Client{Timeout: 45 * time.Second, Transport: transport},
		downloadClient: &http.Client{Timeout: 5 * time.Minute, Transport: transport},
		streamClient:   &http.Client{Timeout: 0, Transport: transport},
		serverURL:      defaultServerURL,
		settings:       defaultUISettings(),
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
	a.loadConfig()
	a.startLocalServer()

	conn, err := db.InitDB()
	if err != nil {
		println("Erro ao iniciar SQLite:", err.Error())
		return
	}
	a.db = conn

	_, _ = a.db.Exec(`ALTER TABLE users ADD COLUMN username TEXT DEFAULT '';`)
	_, _ = a.db.Exec(`
		CREATE TABLE IF NOT EXISTS offline_tracks (
			track_id TEXT PRIMARY KEY,
			title TEXT NOT NULL,
			artist TEXT NOT NULL,
			album TEXT DEFAULT '',
			duration INTEGER DEFAULT 0,
			thumbnail TEXT DEFAULT '',
			source TEXT DEFAULT 'offline',
			quality TEXT DEFAULT 'OFFLINE',
			file_name TEXT NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
	`)
}

func (a *App) shutdown(ctx context.Context) {
	if a.db != nil {
		a.db.Close()
	}
}

// --- Pastas locais & Configuração ---

func appDataDir() (string, error) {
	configDir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	appDir := filepath.Join(configDir, "Chafy")
	if err := os.MkdirAll(appDir, 0755); err != nil {
		return "", err
	}
	return appDir, nil
}

func offlineDir() (string, error) {
	base, err := appDataDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(base, "offline")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return "", err
	}
	return dir, nil
}

func wallpaperDir() (string, error) {
	base, err := appDataDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(base, "wallpapers")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return "", err
	}
	return dir, nil
}

func normalizeServerURL(raw string) (string, error) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", errors.New("URL do servidor inválida (use http:// ou https://)")
	}
	return raw, nil
}

func (a *App) persistConfigLocked() error {
	base, err := appDataDir()
	if err != nil {
		return err
	}
	cfg := AppConfig{
		ServerURL:           a.serverURL,
		SettingsInitialized: true,
		Settings:            a.settings,
	}
	b, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(base, "config.json"), b, 0644)
}

func (a *App) loadConfig() {
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()

	base, err := appDataDir()
	if err != nil {
		return
	}
	path := filepath.Join(base, "config.json")
	data, err := os.ReadFile(path)
	if err != nil {
		_ = a.persistConfigLocked()
		return
	}

	var cfg AppConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return
	}
	if clean, err := normalizeServerURL(cfg.ServerURL); err == nil {
		a.serverURL = clean
	}
	if cfg.SettingsInitialized {
		if cfg.Settings.CustomAccent == "" {
			cfg.Settings.CustomAccent = "#b7d7f7"
		}
		if cfg.Settings.BgBrightness < 15 || cfg.Settings.BgBrightness > 100 {
			cfg.Settings.BgBrightness = 56
		}
		if cfg.Settings.BgBlur < 0 || cfg.Settings.BgBlur > 45 {
			cfg.Settings.BgBlur = 18
		}
		a.settings = cfg.Settings
	} else {
		a.settings = defaultUISettings()
		_ = a.persistConfigLocked()
	}
}

func (a *App) GetServerURL() string {
	a.cfgMu.RLock()
	defer a.cfgMu.RUnlock()
	return a.serverURL
}

func (a *App) SetServerURL(raw string) error {
	clean, err := normalizeServerURL(raw)
	if err != nil {
		return err
	}
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()
	a.serverURL = clean
	return a.persistConfigLocked()
}

func (a *App) GetSettings() UISettings {
	a.cfgMu.RLock()
	defer a.cfgMu.RUnlock()
	return a.settings
}

func (a *App) SaveSettings(s UISettings) error {
	a.cfgMu.Lock()
	defer a.cfgMu.Unlock()

	s.WallpaperFile = a.settings.WallpaperFile
	if s.BgBlur < 0 {
		s.BgBlur = 0
	}
	if s.BgBlur > 45 {
		s.BgBlur = 45
	}
	if s.BgBrightness < 15 {
		s.BgBrightness = 15
	}
	if s.BgBrightness > 100 {
		s.BgBrightness = 100
	}
	if strings.TrimSpace(s.CustomAccent) == "" {
		s.CustomAccent = "#b7d7f7"
	}

	a.settings = s
	return a.persistConfigLocked()
}

func (a *App) GetWallpaperURL() string {
	a.cfgMu.RLock()
	file := a.settings.WallpaperFile
	port := a.localPort
	a.cfgMu.RUnlock()

	if file == "" || port == 0 {
		return ""
	}
	dir, err := wallpaperDir()
	if err != nil {
		return ""
	}
	if _, err := os.Stat(filepath.Join(dir, file)); err != nil {
		return ""
	}
	return fmt.Sprintf("http://127.0.0.1:%d/wallpaper/%s", port, url.PathEscape(file))
}

func (a *App) GetImageProxyBase() string {
	if a.localPort == 0 {
		return ""
	}
	return fmt.Sprintf("http://127.0.0.1:%d/img-proxy?url=", a.localPort)
}

func (a *App) PickWallpaper() (string, error) {
	if a.ctx == nil {
		return "", errors.New("janela não inicializada")
	}
	selected, err := wailsRuntime.OpenFileDialog(a.ctx, wailsRuntime.OpenDialogOptions{
		Title: "Escolher wallpaper do Chafy",
		Filters: []wailsRuntime.FileFilter{
			{
				DisplayName: "Imagens (*.png, *.jpg, *.jpeg, *.webp, *.gif)",
				Pattern:     "*.png;*.jpg;*.jpeg;*.webp;*.gif",
			},
		},
	})
	if err != nil {
		return "", err
	}
	if selected == "" {
		return "", nil
	}

	dir, err := wallpaperDir()
	if err != nil {
		return "", err
	}

	ext := strings.ToLower(filepath.Ext(selected))
	switch ext {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif":
	default:
		return "", errors.New("formato não suportado (use PNG, JPG, WEBP ou GIF)")
	}

	src, err := os.Open(selected)
	if err != nil {
		return "", err
	}
	defer src.Close()

	fileName := fmt.Sprintf("wp_%d%s", time.Now().UnixMilli(), ext)
	dstPath := filepath.Join(dir, fileName)
	dst, err := os.Create(dstPath)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(dst, io.LimitReader(src, 30<<20)); err != nil {
		dst.Close()
		_ = os.Remove(dstPath)
		return "", err
	}
	dst.Close()

	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			if e.Name() != fileName {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}

	a.cfgMu.Lock()
	a.settings.WallpaperFile = fileName
	err = a.persistConfigLocked()
	port := a.localPort
	a.cfgMu.Unlock()
	if err != nil {
		return "", err
	}

	return fmt.Sprintf("http://127.0.0.1:%d/wallpaper/%s", port, url.PathEscape(fileName)), nil
}

func (a *App) ResetWallpaper() error {
	if dir, err := wallpaperDir(); err == nil {
		if entries, rErr := os.ReadDir(dir); rErr == nil {
			for _, e := range entries {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	a.cfgMu.Lock()
	a.settings.WallpaperFile = ""
	err := a.persistConfigLocked()
	a.cfgMu.Unlock()
	return err
}

// --- Servidor HTTP local (Offline + Wallpaper + Proxy CORS de Capas e Áudio) ---

func (a *App) startLocalServer() {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		println("Erro ao iniciar servidor local:", err.Error())
		return
	}
	a.localPort = ln.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()
	mux.HandleFunc("/offline/", a.handleOfflineFile)
	mux.HandleFunc("/wallpaper/", a.handleWallpaperFile)
	mux.HandleFunc("/img-proxy", a.handleImgProxy)
	mux.HandleFunc("/stream-proxy", a.handleStreamProxy)
	go http.Serve(ln, mux)
}

func (a *App) handleOfflineFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	filename := filepath.Base(strings.TrimPrefix(r.URL.Path, "/offline/"))
	if filename == "" || filename == "." || filename == "/" {
		http.Error(w, "arquivo inválido", http.StatusBadRequest)
		return
	}

	dir, err := offlineDir()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	fullPath := filepath.Join(dir, filename)
	if info, err := os.Stat(fullPath); err != nil || info.IsDir() {
		http.Error(w, "arquivo não encontrado", http.StatusNotFound)
		return
	}

	switch strings.ToLower(filepath.Ext(filename)) {
	case ".m4a", ".mp4":
		w.Header().Set("Content-Type", "audio/mp4")
	case ".webm":
		w.Header().Set("Content-Type", "audio/webm")
	case ".mp3":
		w.Header().Set("Content-Type", "audio/mpeg")
	case ".flac":
		w.Header().Set("Content-Type", "audio/flac")
	case ".ogg", ".opus":
		w.Header().Set("Content-Type", "audio/ogg")
	}

	http.ServeFile(w, r, fullPath)
}

func (a *App) handleWallpaperFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cache-Control", "public, max-age=31536000")

	filename := filepath.Base(strings.TrimPrefix(r.URL.Path, "/wallpaper/"))
	if filename == "" || filename == "." || filename == "/" {
		http.Error(w, "arquivo inválido", http.StatusBadRequest)
		return
	}
	dir, err := wallpaperDir()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	fullPath := filepath.Join(dir, filename)
	if info, err := os.Stat(fullPath); err != nil || info.IsDir() {
		http.Error(w, "wallpaper não encontrado", http.StatusNotFound)
		return
	}
	http.ServeFile(w, r, fullPath)
}

func (a *App) handleImgProxy(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	target := strings.TrimSpace(r.URL.Query().Get("url"))
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		http.Error(w, "URL inválida", http.StatusBadRequest)
		return
	}

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	req.Header.Set("User-Agent", "Mozilla/5.0")

	resp, err := a.httpClient.Do(req)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		http.Error(w, "erro ao carregar imagem", resp.StatusCode)
		return
	}

	if ct := resp.Header.Get("Content-Type"); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Cache-Control", "public, max-age=86400")
	_, _ = io.Copy(w, io.LimitReader(resp.Body, 10<<20))
}

func (a *App) handleStreamProxy(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Range, Content-Type")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	target := strings.TrimSpace(r.URL.Query().Get("url"))
	if !strings.HasPrefix(target, a.GetServerURL()) {
		http.Error(w, "URL não permitida", http.StatusForbidden)
		return
	}

	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, target, nil)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if rng := r.Header.Get("Range"); rng != "" {
		req.Header.Set("Range", rng)
	}
	req.Header.Set("User-Agent", "Mozilla/5.0")

	resp, err := a.streamClient.Do(req)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()

	for _, h := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"} {
		if v := resp.Header.Get(h); v != "" {
			w.Header().Set(h, v)
		}
	}
	if w.Header().Get("Accept-Ranges") == "" {
		w.Header().Set("Accept-Ranges", "bytes")
	}

	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

// --- Utilitários HTTP / JSON ---

func (a *App) apiRequest(method, path string, bodyPayload any) ([]byte, error) {
	ctx := a.ctx
	if ctx == nil {
		ctx = context.Background()
	}

	var bodyReader io.Reader
	if bodyPayload != nil {
		b, err := json.Marshal(bodyPayload)
		if err != nil {
			return nil, err
		}
		bodyReader = bytes.NewReader(b)
	}

	baseURL := a.GetServerURL()
	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, bodyReader)
	if err != nil {
		return nil, err
	}
	if bodyPayload != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("erro ao conectar no servidor (%s): %w", baseURL, err)
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, err
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var apiErr struct {
			Detail string `json:"detail"`
		}
		if json.Unmarshal(data, &apiErr) == nil && apiErr.Detail != "" {
			return nil, errors.New(apiErr.Detail)
		}
		return nil, fmt.Errorf("servidor retornou HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(data)))
	}
	return data, nil
}

func resolveAbsoluteURL(baseURL, raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "http://") || strings.HasPrefix(raw, "https://") {
		return raw
	}
	if strings.HasPrefix(raw, "/") {
		return baseURL + raw
	}
	return baseURL + "/" + raw
}

func toRelativeStreamPath(baseURL, raw string) string {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, baseURL) {
		return strings.TrimPrefix(raw, baseURL)
	}
	return raw
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		switch t := v.(type) {
		case string:
			if s := strings.TrimSpace(t); s != "" {
				return s
			}
		case float64:
			return strconv.FormatInt(int64(t), 10)
		}
	}
	return ""
}

func firstInt64(m map[string]any, keys ...string) int64 {
	for _, k := range keys {
		v, ok := m[k]
		if !ok || v == nil {
			continue
		}
		switch t := v.(type) {
		case float64:
			return int64(t)
		case string:
			if n, err := strconv.ParseInt(strings.TrimSpace(t), 10, 64); err == nil {
				return n
			}
		}
	}
	return 0
}

func parseBool(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case float64:
		return t != 0
	case string:
		return t == "true" || t == "1"
	}
	return false
}

func parseDuration(v any) int {
	switch t := v.(type) {
	case float64:
		return int(t)
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return 0
		}
		if strings.Contains(s, ":") {
			total := 0
			for _, part := range strings.Split(s, ":") {
				n, err := strconv.Atoi(strings.TrimSpace(part))
				if err != nil {
					return 0
				}
				total = total*60 + n
			}
			return total
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int(f)
		}
	}
	return 0
}

func (a *App) offlineIDSet() map[string]bool {
	set := map[string]bool{}
	if a.db == nil {
		return set
	}
	rows, err := a.db.Query("SELECT track_id FROM offline_tracks")
	if err != nil {
		return set
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			set[id] = true
		}
	}
	return set
}

func (a *App) mapRawTrack(raw map[string]any, offlineSet map[string]bool) (Track, bool) {
	baseURL := a.GetServerURL()
	source := strings.ToLower(firstString(raw, "source"))
	rowID := firstInt64(raw, "row_id")

	var id string
	if source == "local" {
		id = firstString(raw, "track_id", "id")
	} else {
		id = firstString(raw, "video_id", "track_id", "id")
	}

	streamRel := toRelativeStreamPath(baseURL, firstString(raw, "stream_url", "audio_url"))
	if rowID == 0 && strings.HasPrefix(streamRel, "/api/stream/lazy/") {
		if n, err := strconv.ParseInt(strings.TrimPrefix(streamRel, "/api/stream/lazy/"), 10, 64); err == nil {
			rowID = n
		}
	}

	if streamRel == "" && id != "" {
		switch source {
		case "local":
			streamRel = "/api/stream/local/" + url.PathEscape(id)
		case "lazy":
			streamRel = "/api/stream/lazy/" + url.PathEscape(id)
		default:
			streamRel = "/api/stream/yt/" + url.PathEscape(id)
		}
	}

	if id == "" && rowID > 0 {
		id = fmt.Sprintf("row-%d", rowID)
	}
	if id == "" && streamRel != "" {
		id = streamRel
	}
	if id == "" {
		return Track{}, false
	}

	rawCover := firstString(raw, "cover", "thumbnail", "cover_url")
	return Track{
		ID:        id,
		RowID:     rowID,
		Title:     firstString(raw, "title", "name"),
		Artist:    firstString(raw, "artist", "channel", "uploader"),
		Album:     firstString(raw, "album"),
		Thumbnail: resolveAbsoluteURL(baseURL, rawCover),
		RawCover:  rawCover,
		Duration:  parseDuration(raw["duration"]),
		Source:    source,
		Quality:   firstString(raw, "quality"),
		Hires:     parseBool(raw["hires"]),
		StreamURL: streamRel,
		Offline:   offlineSet[id],
	}, true
}

// --- Autenticação local (SQLite) ---

func validateUsername(raw string) (string, error) {
	u := strings.TrimSpace(raw)
	if len(u) < 2 || len(u) > 24 {
		return "", errors.New("o nome de usuário deve ter entre 2 e 24 caracteres")
	}
	if strings.Contains(u, "@") {
		return "", errors.New("o nome de usuário não pode conter @")
	}
	return u, nil
}

func (a *App) Register(username, email, password string) (*User, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	cleanUser, err := validateUsername(username)
	if err != nil {
		return nil, err
	}
	email = strings.TrimSpace(strings.ToLower(email))
	if email == "" || len(password) < 4 {
		return nil, errors.New("e-mail inválido ou senha muito curta (mín. 4 caracteres)")
	}

	var existingID int64
	if err := a.db.QueryRow("SELECT id FROM users WHERE username != '' AND LOWER(username) = LOWER(?)", cleanUser).Scan(&existingID); err == nil {
		return nil, errors.New("este nome de usuário já está em uso")
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return nil, err
	}

	res, err := a.db.Exec(
		"INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)",
		cleanUser, email, string(hash),
	)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			return nil, errors.New("este e-mail já está cadastrado")
		}
		return nil, err
	}

	id, _ := res.LastInsertId()
	return &User{ID: id, Username: cleanUser, Email: email}, nil
}

func (a *App) Login(identifier, password string) (*User, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	identifier = strings.TrimSpace(strings.ToLower(identifier))
	if identifier == "" {
		return nil, errors.New("informe seu nome de usuário ou e-mail")
	}

	var id int64
	var username, email, hash string

	err := a.db.QueryRow(`
		SELECT id, COALESCE(username, ''), email, password_hash
		FROM users
		WHERE LOWER(email) = ? OR (username != '' AND LOWER(username) = ?)
	`, identifier, identifier).Scan(&id, &username, &email, &hash)
	if err == sql.ErrNoRows {
		return nil, errors.New("usuário não encontrado")
	} else if err != nil {
		return nil, err
	}

	if err := bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)); err != nil {
		return nil, errors.New("senha incorreta")
	}

	return &User{ID: id, Username: username, Email: email}, nil
}

func (a *App) UpdateUsername(userID int64, username string) (*User, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	cleanUser, err := validateUsername(username)
	if err != nil {
		return nil, err
	}

	var existingID int64
	if err := a.db.QueryRow("SELECT id FROM users WHERE username != '' AND LOWER(username) = LOWER(?) AND id != ?", cleanUser, userID).Scan(&existingID); err == nil {
		return nil, errors.New("este nome de usuário já está em uso")
	}

	if _, err := a.db.Exec("UPDATE users SET username = ? WHERE id = ?", cleanUser, userID); err != nil {
		return nil, err
	}

	var email string
	_ = a.db.QueryRow("SELECT email FROM users WHERE id = ?", userID).Scan(&email)
	return &User{ID: userID, Username: cleanUser, Email: email}, nil
}

// --- Busca, Stream & Letras (AuraHiFi) ---

func (a *App) SearchMusic(query string) ([]Track, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return []Track{}, nil
	}

	data, err := a.apiRequest(http.MethodGet, "/api/search?q="+url.QueryEscape(query), nil)
	if err != nil {
		return nil, err
	}

	var payload struct {
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}

	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}
	return tracks, nil
}

func (a *App) GetStreamURL(trackID, streamPath string) (string, error) {
	trackID = strings.TrimSpace(trackID)
	streamPath = strings.TrimSpace(streamPath)

	if a.db != nil && a.localPort > 0 && trackID != "" {
		var fileName string
		err := a.db.QueryRow("SELECT file_name FROM offline_tracks WHERE track_id = ?", trackID).Scan(&fileName)
		if err == nil && fileName != "" {
			if dir, dErr := offlineDir(); dErr == nil {
				if _, sErr := os.Stat(filepath.Join(dir, fileName)); sErr == nil {
					return fmt.Sprintf("http://127.0.0.1:%d/offline/%s", a.localPort, url.PathEscape(fileName)), nil
				}
			}
		}
	}

	baseURL := a.GetServerURL()
	var remoteURL string
	if streamPath != "" {
		remoteURL = resolveAbsoluteURL(baseURL, streamPath)
	} else {
		if trackID == "" {
			return "", errors.New("ID da faixa vazio")
		}
		remoteURL = fmt.Sprintf("%s/api/stream/yt/%s", baseURL, url.PathEscape(trackID))
	}

	if a.localPort > 0 {
		return fmt.Sprintf("http://127.0.0.1:%d/stream-proxy?url=%s", a.localPort, url.QueryEscape(remoteURL)), nil
	}
	return remoteURL, nil
}

func (a *App) GetLyrics(title, artist string) (*Lyrics, error) {
	q := fmt.Sprintf("/api/lyrics?title=%s&artist=%s", url.QueryEscape(title), url.QueryEscape(artist))
	data, err := a.apiRequest(http.MethodGet, q, nil)
	if err != nil {
		return &Lyrics{}, err
	}
	var res Lyrics
	if err := json.Unmarshal(data, &res); err != nil {
		return &Lyrics{}, err
	}
	return &res, nil
}

// --- Playlists (AuraHiFi) ---

func (a *App) ListPlaylists() ([]Playlist, error) {
	data, err := a.apiRequest(http.MethodGet, "/api/playlists", nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Playlists []struct {
			ID         int64  `json:"id"`
			Name       string `json:"name"`
			Source     string `json:"source"`
			Cover      string `json:"cover"`
			TrackCount int    `json:"track_count"`
		} `json:"playlists"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}

	baseURL := a.GetServerURL()
	list := make([]Playlist, 0, len(payload.Playlists))
	for _, p := range payload.Playlists {
		list = append(list, Playlist{
			ID:         p.ID,
			Name:       p.Name,
			Source:     p.Source,
			Cover:      resolveAbsoluteURL(baseURL, p.Cover),
			TrackCount: p.TrackCount,
		})
	}
	return list, nil
}

func (a *App) CreatePlaylist(name string) (*Playlist, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("digite um nome para a playlist")
	}
	data, err := a.apiRequest(http.MethodPost, "/api/playlists", map[string]string{"name": name})
	if err != nil {
		return nil, err
	}
	var raw struct {
		ID         int64  `json:"id"`
		Name       string `json:"name"`
		Source     string `json:"source"`
		Cover      string `json:"cover"`
		TrackCount int    `json:"track_count"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	return &Playlist{
		ID:         raw.ID,
		Name:       raw.Name,
		Source:     raw.Source,
		Cover:      resolveAbsoluteURL(a.GetServerURL(), raw.Cover),
		TrackCount: raw.TrackCount,
	}, nil
}

func (a *App) DeletePlaylist(playlistID int64) error {
	_, err := a.apiRequest(http.MethodDelete, fmt.Sprintf("/api/playlists/%d", playlistID), nil)
	return err
}

func (a *App) GetPlaylist(playlistID int64) (*PlaylistDetail, error) {
	data, err := a.apiRequest(http.MethodGet, fmt.Sprintf("/api/playlists/%d", playlistID), nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Playlist struct {
			ID     int64  `json:"id"`
			Name   string `json:"name"`
			Source string `json:"source"`
			Cover  string `json:"cover"`
		} `json:"playlist"`
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}

	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}

	return &PlaylistDetail{
		Playlist: Playlist{
			ID:         payload.Playlist.ID,
			Name:       payload.Playlist.Name,
			Source:     payload.Playlist.Source,
			Cover:      resolveAbsoluteURL(a.GetServerURL(), payload.Playlist.Cover),
			TrackCount: len(tracks),
		},
		Tracks: tracks,
	}, nil
}

func (a *App) AddTrackToPlaylist(playlistID int64, track Track) error {
	baseURL := a.GetServerURL()
	cover := track.RawCover
	if cover == "" {
		cover = track.Thumbnail
	}
	streamRel := toRelativeStreamPath(baseURL, track.StreamURL)
	if streamRel == "" && track.ID != "" {
		streamRel = "/api/stream/yt/" + url.PathEscape(track.ID)
	}
	source := track.Source
	if source == "" {
		source = "youtube"
	}
	quality := track.Quality
	if quality == "" {
		quality = "YOUTUBE"
	}

	payload := map[string]any{
		"id":         track.ID,
		"source":     source,
		"title":      track.Title,
		"artist":     track.Artist,
		"album":      track.Album,
		"duration":   track.Duration,
		"quality":    quality,
		"hires":      track.Hires,
		"cover":      cover,
		"stream_url": streamRel,
	}
	_, err := a.apiRequest(http.MethodPost, fmt.Sprintf("/api/playlists/%d/tracks", playlistID), payload)
	return err
}

func (a *App) RemoveTrackFromPlaylist(playlistID, rowID int64) error {
	_, err := a.apiRequest(http.MethodDelete, fmt.Sprintf("/api/playlists/%d/tracks/%d", playlistID, rowID), nil)
	return err
}

func (a *App) ImportPlaylist(playlistURL, customName string) (*ImportResult, error) {
	playlistURL = strings.TrimSpace(playlistURL)
	if playlistURL == "" {
		return nil, errors.New("cole o link da playlist do Spotify ou YouTube Music")
	}
	data, err := a.apiRequest(http.MethodPost, "/api/playlists/import", map[string]string{
		"url":  playlistURL,
		"name": strings.TrimSpace(customName),
	})
	if err != nil {
		return nil, err
	}
	var res ImportResult
	if err := json.Unmarshal(data, &res); err != nil {
		return nil, err
	}
	_ = a.LinkPlaylistSync(res.ID, playlistURL)
	return &res, nil
}

func (a *App) RefreshPlaylistCovers(playlistID int64) ([]Track, error) {
	data, err := a.apiRequest(http.MethodPost, fmt.Sprintf("/api/playlists/%d/refresh-covers", playlistID), nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}
	return tracks, nil
}

// --- Downloads & Biblioteca Offline ---

func safeFileKey(track Track) string {
	key := track.ID
	if key == "" {
		key = track.Title + "_" + track.Artist + "_" + track.StreamURL
	}
	var b strings.Builder
	for _, r := range key {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	clean := b.String()
	if len(clean) >= 4 && len(clean) <= 64 {
		return clean
	}
	sum := sha1.Sum([]byte(key))
	return hex.EncodeToString(sum[:12])
}

func extensionFromResponse(resp *http.Response) string {
	if cd := resp.Header.Get("Content-Disposition"); cd != "" {
		if _, params, err := mime.ParseMediaType(cd); err == nil {
			if ext := strings.ToLower(filepath.Ext(params["filename"])); ext != "" {
				return ext
			}
		}
	}
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	switch {
	case strings.Contains(ct, "webm"):
		return ".webm"
	case strings.Contains(ct, "mpeg"), strings.Contains(ct, "mp3"):
		return ".mp3"
	case strings.Contains(ct, "flac"):
		return ".flac"
	case strings.Contains(ct, "ogg"), strings.Contains(ct, "opus"):
		return ".ogg"
	default:
		return ".m4a"
	}
}

func (a *App) DownloadTrack(track Track) (*Track, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	if track.ID == "" {
		track.ID = safeFileKey(track)
	}

	dir, err := offlineDir()
	if err != nil {
		return nil, err
	}

	baseURL := a.GetServerURL()
	streamRel := toRelativeStreamPath(baseURL, track.StreamURL)
	endpoint := fmt.Sprintf(
		"%s/api/download?title=%s&artist=%s&stream_url=%s",
		baseURL,
		url.QueryEscape(track.Title),
		url.QueryEscape(track.Artist),
		url.QueryEscape(streamRel),
	)

	ctx := a.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}

	resp, err := a.downloadClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("falha ao baixar do servidor: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("download retornou HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	ext := extensionFromResponse(resp)
	fileName := safeFileKey(track) + ext
	finalPath := filepath.Join(dir, fileName)
	tmpPath := finalPath + ".part"

	out, err := os.Create(tmpPath)
	if err != nil {
		return nil, err
	}
	if _, err := io.Copy(out, resp.Body); err != nil {
		out.Close()
		_ = os.Remove(tmpPath)
		return nil, err
	}
	out.Close()

	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return nil, err
	}

	_, err = a.db.Exec(`
		INSERT INTO offline_tracks (track_id, title, artist, album, duration, thumbnail, source, quality, file_name)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(track_id) DO UPDATE SET
			title = excluded.title,
			artist = excluded.artist,
			album = excluded.album,
			duration = excluded.duration,
			thumbnail = excluded.thumbnail,
			file_name = excluded.file_name
	`, track.ID, track.Title, track.Artist, track.Album, track.Duration, track.Thumbnail, "offline", "OFFLINE", fileName)
	if err != nil {
		return nil, err
	}

	track.Offline = true
	return &track, nil
}

func (a *App) ListOfflineTracks() ([]Track, error) {
	if a.db == nil {
		return []Track{}, nil
	}
	dir, err := offlineDir()
	if err != nil {
		return nil, err
	}

	rows, err := a.db.Query(`
		SELECT track_id, title, artist, album, duration, thumbnail, quality, file_name
		FROM offline_tracks
		ORDER BY created_at DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	tracks := []Track{}
	for rows.Next() {
		var t Track
		var fileName string
		if err := rows.Scan(&t.ID, &t.Title, &t.Artist, &t.Album, &t.Duration, &t.Thumbnail, &t.Quality, &fileName); err != nil {
			continue
		}
		if _, err := os.Stat(filepath.Join(dir, fileName)); err != nil {
			continue
		}
		t.Source = "offline"
		t.Offline = true
		tracks = append(tracks, t)
	}
	return tracks, nil
}

func (a *App) DeleteOfflineTrack(trackID string) error {
	if a.db == nil {
		return nil
	}
	var fileName string
	err := a.db.QueryRow("SELECT file_name FROM offline_tracks WHERE track_id = ?", trackID).Scan(&fileName)
	if err == nil && fileName != "" {
		if dir, dErr := offlineDir(); dErr == nil {
			_ = os.Remove(filepath.Join(dir, fileName))
		}
	}
	_, err = a.db.Exec("DELETE FROM offline_tracks WHERE track_id = ?", trackID)
	return err
}

// --- Jam (Ouvir junto) ---

func (a *App) CreateJam(name, host string) (*JamInfo, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("faça login para criar uma Jam")
	}
	data, err := a.apiRequest(http.MethodPost, "/api/jam/create", map[string]string{
		"name": strings.TrimSpace(name),
		"host": host,
	})
	if err != nil {
		return nil, err
	}
	var info JamInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return nil, err
	}
	return &info, nil
}

func (a *App) CheckJam(code string) (*JamInfo, error) {
	clean := strings.ToUpper(strings.TrimSpace(code))
	if clean == "" {
		return nil, errors.New("digite o código da Jam")
	}
	data, err := a.apiRequest(http.MethodGet, "/api/jam/"+url.PathEscape(clean), nil)
	if err != nil {
		return nil, err
	}
	var info JamInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return nil, err
	}
	return &info, nil
}

// --- Sync grátis de Playlists & Descobertas do Chafy ---

func (a *App) LinkPlaylistSync(playlistID int64, sourceURL string) error {
	sourceURL = strings.TrimSpace(sourceURL)
	if sourceURL == "" {
		return errors.New("cole o link da playlist do Spotify ou YouTube")
	}
	_, err := a.apiRequest(http.MethodPost, fmt.Sprintf("/api/playlists/%d/link-sync", playlistID), map[string]string{
		"url": sourceURL,
	})
	return err
}

func (a *App) GetPlaylistSyncInfo(playlistID int64) (*SyncInfo, error) {
	data, err := a.apiRequest(http.MethodGet, fmt.Sprintf("/api/playlists/%d/sync-info", playlistID), nil)
	if err != nil {
		return &SyncInfo{}, err
	}
	var info SyncInfo
	if err := json.Unmarshal(data, &info); err != nil {
		return &SyncInfo{}, err
	}
	return &info, nil
}

func (a *App) SyncPlaylist(playlistID int64) (*SyncResult, error) {
	data, err := a.apiRequest(http.MethodPost, fmt.Sprintf("/api/playlists/%d/sync", playlistID), nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Added  int              `json:"added"`
		Total  int              `json:"total"`
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}
	return &SyncResult{
		Added:  payload.Added,
		Total:  payload.Total,
		Tracks: tracks,
	}, nil
}

func (a *App) SyncAllPlaylists() (*SyncAllResult, error) {
	data, err := a.apiRequest(http.MethodPost, "/api/playlists/sync-all", nil)
	if err != nil {
		return nil, err
	}
	var res SyncAllResult
	if err := json.Unmarshal(data, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (a *App) RecordPlay(track Track) error {
	if track.ID == "" || track.Title == "" {
		return nil
	}
	cover := track.RawCover
	if cover == "" {
		cover = track.Thumbnail
	}
	streamRel := toRelativeStreamPath(a.GetServerURL(), track.StreamURL)
	payload := map[string]any{
		"id":         track.ID,
		"title":      track.Title,
		"artist":     track.Artist,
		"album":      track.Album,
		"duration":   track.Duration,
		"cover":      cover,
		"source":     track.Source,
		"quality":    track.Quality,
		"stream_url": streamRel,
	}
	_, err := a.apiRequest(http.MethodPost, "/api/history/play", payload)
	return err
}

func (a *App) GetRecentHistory() ([]Track, error) {
	data, err := a.apiRequest(http.MethodGet, "/api/history/recent", nil)
	if err != nil {
		return []Track{}, err
	}
	var payload struct {
		Tracks []map[string]any `json:"tracks"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return []Track{}, err
	}
	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}
	return tracks, nil
}

func (a *App) GetDiscover(refresh bool) (*DiscoverResponse, error) {
	path := "/api/discover"
	if refresh {
		path = "/api/discover?refresh=true"
	}
	data, err := a.apiRequest(http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Tracks      []map[string]any `json:"tracks"`
		GeneratedAt int64            `json:"generated_at"`
		BasedOn     []string         `json:"based_on"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	offSet := a.offlineIDSet()
	tracks := make([]Track, 0, len(payload.Tracks))
	for _, raw := range payload.Tracks {
		if t, ok := a.mapRawTrack(raw, offSet); ok {
			tracks = append(tracks, t)
		}
	}
	return &DiscoverResponse{
		Tracks:      tracks,
		GeneratedAt: payload.GeneratedAt,
		BasedOn:     payload.BasedOn,
	}, nil
}