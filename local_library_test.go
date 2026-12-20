package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"

	_ "modernc.org/sqlite"
)

func newTestApp(t *testing.T, serverURL string) *App {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "test_chafy.db")
	conn, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("failed to open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	app := NewApp()
	app.db = conn
	app.serverURL = serverURL
	_, _ = conn.Exec(`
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
	app.initLocalLibrarySchema()
	return app
}

func TestLocalPlaylistsNeverHitServer(t *testing.T) {
	var serverHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serverHits.Add(1)
		http.Error(w, "should not be called", http.StatusInternalServerError)
	}))
	defer srv.Close()

	app := newTestApp(t, srv.URL)

	pl, err := app.CreatePlaylist("Favoritas")
	if err != nil {
		t.Fatalf("CreatePlaylist error: %v", err)
	}
	if pl.Name != "Favoritas" || pl.ID == 0 {
		t.Fatalf("unexpected playlist: %+v", pl)
	}

	err = app.AddTrackToPlaylist(pl.ID, Track{
		ID:        "abc123",
		Title:     "Midnight City",
		Artist:    "M83",
		Duration:  243,
		Thumbnail: "https://example.com/cover.jpg",
		StreamURL: "/api/stream/yt/abc123",
	})
	if err != nil {
		t.Fatalf("AddTrackToPlaylist error: %v", err)
	}

	list, err := app.ListPlaylists()
	if err != nil || len(list) != 1 || list[0].TrackCount != 1 {
		t.Fatalf("unexpected ListPlaylists: list=%+v err=%v", list, err)
	}

	detail, err := app.GetPlaylist(pl.ID)
	if err != nil || len(detail.Tracks) != 1 || detail.Tracks[0].Title != "Midnight City" {
		t.Fatalf("unexpected GetPlaylist: detail=%+v err=%v", detail, err)
	}

	if err := app.LinkPlaylistSync(pl.ID, "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M"); err != nil {
		t.Fatalf("LinkPlaylistSync error: %v", err)
	}
	info, err := app.GetPlaylistSyncInfo(pl.ID)
	if err != nil || !info.Linked {
		t.Fatalf("unexpected SyncInfo: %+v err=%v", info, err)
	}

	if err := app.RemoveTrackFromPlaylist(pl.ID, detail.Tracks[0].RowID); err != nil {
		t.Fatalf("RemoveTrackFromPlaylist error: %v", err)
	}
	if err := app.DeletePlaylist(pl.ID); err != nil {
		t.Fatalf("DeletePlaylist error: %v", err)
	}

	list, err = app.ListPlaylists()
	if err != nil || len(list) != 0 {
		t.Fatalf("expected 0 playlists after delete, got %d (err=%v)", len(list), err)
	}

	if hits := serverHits.Load(); hits != 0 {
		t.Fatalf("expected 0 remote hits for local playlists, got %d", hits)
	}
}

func TestLocalHistoryAndDiscover(t *testing.T) {
	var searchHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/search" {
			t.Errorf("unexpected endpoint called: %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		searchHits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tracks": []map[string]any{
				{
					"id":         "rec_1",
					"source":     "youtube",
					"title":      "Wait",
					"artist":     "M83",
					"duration":   343,
					"cover":      "https://example.com/wait.jpg",
					"stream_url": "/api/stream/yt/rec_1",
				},
			},
		})
	}))
	defer srv.Close()

	app := newTestApp(t, srv.URL)

	if err := app.RecordPlay(Track{
		ID:        "abc123",
		Title:     "Midnight City",
		Artist:    "M83",
		Duration:  243,
		StreamURL: "/api/stream/yt/abc123",
	}); err != nil {
		t.Fatalf("RecordPlay error: %v", err)
	}

	hist, err := app.GetRecentHistory()
	if err != nil || len(hist) != 1 || hist[0].ID != "abc123" {
		t.Fatalf("unexpected history: %+v err=%v", hist, err)
	}

	disc, err := app.GetDiscover(false)
	if err != nil || len(disc.Tracks) == 0 || len(disc.BasedOn) == 0 || disc.BasedOn[0] != "M83" {
		t.Fatalf("unexpected discover: %+v err=%v", disc, err)
	}
	firstHits := searchHits.Load()

	// Segunda chamada deve usar cache local sem chamar servidor
	disc2, err := app.GetDiscover(false)
	if err != nil || len(disc2.Tracks) == 0 {
		t.Fatalf("unexpected cached discover: %+v err=%v", disc2, err)
	}
	if searchHits.Load() != firstHits {
		t.Fatalf("expected cached discover not to hit server again")
	}
}

func TestResolveLazyStreamCachesLocally(t *testing.T) {
	var searchHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		searchHits.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"tracks": []map[string]any{
				{
					"id":         "yt_resolved_1",
					"source":     "youtube",
					"title":      "Nujabes Feather",
					"artist":     "Nujabes",
					"duration":   175,
					"stream_url": "/api/stream/yt/yt_resolved_1",
				},
			},
		})
	}))
	defer srv.Close()

	app := newTestApp(t, srv.URL)
	pl, _ := app.CreatePlaylist("Spotify Import")
	_ = app.AddTrackToPlaylist(pl.ID, Track{
		ID:     "",
		Source: "spotify",
		Title:  "Feather",
		Artist: "Nujabes",
	})
	detail, _ := app.GetPlaylist(pl.ID)
	lazyURL := detail.Tracks[0].StreamURL

	id1, stream1, err := app.resolveLazyStream(lazyURL)
	if err != nil || id1 != "yt_resolved_1" || stream1 != "/api/stream/yt/yt_resolved_1" {
		t.Fatalf("unexpected first lazy resolve: id=%s stream=%s err=%v", id1, stream1, err)
	}
	if searchHits.Load() != 1 {
		t.Fatalf("expected 1 search hit, got %d", searchHits.Load())
	}

	// Segunda vez deve vir direto do SQLite local
	id2, stream2, err := app.resolveLazyStream(lazyURL)
	if err != nil || id2 != "yt_resolved_1" || stream2 != "/api/stream/yt/yt_resolved_1" {
		t.Fatalf("unexpected second lazy resolve: id=%s stream=%s err=%v", id2, stream2, err)
	}
	if searchHits.Load() != 1 {
		t.Fatalf("expected cached local resolution (still 1 hit), got %d", searchHits.Load())
	}
}
