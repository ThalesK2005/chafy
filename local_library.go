package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"math/rand"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	chafyLazyPrefix = "chafy-lazy:"
	discoverCacheTTL = 6 * 3600 // 6 horas
)

var (
	reSpotifyURL   = regexp.MustCompile(`open\.spotify\.com/(?:intl-[a-z-]+/)?(track|playlist|album)/([A-Za-z0-9]+)`)
	reSpotifyID    = regexp.MustCompile(`^[A-Za-z0-9]{22}$`)
	reNextData     = regexp.MustCompile(`(?s)<script id="__NEXT_DATA__" type="application/json">(.*?)</script>`)
	reHTMLTitle    = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reBrackets     = regexp.MustCompile(`[\(\[].*?[\)\]]`)
	reTopicSuffix  = regexp.MustCompile(`(?i)\s*-\s*Topic$`)
	reNonAlphaNum  = regexp.MustCompile(`[^\p{L}\p{N}]+`)
)

func (a *App) initLocalLibrarySchema() {
	if a.db == nil {
		return
	}
	_, _ = a.db.Exec(`PRAGMA foreign_keys = ON;`)
	_, _ = a.db.Exec(`PRAGMA busy_timeout = 5000;`)

	stmts := []string{
		`CREATE TABLE IF NOT EXISTS chafy_playlists (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL,
			source TEXT DEFAULT 'custom',
			cover TEXT DEFAULT '',
			sync_url TEXT DEFAULT '',
			last_synced INTEGER DEFAULT 0,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);`,
		`CREATE TABLE IF NOT EXISTS chafy_playlist_tracks (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			playlist_id INTEGER NOT NULL,
			track_id TEXT DEFAULT '',
			source TEXT DEFAULT 'youtube',
			title TEXT NOT NULL,
			artist TEXT DEFAULT '',
			album TEXT DEFAULT '',
			duration INTEGER DEFAULT 0,
			quality TEXT DEFAULT '',
			hires INTEGER DEFAULT 0,
			cover TEXT DEFAULT '',
			stream_url TEXT DEFAULT '',
			position INTEGER DEFAULT 0,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			FOREIGN KEY (playlist_id) REFERENCES chafy_playlists(id) ON DELETE CASCADE
		);`,
		`CREATE INDEX IF NOT EXISTS idx_chafy_pl_tracks_pl ON chafy_playlist_tracks(playlist_id, position, id);`,
		`CREATE TABLE IF NOT EXISTS chafy_play_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			track_id TEXT NOT NULL,
			title TEXT NOT NULL,
			artist TEXT DEFAULT '',
			album TEXT DEFAULT '',
			duration INTEGER DEFAULT 0,
			cover TEXT DEFAULT '',
			source TEXT DEFAULT 'youtube',
			quality TEXT DEFAULT '',
			stream_url TEXT DEFAULT '',
			played_at INTEGER NOT NULL
		);`,
		`CREATE INDEX IF NOT EXISTS idx_chafy_history_played ON chafy_play_history(played_at DESC);`,
		`CREATE TABLE IF NOT EXISTS chafy_discover_cache (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			tracks_json TEXT NOT NULL,
			based_on_json TEXT NOT NULL,
			generated_at INTEGER NOT NULL
		);`,
	}

	for _, stmt := range stmts {
		if _, err := a.db.Exec(stmt); err != nil {
			println("Erro ao criar tabela local:", err.Error())
		}
	}
}

func makeLazyStreamURL(rowID int64, title, artist string) string {
	q := strings.TrimSpace(title + " " + artist)
	return fmt.Sprintf("%s%d?q=%s", chafyLazyPrefix, rowID, url.QueryEscape(q))
}

func parseLazyStreamURL(streamPath string) (rowID int64, query string, ok bool) {
	if !strings.HasPrefix(streamPath, chafyLazyPrefix) {
		return 0, "", false
	}
	rest := strings.TrimPrefix(streamPath, chafyLazyPrefix)
	idPart := rest
	if idx := strings.Index(rest, "?"); idx >= 0 {
		idPart = rest[:idx]
		if vals, err := url.ParseQuery(rest[idx+1:]); err == nil {
			query = strings.TrimSpace(vals.Get("q"))
		}
	}
	if n, err := strconv.ParseInt(strings.TrimSpace(idPart), 10, 64); err == nil && n > 0 {
		rowID = n
	}
	return rowID, query, true
}

func (a *App) resolveLazyStream(streamPath string) (string, string, error) {
	rowID, query, ok := parseLazyStreamURL(streamPath)
	if !ok {
		return "", streamPath, nil
	}

	// Se existir no SQLite local, checa se já foi resolvido antes
	var dbTitle, dbArtist, dbStream, dbTrackID string
	hasLocalRow := false
	if a.db != nil && rowID > 0 {
		err := a.db.QueryRow(
			`SELECT title, artist, stream_url, track_id FROM chafy_playlist_tracks WHERE id = ?`,
			rowID,
		).Scan(&dbTitle, &dbArtist, &dbStream, &dbTrackID)
		if err == nil {
			hasLocalRow = true
			if dbStream != "" && !strings.HasPrefix(dbStream, chafyLazyPrefix) {
				// Confere se corresponde à mesma faixa (evita colisão de rowID vindo de Jam de outro PC)
				if query == "" || normalizeTrackKey(dbTitle, dbArtist) == normalizeTrackKey(query, "") || strings.Contains(strings.ToLower(query), strings.ToLower(strings.TrimSpace(dbTitle))) {
					return dbTrackID, dbStream, nil
				}
			}
			if query == "" {
				query = strings.TrimSpace(dbTitle + " " + dbArtist)
			}
		}
	}

	if query == "" {
		return "", "", errors.New("não foi possível identificar a faixa para reprodução")
	}

	// Busca stateless no servidor pelo áudio da faixa
	results, err := a.SearchMusic(query + " official audio")
	if err != nil || len(results) == 0 {
		results, err = a.SearchMusic(query)
		if err != nil {
			return "", "", err
		}
		if len(results) == 0 {
			return "", "", errors.New("áudio não encontrado para esta faixa")
		}
	}

	hit := results[0]
	resolvedStream := toRelativeStreamPath(a.GetServerURL(), hit.StreamURL)
	if resolvedStream == "" && hit.ID != "" {
		resolvedStream = "/api/stream/yt/" + url.PathEscape(hit.ID)
	}
	if resolvedStream == "" {
		return "", "", errors.New("stream indisponível para esta faixa")
	}

	// Salva o stream resolvido no SQLite local para tocar instantaneamente nas próximas vezes
	if hasLocalRow && a.db != nil && rowID > 0 {
		if dbStream == streamPath || strings.HasPrefix(dbStream, chafyLazyPrefix) {
			newTrackID := hit.ID
			if newTrackID == "" {
				newTrackID = dbTrackID
			}
			_, _ = a.db.Exec(
				`UPDATE chafy_playlist_tracks SET stream_url = ?, track_id = ? WHERE id = ?`,
				resolvedStream, newTrackID, rowID,
			)
		}
	}

	return hit.ID, resolvedStream, nil
}

func normalizeTrackKey(title, artist string) string {
	cleanTitle := strings.ToLower(strings.TrimSpace(reBrackets.ReplaceAllString(title, "")))
	cleanArtist := strings.ToLower(strings.TrimSpace(reTopicSuffix.ReplaceAllString(artist, "")))
	cleanTitle = strings.TrimSpace(reNonAlphaNum.ReplaceAllString(cleanTitle, " "))
	cleanArtist = strings.TrimSpace(reNonAlphaNum.ReplaceAllString(cleanArtist, " "))
	return cleanTitle + "|" + cleanArtist
}

// --- Playlists Locais (SQLite) ---

func (a *App) loadLocalPlaylistTracks(playlistID int64) ([]Track, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	rows, err := a.db.Query(`
		SELECT id, track_id, source, title, artist, album, duration, quality, hires, cover, stream_url
		FROM chafy_playlist_tracks
		WHERE playlist_id = ?
		ORDER BY position ASC, id ASC
	`, playlistID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	baseURL := a.GetServerURL()
	offSet := a.offlineIDSet()
	tracks := []Track{}

	for rows.Next() {
		var t Track
		var hiresInt int
		var rawCover, streamURL string
		if err := rows.Scan(
			&t.RowID, &t.ID, &t.Source, &t.Title, &t.Artist, &t.Album,
			&t.Duration, &t.Quality, &hiresInt, &rawCover, &streamURL,
		); err != nil {
			continue
		}
		if t.ID == "" {
			t.ID = fmt.Sprintf("row-%d", t.RowID)
		}
		if streamURL == "" {
			if t.Source == "spotify" {
				streamURL = makeLazyStreamURL(t.RowID, t.Title, t.Artist)
			} else if t.ID != "" {
				streamURL = "/api/stream/yt/" + url.PathEscape(t.ID)
			}
		}
		t.Hires = hiresInt != 0
		t.RawCover = rawCover
		t.Thumbnail = resolveAbsoluteURL(baseURL, rawCover)
		t.StreamURL = streamURL
		t.Offline = offSet[t.ID]
		tracks = append(tracks, t)
	}
	return tracks, nil
}

func (a *App) ListPlaylists() ([]Playlist, error) {
	if a.db == nil {
		return []Playlist{}, errors.New("banco de dados local não inicializado")
	}
	rows, err := a.db.Query(`
		SELECT p.id, p.name, p.source, p.cover, COUNT(pt.id) AS track_count
		FROM chafy_playlists p
		LEFT JOIN chafy_playlist_tracks pt ON pt.playlist_id = p.id
		GROUP BY p.id
		ORDER BY p.created_at DESC, p.id DESC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	baseURL := a.GetServerURL()
	list := []Playlist{}
	for rows.Next() {
		var p Playlist
		if err := rows.Scan(&p.ID, &p.Name, &p.Source, &p.Cover, &p.TrackCount); err != nil {
			continue
		}
		p.Cover = resolveAbsoluteURL(baseURL, p.Cover)
		list = append(list, p)
	}
	return list, nil
}

func (a *App) CreatePlaylist(name string) (*Playlist, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, errors.New("digite um nome para a playlist")
	}
	res, err := a.db.Exec(
		`INSERT INTO chafy_playlists (name, source, cover) VALUES (?, 'custom', '')`,
		name,
	)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return &Playlist{
		ID:         id,
		Name:       name,
		Source:     "custom",
		Cover:      "",
		TrackCount: 0,
	}, nil
}

func (a *App) DeletePlaylist(playlistID int64) error {
	if a.db == nil {
		return errors.New("banco de dados local não inicializado")
	}
	_, _ = a.db.Exec(`DELETE FROM chafy_playlist_tracks WHERE playlist_id = ?`, playlistID)
	_, err := a.db.Exec(`DELETE FROM chafy_playlists WHERE id = ?`, playlistID)
	return err
}

func (a *App) GetPlaylist(playlistID int64) (*PlaylistDetail, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	var pl Playlist
	err := a.db.QueryRow(
		`SELECT id, name, source, cover FROM chafy_playlists WHERE id = ?`,
		playlistID,
	).Scan(&pl.ID, &pl.Name, &pl.Source, &pl.Cover)
	if err == sql.ErrNoRows {
		return nil, errors.New("playlist não encontrada")
	}
	if err != nil {
		return nil, err
	}

	tracks, err := a.loadLocalPlaylistTracks(playlistID)
	if err != nil {
		return nil, err
	}

	pl.Cover = resolveAbsoluteURL(a.GetServerURL(), pl.Cover)
	pl.TrackCount = len(tracks)
	return &PlaylistDetail{
		Playlist: pl,
		Tracks:   tracks,
	}, nil
}

func (a *App) AddTrackToPlaylist(playlistID int64, track Track) error {
	if a.db == nil {
		return errors.New("banco de dados local não inicializado")
	}
	var plCover string
	if err := a.db.QueryRow(`SELECT cover FROM chafy_playlists WHERE id = ?`, playlistID).Scan(&plCover); err != nil {
		if err == sql.ErrNoRows {
			return errors.New("playlist não encontrada")
		}
		return err
	}

	var nextPos int
	_ = a.db.QueryRow(
		`SELECT COALESCE(MAX(position), -1) + 1 FROM chafy_playlist_tracks WHERE playlist_id = ?`,
		playlistID,
	).Scan(&nextPos)

	baseURL := a.GetServerURL()
	cover := strings.TrimSpace(track.RawCover)
	if cover == "" {
		cover = strings.TrimSpace(track.Thumbnail)
	}
	streamRel := toRelativeStreamPath(baseURL, track.StreamURL)
	if streamRel == "" && track.ID != "" && !strings.HasPrefix(track.ID, "row-") {
		streamRel = "/api/stream/yt/" + url.PathEscape(track.ID)
	}
	source := strings.TrimSpace(track.Source)
	if source == "" {
		source = "youtube"
	}
	quality := strings.TrimSpace(track.Quality)
	if quality == "" {
		quality = "YOUTUBE"
	}
	hiresInt := 0
	if track.Hires {
		hiresInt = 1
	}

	res, err := a.db.Exec(`
		INSERT INTO chafy_playlist_tracks
			(playlist_id, track_id, source, title, artist, album, duration, quality, hires, cover, stream_url, position)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, playlistID, track.ID, source, track.Title, track.Artist, track.Album, track.Duration, quality, hiresInt, cover, streamRel, nextPos)
	if err != nil {
		return err
	}

	if streamRel == "" {
		if rowID, rErr := res.LastInsertId(); rErr == nil {
			lazyURL := makeLazyStreamURL(rowID, track.Title, track.Artist)
			_, _ = a.db.Exec(`UPDATE chafy_playlist_tracks SET stream_url = ? WHERE id = ?`, lazyURL, rowID)
		}
	}

	if strings.TrimSpace(plCover) == "" && cover != "" {
		_, _ = a.db.Exec(`UPDATE chafy_playlists SET cover = ? WHERE id = ?`, cover, playlistID)
	}
	return nil
}

func (a *App) RemoveTrackFromPlaylist(playlistID, rowID int64) error {
	if a.db == nil {
		return errors.New("banco de dados local não inicializado")
	}
	_, err := a.db.Exec(
		`DELETE FROM chafy_playlist_tracks WHERE id = ? AND playlist_id = ?`,
		rowID, playlistID,
	)
	return err
}

// --- Extração direta de Spotify & YouTube (sem salvar no servidor remoto) ---

type importedTrackItem struct {
	ID        string
	Source    string
	Title     string
	Artist    string
	Album     string
	Duration  int
	Quality   string
	Cover     string
	StreamURL string
}

func (a *App) httpGetBytes(targetURL string, timeout time.Duration) ([]byte, int, error) {
	ctx := a.ctx
	if ctx == nil {
		ctx = context.Background()
	}
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")
	req.Header.Set("Accept-Language", "pt-BR,pt;q=0.9,en;q=0.8")

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	return data, resp.StatusCode, err
}

func (a *App) fetchTrackCover(title, artist, spTrackID string) string {
	if spTrackID != "" && reSpotifyID.MatchString(spTrackID) {
		oembedURL := "https://open.spotify.com/oembed?url=" + url.QueryEscape("https://open.spotify.com/track/"+spTrackID)
		if data, status, err := a.httpGetBytes(oembedURL, 8*time.Second); err == nil && status == http.StatusOK {
			var res struct {
				ThumbnailURL string `json:"thumbnail_url"`
			}
			if json.Unmarshal(data, &res) == nil && strings.TrimSpace(res.ThumbnailURL) != "" {
				return strings.TrimSpace(res.ThumbnailURL)
			}
		}
	}

	cleanTitle := strings.TrimSpace(reBrackets.ReplaceAllString(title, ""))
	cleanArtist := strings.TrimSpace(reTopicSuffix.ReplaceAllString(artist, ""))
	query := strings.TrimSpace(cleanTitle + " " + cleanArtist)
	if query != "" {
		itunesURL := "https://itunes.apple.com/search?media=music&entity=song&limit=1&term=" + url.QueryEscape(query)
		if data, status, err := a.httpGetBytes(itunesURL, 8*time.Second); err == nil && status == http.StatusOK {
			var res struct {
				Results []struct {
					ArtworkURL100 string `json:"artworkUrl100"`
				} `json:"results"`
			}
			if json.Unmarshal(data, &res) == nil && len(res.Results) > 0 {
				art := strings.TrimSpace(res.Results[0].ArtworkURL100)
				if art != "" {
					return strings.ReplaceAll(art, "100x100bb", "600x600bb")
				}
			}
		}
	}

	return ""
}

func (a *App) fetchSpotifyCollection(rawURL string) (string, string, []importedTrackItem, error) {
	m := reSpotifyURL.FindStringSubmatch(rawURL)
	if len(m) < 3 {
		return "", "", nil, errors.New("link do Spotify inválido")
	}
	kind, spID := m[1], m[2]

	embedURL := fmt.Sprintf("https://open.spotify.com/embed/%s/%s", kind, spID)
	body, status, err := a.httpGetBytes(embedURL, 15*time.Second)
	if err == nil && status == http.StatusOK {
		nextMatch := reNextData.FindSubmatch(body)
		if len(nextMatch) >= 2 {
			var root map[string]any
			if json.Unmarshal(nextMatch[1], &root) == nil {
				entity := digMap(root, "props", "pageProps", "state", "data", "entity")
				if entity != nil {
					plName := firstString(entity, "name", "title")
					if plName == "" {
						plName = "Playlist Spotify"
					}
					plCover := extractSpotifyCover(entity)
					items := []importedTrackItem{}

					if trackList, ok := entity["trackList"].([]any); ok && len(trackList) > 0 {
						for _, rawItem := range trackList {
							tm, ok := rawItem.(map[string]any)
							if !ok {
								continue
							}
							title := strings.TrimSpace(firstString(tm, "title"))
							if title == "" {
								continue
							}
							artist := strings.TrimSpace(strings.ReplaceAll(firstString(tm, "subtitle"), "\u00a0", " "))
							if artist == "" {
								artist = "Spotify"
							}
							uri := firstString(tm, "uri")
							spTid := ""
							if strings.Contains(uri, "spotify:track:") {
								parts := strings.Split(uri, ":")
								spTid = parts[len(parts)-1]
							}
							durMs := parseDuration(tm["duration"])
							items = append(items, importedTrackItem{
								ID:       spTid,
								Source:   "spotify",
								Title:    title,
								Artist:   artist,
								Album:    plName,
								Duration: durMs / 1000,
								Quality:  "SPOTIFY",
								Cover:    plCover,
							})
						}

						if kind == "playlist" && len(items) > 0 {
							var wg sync.WaitGroup
							sem := make(chan struct{}, 8)
							for i := range items {
								wg.Add(1)
								go func(idx int) {
									defer wg.Done()
									sem <- struct{}{}
									defer func() { <-sem }()
									if c := a.fetchTrackCover(items[idx].Title, items[idx].Artist, items[idx].ID); c != "" {
										items[idx].Cover = c
									}
								}(i)
							}
							wg.Wait()
						}
					} else if kind == "track" {
						artists := []string{}
						if arr, ok := entity["artists"].([]any); ok {
							for _, aItem := range arr {
								if am, ok := aItem.(map[string]any); ok {
									if n := firstString(am, "name"); n != "" {
										artists = append(artists, n)
									}
								}
							}
						}
						artistStr := strings.Join(artists, ", ")
						if artistStr == "" {
							artistStr = "Spotify"
						}
						items = append(items, importedTrackItem{
							ID:       spID,
							Source:   "spotify",
							Title:    plName,
							Artist:   artistStr,
							Album:    plName,
							Duration: parseDuration(entity["duration"]) / 1000,
							Quality:  "SPOTIFY",
							Cover:    plCover,
						})
					}

					if len(items) > 0 {
						return plName, plCover, items, nil
					}
				}
			}
		}
	}

	// Fallback oEmbed (para faixas individuais)
	oembedURL := "https://open.spotify.com/oembed?url=" + url.QueryEscape(rawURL)
	if data, st, oErr := a.httpGetBytes(oembedURL, 10*time.Second); oErr == nil && st == http.StatusOK {
		var res struct {
			Title        string `json:"title"`
			ThumbnailURL string `json:"thumbnail_url"`
		}
		if json.Unmarshal(data, &res) == nil && strings.TrimSpace(res.Title) != "" {
			return res.Title, res.ThumbnailURL, []importedTrackItem{
				{
					ID:       spID,
					Source:   "spotify",
					Title:    res.Title,
					Artist:   "Spotify",
					Album:    res.Title,
					Duration: 0,
					Quality:  "SPOTIFY",
					Cover:    res.ThumbnailURL,
				},
			}, nil
		}
	}

	return "", "", nil, errors.New("não foi possível ler essa playlist do Spotify. Verifique se ela está pública")
}

func digMap(root map[string]any, keys ...string) map[string]any {
	cur := root
	for _, k := range keys {
		next, ok := cur[k].(map[string]any)
		if !ok {
			return nil
		}
		cur = next
	}
	return cur
}

func extractSpotifyCover(entity map[string]any) string {
	if ca, ok := entity["coverArt"].(map[string]any); ok {
		if sources, ok := ca["sources"].([]any); ok && len(sources) > 0 {
			if first, ok := sources[0].(map[string]any); ok {
				if u := firstString(first, "url"); u != "" {
					return u
				}
			}
		}
	}
	if vi, ok := entity["visualIdentity"].(map[string]any); ok {
		if imgs, ok := vi["image"].([]any); ok && len(imgs) > 0 {
			if first, ok := imgs[0].(map[string]any); ok {
				if u := firstString(first, "url"); u != "" {
					return u
				}
			}
		}
	}
	return ""
}

func (a *App) fetchYouTubePlaylistTitle(rawURL string) string {
	body, status, err := a.httpGetBytes(rawURL, 8*time.Second)
	if err != nil || status != http.StatusOK {
		return ""
	}
	m := reHTMLTitle.FindSubmatch(body)
	if len(m) < 2 {
		return ""
	}
	title := html.UnescapeString(strings.TrimSpace(string(m[1])))
	for _, suffix := range []string{" - YouTube Music", " - YouTube"} {
		title = strings.TrimSuffix(title, suffix)
	}
	title = strings.TrimSpace(title)
	if strings.EqualFold(title, "YouTube") || strings.EqualFold(title, "YouTube Music") {
		return ""
	}
	return title
}

func (a *App) fetchYouTubeCollection(rawURL string) (string, string, []importedTrackItem, error) {
	// Usa /api/search?q=<url> que é 100% stateless no servidor (não grava nada lá)
	tracks, err := a.SearchMusic(rawURL)
	if err != nil {
		return "", "", nil, fmt.Errorf("falha ao ler playlist do YouTube: %w", err)
	}
	if len(tracks) == 0 {
		return "", "", nil, errors.New("nenhuma faixa encontrada. Verifique se a playlist está pública ou não listada")
	}

	plName := a.fetchYouTubePlaylistTitle(rawURL)
	if plName == "" {
		plName = "Playlist YouTube"
	}

	baseURL := a.GetServerURL()
	plCover := ""
	items := make([]importedTrackItem, 0, len(tracks))
	for _, t := range tracks {
		title := strings.TrimSpace(t.Title)
		if title == "" || title == "[Deleted video]" || title == "[Private video]" {
			continue
		}
		cover := strings.TrimSpace(t.RawCover)
		if cover == "" {
			cover = strings.TrimSpace(t.Thumbnail)
		}
		if plCover == "" && cover != "" {
			plCover = cover
		}
		artist := strings.TrimSpace(reTopicSuffix.ReplaceAllString(t.Artist, ""))
		if artist == "" {
			artist = "YouTube Music"
		}
		streamRel := toRelativeStreamPath(baseURL, t.StreamURL)
		if streamRel == "" && t.ID != "" {
			streamRel = "/api/stream/yt/" + url.PathEscape(t.ID)
		}
		quality := t.Quality
		if quality == "" {
			quality = "OPUS RAW"
		}
		items = append(items, importedTrackItem{
			ID:        t.ID,
			Source:    "youtube",
			Title:     title,
			Artist:    artist,
			Album:     plName,
			Duration:  t.Duration,
			Quality:   quality,
			Cover:     cover,
			StreamURL: streamRel,
		})
	}
	if len(items) == 0 {
		return "", "", nil, errors.New("nenhuma faixa disponível encontrada nesta playlist do YouTube")
	}
	return plName, plCover, items, nil
}

func (a *App) resolveExternalPlaylist(rawURL string) (source, plName, plCover string, items []importedTrackItem, err error) {
	rawURL = strings.TrimSpace(rawURL)
	switch {
	case strings.Contains(rawURL, "open.spotify.com"):
		plName, plCover, items, err = a.fetchSpotifyCollection(rawURL)
		return "spotify", plName, plCover, items, err
	case strings.Contains(rawURL, "youtube.com") || strings.Contains(rawURL, "youtu.be"):
		plName, plCover, items, err = a.fetchYouTubeCollection(rawURL)
		return "youtube", plName, plCover, items, err
	default:
		return "", "", "", nil, errors.New("link não reconhecido. Use uma URL de playlist do Spotify ou YouTube Music")
	}
}

func (a *App) ImportPlaylist(playlistURL, customName string) (*ImportResult, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	playlistURL = strings.TrimSpace(playlistURL)
	if playlistURL == "" {
		return nil, errors.New("cole o link da playlist do Spotify ou YouTube Music")
	}

	source, plName, plCover, items, err := a.resolveExternalPlaylist(playlistURL)
	if err != nil {
		return nil, err
	}

	finalName := strings.TrimSpace(customName)
	if finalName == "" {
		finalName = plName
	}
	if finalName == "" {
		finalName = "Playlist Importada"
	}

	now := time.Now().Unix()
	tx, err := a.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	res, err := tx.Exec(
		`INSERT INTO chafy_playlists (name, source, cover, sync_url, last_synced) VALUES (?, ?, ?, ?, ?)`,
		finalName, source, plCover, playlistURL, now,
	)
	if err != nil {
		return nil, err
	}
	plID, _ := res.LastInsertId()

	for idx, it := range items {
		cover := it.Cover
		if cover == "" {
			cover = plCover
		}
		rowRes, insErr := tx.Exec(`
			INSERT INTO chafy_playlist_tracks
				(playlist_id, track_id, source, title, artist, album, duration, quality, hires, cover, stream_url, position)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
		`, plID, it.ID, it.Source, it.Title, it.Artist, finalName, it.Duration, it.Quality, cover, it.StreamURL, idx)
		if insErr != nil {
			err = insErr
			return nil, err
		}
		if it.StreamURL == "" {
			rowID, _ := rowRes.LastInsertId()
			lazyURL := makeLazyStreamURL(rowID, it.Title, it.Artist)
			if _, upErr := tx.Exec(`UPDATE chafy_playlist_tracks SET stream_url = ? WHERE id = ?`, lazyURL, rowID); upErr != nil {
				err = upErr
				return nil, err
			}
		}
	}

	if err = tx.Commit(); err != nil {
		return nil, err
	}

	return &ImportResult{
		ID:       plID,
		Name:     finalName,
		Imported: len(items),
		Source:   source,
	}, nil
}

func (a *App) RefreshPlaylistCovers(playlistID int64) ([]Track, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	var plCover string
	if err := a.db.QueryRow(`SELECT cover FROM chafy_playlists WHERE id = ?`, playlistID).Scan(&plCover); err != nil {
		if err == sql.ErrNoRows {
			return nil, errors.New("playlist não encontrada")
		}
		return nil, err
	}

	rows, err := a.db.Query(
		`SELECT id, track_id, source, title, artist, cover FROM chafy_playlist_tracks WHERE playlist_id = ?`,
		playlistID,
	)
	if err != nil {
		return nil, err
	}

	type coverTarget struct {
		rowID   int64
		trackID string
		source  string
		title   string
		artist  string
	}
	var targets []coverTarget
	for rows.Next() {
		var t coverTarget
		var cover string
		if rows.Scan(&t.rowID, &t.trackID, &t.source, &t.title, &t.artist, &cover) == nil {
			if strings.TrimSpace(cover) == "" || (plCover != "" && cover == plCover) {
				targets = append(targets, t)
			}
		}
	}
	rows.Close()

	if len(targets) > 0 {
		type coverUpdate struct {
			rowID int64
			cover string
		}
		var mu sync.Mutex
		var updates []coverUpdate
		var wg sync.WaitGroup
		sem := make(chan struct{}, 8)

		for _, t := range targets {
			wg.Add(1)
			go func(item coverTarget) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				spID := ""
				if item.source == "spotify" {
					spID = item.trackID
				}
				if c := a.fetchTrackCover(item.title, item.artist, spID); c != "" {
					mu.Lock()
					updates = append(updates, coverUpdate{rowID: item.rowID, cover: c})
					mu.Unlock()
				}
			}(t)
		}
		wg.Wait()

		if len(updates) > 0 {
			if tx, txErr := a.db.Begin(); txErr == nil {
				for _, u := range updates {
					_, _ = tx.Exec(`UPDATE chafy_playlist_tracks SET cover = ? WHERE id = ?`, u.cover, u.rowID)
				}
				_ = tx.Commit()
			}
		}
	}

	return a.loadLocalPlaylistTracks(playlistID)
}

// --- Sync grátis local de Playlists ---

func (a *App) LinkPlaylistSync(playlistID int64, sourceURL string) error {
	if a.db == nil {
		return errors.New("banco de dados local não inicializado")
	}
	sourceURL = strings.TrimSpace(sourceURL)
	if sourceURL == "" {
		return errors.New("cole o link da playlist do Spotify ou YouTube")
	}
	if !strings.Contains(sourceURL, "open.spotify.com") && !strings.Contains(sourceURL, "youtube.com") && !strings.Contains(sourceURL, "youtu.be") {
		return errors.New("link não reconhecido. Use uma URL pública do Spotify ou YouTube")
	}
	res, err := a.db.Exec(`UPDATE chafy_playlists SET sync_url = ? WHERE id = ?`, sourceURL, playlistID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return errors.New("playlist não encontrada")
	}
	return nil
}

func (a *App) GetPlaylistSyncInfo(playlistID int64) (*SyncInfo, error) {
	if a.db == nil {
		return &SyncInfo{}, errors.New("banco de dados local não inicializado")
	}
	var syncURL string
	var lastSynced int64
	err := a.db.QueryRow(
		`SELECT COALESCE(sync_url, ''), COALESCE(last_synced, 0) FROM chafy_playlists WHERE id = ?`,
		playlistID,
	).Scan(&syncURL, &lastSynced)
	if err != nil {
		return &SyncInfo{}, err
	}
	return &SyncInfo{
		Linked:     strings.TrimSpace(syncURL) != "",
		SourceURL:  syncURL,
		LastSynced: lastSynced,
	}, nil
}

func (a *App) SyncPlaylist(playlistID int64) (*SyncResult, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	var plName, plCover, syncURL string
	err := a.db.QueryRow(
		`SELECT name, COALESCE(cover, ''), COALESCE(sync_url, '') FROM chafy_playlists WHERE id = ?`,
		playlistID,
	).Scan(&plName, &plCover, &syncURL)
	if err == sql.ErrNoRows {
		return nil, errors.New("playlist não encontrada")
	}
	if err != nil {
		return nil, err
	}
	syncURL = strings.TrimSpace(syncURL)
	if syncURL == "" {
		return nil, errors.New("vincule um link do Spotify ou YouTube antes de sincronizar")
	}

	_, _, extCover, extItems, err := a.resolveExternalPlaylist(syncURL)
	if err != nil {
		return nil, err
	}

	existingIDs := map[string]bool{}
	existingKeys := map[string]bool{}
	maxPos := -1

	rows, err := a.db.Query(
		`SELECT track_id, title, artist, position FROM chafy_playlist_tracks WHERE playlist_id = ?`,
		playlistID,
	)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var tid, title, artist string
		var pos int
		if rows.Scan(&tid, &title, &artist, &pos) == nil {
			if tid != "" {
				existingIDs[tid] = true
			}
			existingKeys[normalizeTrackKey(title, artist)] = true
			if pos > maxPos {
				maxPos = pos
			}
		}
	}
	rows.Close()

	added := 0
	tx, err := a.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	for _, it := range extItems {
		key := normalizeTrackKey(it.Title, it.Artist)
		if (it.ID != "" && existingIDs[it.ID]) || existingKeys[key] {
			continue
		}
		maxPos++
		cover := it.Cover
		if cover == "" {
			cover = extCover
		}
		if cover == "" {
			cover = plCover
		}
		rowRes, insErr := tx.Exec(`
			INSERT INTO chafy_playlist_tracks
				(playlist_id, track_id, source, title, artist, album, duration, quality, hires, cover, stream_url, position)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
		`, playlistID, it.ID, it.Source, it.Title, it.Artist, plName, it.Duration, it.Quality, cover, it.StreamURL, maxPos)
		if insErr != nil {
			err = insErr
			return nil, err
		}
		if it.StreamURL == "" {
			rowID, _ := rowRes.LastInsertId()
			lazyURL := makeLazyStreamURL(rowID, it.Title, it.Artist)
			if _, upErr := tx.Exec(`UPDATE chafy_playlist_tracks SET stream_url = ? WHERE id = ?`, lazyURL, rowID); upErr != nil {
				err = upErr
				return nil, err
			}
		}
		if it.ID != "" {
			existingIDs[it.ID] = true
		}
		existingKeys[key] = true
		added++
	}

	now := time.Now().Unix()
	newCover := plCover
	if newCover == "" {
		newCover = extCover
	}
	if _, err = tx.Exec(`UPDATE chafy_playlists SET last_synced = ?, cover = ? WHERE id = ?`, now, newCover, playlistID); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}

	allTracks, err := a.loadLocalPlaylistTracks(playlistID)
	if err != nil {
		return nil, err
	}
	return &SyncResult{
		Added:  added,
		Total:  len(allTracks),
		Tracks: allTracks,
	}, nil
}

func (a *App) SyncAllPlaylists() (*SyncAllResult, error) {
	if a.db == nil {
		return nil, errors.New("banco de dados local não inicializado")
	}
	rows, err := a.db.Query(`SELECT id FROM chafy_playlists WHERE COALESCE(sync_url, '') != ''`)
	if err != nil {
		return nil, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	rows.Close()

	res := &SyncAllResult{}
	for _, id := range ids {
		sr, sErr := a.SyncPlaylist(id)
		if sErr == nil && sr != nil {
			res.SyncedPlaylists++
			res.AddedTracks += sr.Added
		}
	}
	return res, nil
}

// --- Histórico local & Descobertas personalizadas (SQLite) ---

func (a *App) RecordPlay(track Track) error {
	if a.db == nil || strings.TrimSpace(track.ID) == "" || strings.TrimSpace(track.Title) == "" {
		return nil
	}

	now := time.Now().Unix()

	// Evita duplicar registro imediato da mesma faixa (< 30s)
	var lastTrackID string
	var lastPlayed int64
	if err := a.db.QueryRow(`SELECT track_id, played_at FROM chafy_play_history ORDER BY id DESC LIMIT 1`).Scan(&lastTrackID, &lastPlayed); err == nil {
		if lastTrackID == track.ID && now-lastPlayed < 30 {
			return nil
		}
	}

	cover := strings.TrimSpace(track.RawCover)
	if cover == "" {
		cover = strings.TrimSpace(track.Thumbnail)
	}
	streamRel := toRelativeStreamPath(a.GetServerURL(), track.StreamURL)
	source := strings.TrimSpace(track.Source)
	if source == "" {
		source = "youtube"
	}

	_, err := a.db.Exec(`
		INSERT INTO chafy_play_history
			(track_id, title, artist, album, duration, cover, source, quality, stream_url, played_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, track.ID, track.Title, track.Artist, track.Album, track.Duration, cover, source, track.Quality, streamRel, now)
	if err != nil {
		return err
	}

	// Mantém no máximo os últimos 500 registros locais
	_, _ = a.db.Exec(`
		DELETE FROM chafy_play_history
		WHERE id NOT IN (SELECT id FROM chafy_play_history ORDER BY id DESC LIMIT 500)
	`)
	return nil
}

func (a *App) GetRecentHistory() ([]Track, error) {
	if a.db == nil {
		return []Track{}, nil
	}
	rows, err := a.db.Query(`
		SELECT track_id, title, artist, album, duration, cover, source, quality, stream_url
		FROM chafy_play_history
		ORDER BY played_at DESC, id DESC
		LIMIT 200
	`)
	if err != nil {
		return []Track{}, err
	}
	defer rows.Close()

	baseURL := a.GetServerURL()
	offSet := a.offlineIDSet()
	seen := map[string]bool{}
	tracks := []Track{}

	for rows.Next() {
		var t Track
		var rawCover, streamRel string
		if err := rows.Scan(&t.ID, &t.Title, &t.Artist, &t.Album, &t.Duration, &rawCover, &t.Source, &t.Quality, &streamRel); err != nil {
			continue
		}
		dedupeKey := t.ID
		if dedupeKey == "" {
			dedupeKey = normalizeTrackKey(t.Title, t.Artist)
		}
		if seen[dedupeKey] {
			continue
		}
		seen[dedupeKey] = true

		t.RawCover = rawCover
		t.Thumbnail = resolveAbsoluteURL(baseURL, rawCover)
		t.StreamURL = streamRel
		t.Offline = offSet[t.ID]
		tracks = append(tracks, t)
		if len(tracks) >= 40 {
			break
		}
	}
	return tracks, nil
}

func cleanArtistSeed(raw string) string {
	s := strings.TrimSpace(reTopicSuffix.ReplaceAllString(raw, ""))
	if idx := strings.IndexAny(s, ",;&"); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	lower := strings.ToLower(s)
	switch lower {
	case "", "youtube", "youtube music", "spotify", "desconhecido", "unknown", "acervo local", "various artists":
		return ""
	}
	if len(s) < 2 || len(s) > 48 {
		return ""
	}
	return s
}

func (a *App) GetDiscover(refresh bool) (*DiscoverResponse, error) {
	now := time.Now().Unix()

	// Retorna cache local se válido e não for refresh forçado
	if !refresh && a.db != nil {
		var tracksJSON, basedOnJSON string
		var genAt int64
		if err := a.db.QueryRow(`SELECT tracks_json, based_on_json, generated_at FROM chafy_discover_cache WHERE id = 1`).Scan(&tracksJSON, &basedOnJSON, &genAt); err == nil {
			if now-genAt < discoverCacheTTL {
				var cachedTracks []Track
				var cachedBasedOn []string
				if json.Unmarshal([]byte(tracksJSON), &cachedTracks) == nil && len(cachedTracks) > 0 {
					_ = json.Unmarshal([]byte(basedOnJSON), &cachedBasedOn)
					offSet := a.offlineIDSet()
					for i := range cachedTracks {
						cachedTracks[i].Offline = offSet[cachedTracks[i].ID]
					}
					return &DiscoverResponse{
						Tracks:      cachedTracks,
						GeneratedAt: genAt,
						BasedOn:     cachedBasedOn,
					}, nil
				}
			}
		}
	}

	// Coleta artistas e faixas conhecidas do banco LOCAL (histórico + playlists)
	artistScores := map[string]int{}
	artistDisplay := map[string]string{}
	knownIDs := map[string]bool{}
	knownKeys := map[string]bool{}

	if a.db != nil {
		if rows, err := a.db.Query(`SELECT track_id, title, artist FROM chafy_play_history ORDER BY played_at DESC LIMIT 120`); err == nil {
			for rows.Next() {
				var tid, title, artist string
				if rows.Scan(&tid, &title, &artist) == nil {
					if tid != "" {
						knownIDs[tid] = true
					}
					knownKeys[normalizeTrackKey(title, artist)] = true
					if clean := cleanArtistSeed(artist); clean != "" {
						k := strings.ToLower(clean)
						artistScores[k] += 3
						if _, ok := artistDisplay[k]; !ok {
							artistDisplay[k] = clean
						}
					}
				}
			}
			rows.Close()
		}

		if rows, err := a.db.Query(`SELECT track_id, title, artist FROM chafy_playlist_tracks ORDER BY id DESC LIMIT 200`); err == nil {
			for rows.Next() {
				var tid, title, artist string
				if rows.Scan(&tid, &title, &artist) == nil {
					if tid != "" {
						knownIDs[tid] = true
					}
					knownKeys[normalizeTrackKey(title, artist)] = true
					if clean := cleanArtistSeed(artist); clean != "" {
						k := strings.ToLower(clean)
						artistScores[k] += 1
						if _, ok := artistDisplay[k]; !ok {
							artistDisplay[k] = clean
						}
					}
				}
			}
			rows.Close()
		}
	}

	type artistRank struct {
		name  string
		score int
	}
	ranked := make([]artistRank, 0, len(artistScores))
	for k, sc := range artistScores {
		ranked = append(ranked, artistRank{name: artistDisplay[k], score: sc})
	}
	sort.Slice(ranked, func(i, j int) bool {
		return ranked[i].score > ranked[j].score
	})

	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	var queries []string
	var basedOn []string

	if len(ranked) > 0 {
		poolSize := len(ranked)
		if poolSize > 12 {
			poolSize = 12
		}
		pool := make([]string, 0, poolSize)
		for i := 0; i < poolSize; i++ {
			pool = append(pool, ranked[i].name)
		}
		rng.Shuffle(len(pool), func(i, j int) { pool[i], pool[j] = pool[j], pool[i] })

		maxSeeds := 4
		if len(pool) < maxSeeds {
			maxSeeds = len(pool)
		}
		suffixes := []string{"songs", "mix", "best tracks", "official audio"}
		for i := 0; i < maxSeeds; i++ {
			basedOn = append(basedOn, pool[i])
			suf := suffixes[rng.Intn(len(suffixes))]
			queries = append(queries, pool[i]+" "+suf)
		}
	} else {
		defaults := []string{
			"lofi chill beats",
			"indie pop hits",
			"synthwave night drive",
			"acoustic chill songs",
			"city pop classics",
		}
		rng.Shuffle(len(defaults), func(i, j int) { defaults[i], defaults[j] = defaults[j], defaults[i] })
		queries = defaults[:3]
		basedOn = []string{"Seleção inicial do Chafy"}
	}

	// Busca recomendações via /api/search (stateless) em paralelo
	type searchBatch struct {
		tracks []Track
	}
	batches := make([]searchBatch, len(queries))
	var wg sync.WaitGroup
	for i, q := range queries {
		wg.Add(1)
		go func(idx int, query string) {
			defer wg.Done()
			if res, err := a.SearchMusic(query); err == nil {
				batches[idx].tracks = res
			}
		}(i, q)
	}
	wg.Wait()

	picked := []Track{}
	fallback := []Track{}
	seenResultID := map[string]bool{}
	seenResultKey := map[string]bool{}

	for _, b := range batches {
		for _, t := range b.tracks {
			if t.ID == "" || seenResultID[t.ID] {
				continue
			}
			key := normalizeTrackKey(t.Title, t.Artist)
			if seenResultKey[key] {
				continue
			}
			seenResultID[t.ID] = true
			seenResultKey[key] = true

			if knownIDs[t.ID] || knownKeys[key] {
				fallback = append(fallback, t)
			} else {
				picked = append(picked, t)
			}
		}
	}

	rng.Shuffle(len(picked), func(i, j int) { picked[i], picked[j] = picked[j], picked[i] })
	if len(picked) < 16 && len(fallback) > 0 {
		rng.Shuffle(len(fallback), func(i, j int) { fallback[i], fallback[j] = fallback[j], fallback[i] })
		picked = append(picked, fallback...)
	}
	if len(picked) > 20 {
		picked = picked[:20]
	}

	if a.db != nil && len(picked) > 0 {
		if tb, err := json.Marshal(picked); err == nil {
			bb, _ := json.Marshal(basedOn)
			_, _ = a.db.Exec(`
				INSERT INTO chafy_discover_cache (id, tracks_json, based_on_json, generated_at)
				VALUES (1, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					tracks_json = excluded.tracks_json,
					based_on_json = excluded.based_on_json,
					generated_at = excluded.generated_at
			`, string(tb), string(bb), now)
		}
	}

	return &DiscoverResponse{
		Tracks:      picked,
		GeneratedAt: now,
		BasedOn:     basedOn,
	}, nil
}
