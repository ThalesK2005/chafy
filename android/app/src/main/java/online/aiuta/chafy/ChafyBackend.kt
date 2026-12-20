package online.aiuta.chafy

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import kotlin.random.Random

class ChafyBackend(
    private val context: Context,
    private val db: ChafyDatabase,
    private val getLocalPort: () -> Int,
    private val pickImageFromGallery: suspend () -> Uri?
) {
    companion object {
        const val DEFAULT_SERVER_URL = "https://musica.ai-uta.online"
        const val LAZY_PREFIX = "chafy-lazy:"
        const val DISCOVER_TTL_SEC = 6L * 3600L

        private val RE_SPOTIFY_URL = Regex("""open\.spotify\.com/(?:intl-[a-z-]+/)?(track|playlist|album)/([A-Za-z0-9]+)""")
        private val RE_SPOTIFY_ID = Regex("""^[A-Za-z0-9]{22}$""")
        private val RE_NEXT_DATA = Regex("""<script id="__NEXT_DATA__" type="application/json">(.*?)</script>""", RegexOption.DOT_MATCHES_ALL)
        private val RE_HTML_TITLE = Regex("""<title[^>]*>(.*?)</title>""", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
        private val RE_BRACKETS = Regex("""[\(\[].*?[\)\]]""")
        private val RE_TOPIC = Regex("""\s*-\s*Topic$""", RegexOption.IGNORE_CASE)
        private val RE_NON_ALNUM = Regex("""[^\p{L}\p{N}]+""")
    }

    val offlineDir: File = File(context.filesDir, "offline").apply { mkdirs() }
    val wallpaperDir: File = File(context.filesDir, "wallpapers").apply { mkdirs() }
    private val configFile: File = File(context.filesDir, "config.json")

    @Volatile
    private var serverUrl: String = DEFAULT_SERVER_URL

    @Volatile
    private var sessionUserId: Long = 0L

    private var settings: JSONObject = defaultSettings()

    init {
        loadConfig()
    }

    private fun defaultSettings(): JSONObject = JSONObject().apply {
        put("wallpaperFile", "")
        put("useCoverAsBg", false)
        put("dynamicColors", true)
        put("customAccent", "#b7d7f7")
        put("bgBlur", 18)
        put("bgBrightness", 56)
        put("showMiku", false)
        put("hideVisualizer", false)
    }

    @Synchronized
    private fun loadConfig() {
        if (!configFile.exists()) {
            persistConfig()
            return
        }
        try {
            val cfg = JSONObject(configFile.readText(Charsets.UTF_8))
            val srv = cfg.optString("server_url", "").trim().trimEnd('/')
            if (srv.startsWith("http://") || srv.startsWith("https://")) {
                serverUrl = srv
            }
            sessionUserId = cfg.optLong("session_user_id", 0L)
            val s = cfg.optJSONObject("settings")
            if (s != null) {
                val merged = defaultSettings()
                val keys = s.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    merged.put(k, s.get(k))
                }
                settings = merged
            }
        } catch (_: Exception) {
        }
    }

    @Synchronized
    private fun persistConfig() {
        try {
            val cfg = JSONObject().apply {
                put("server_url", serverUrl)
                put("settings_initialized", true)
                put("settings", settings)
                if (sessionUserId > 0L) put("session_user_id", sessionUserId)
            }
            configFile.writeText(cfg.toString(2), Charsets.UTF_8)
        } catch (_: Exception) {
        }
    }

    fun getServerURL(): String = serverUrl

    @Synchronized
    fun setServerURL(raw: String) {
        val clean = raw.trim().trimEnd('/')
        if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
            throw IllegalArgumentException("URL do servidor inválida (use http:// ou https://)")
        }
        serverUrl = clean
        persistConfig()
    }

    @Synchronized
    fun getSettings(): JSONObject = JSONObject(settings.toString())

    @Synchronized
    fun saveSettings(incoming: JSONObject) {
        val wpFile = settings.optString("wallpaperFile", "")
        val next = defaultSettings()
        next.put("wallpaperFile", wpFile)
        next.put("useCoverAsBg", incoming.optBoolean("useCoverAsBg", false))
        next.put("dynamicColors", incoming.optBoolean("dynamicColors", true))
        val accent = incoming.optString("customAccent", "#b7d7f7").trim().ifEmpty { "#b7d7f7" }
        next.put("customAccent", accent)
        next.put("bgBlur", incoming.optInt("bgBlur", 18).coerceIn(0, 45))
        next.put("bgBrightness", incoming.optInt("bgBrightness", 56).coerceIn(15, 100))
        next.put("showMiku", incoming.optBoolean("showMiku", false))
        next.put("hideVisualizer", incoming.optBoolean("hideVisualizer", false))
        settings = next
        persistConfig()
    }

    fun getWallpaperURL(): String {
        val file = settings.optString("wallpaperFile", "")
        val port = getLocalPort()
        if (file.isEmpty() || port == 0) return ""
        val f = File(wallpaperDir, file)
        if (!f.exists()) return ""
        return "http://127.0.0.1:$port/wallpaper/${urlEnc(file)}"
    }

    fun getImageProxyBase(): String {
        val port = getLocalPort()
        if (port == 0) return ""
        return "http://127.0.0.1:$port/img-proxy?url="
    }

    suspend fun pickWallpaper(): String {
        val uri = pickImageFromGallery() ?: return ""
        val mime = context.contentResolver.getType(uri) ?: "image/jpeg"
        val ext = when {
            mime.contains("png") -> ".png"
            mime.contains("gif") -> ".gif"
            mime.contains("webp") -> ".webp"
            else -> ".jpg"
        }
        val fileName = "wp_${System.currentTimeMillis()}$ext"
        val dst = File(wallpaperDir, fileName)
        context.contentResolver.openInputStream(uri)?.use { ins ->
            FileOutputStream(dst).use { outs -> ins.copyTo(outs) }
        } ?: throw IllegalStateException("Não foi possível ler a imagem selecionada")

        wallpaperDir.listFiles()?.forEach { f ->
            if (f.name != fileName) f.delete()
        }
        synchronized(this) {
            settings.put("wallpaperFile", fileName)
            persistConfig()
        }
        return getWallpaperURL()
    }

    fun resetWallpaper() {
        wallpaperDir.listFiles()?.forEach { it.delete() }
        synchronized(this) {
            settings.put("wallpaperFile", "")
            persistConfig()
        }
    }

    @Synchronized
    private fun setSessionUserId(id: Long) {
        sessionUserId = id
        persistConfig()
    }

    fun getSavedSession(): JSONObject? {
        val uid = sessionUserId
        if (uid <= 0L) return null
        return db.getUserById(uid)
    }

    fun logout() {
        setSessionUserId(0L)
    }

    // --- Dispatch RPC do WebView ---

    suspend fun dispatch(method: String, args: JSONArray): Any? {
        return when (method) {
            "Register" -> {
                val u = db.register(args.optString(0), args.optString(1), args.optString(2))
                setSessionUserId(u.optLong("id", 0L))
                u
            }
            "Login" -> {
                val u = db.login(args.optString(0), args.optString(1))
                setSessionUserId(u.optLong("id", 0L))
                u
            }
            "GetSavedSession" -> getSavedSession()
            "Logout" -> { logout(); null }
            "UpdateUsername" -> db.updateUsername(args.optLong(0), args.optString(1))

            "GetServerURL" -> getServerURL()
            "SetServerURL" -> { setServerURL(args.optString(0)); null }
            "GetSettings" -> getSettings()
            "SaveSettings" -> { saveSettings(args.optJSONObject(0) ?: JSONObject()); null }
            "GetWallpaperURL" -> getWallpaperURL()
            "GetImageProxyBase" -> getImageProxyBase()
            "PickWallpaper" -> pickWallpaper()
            "ResetWallpaper" -> { resetWallpaper(); null }

            "SearchMusic" -> searchMusic(args.optString(0))
            "GetStreamURL" -> getStreamURL(args.optString(0), args.optString(1))
            "GetLyrics" -> getLyrics(args.optString(0), args.optString(1))

            "ListPlaylists" -> listPlaylists()
            "CreatePlaylist" -> createPlaylist(args.optString(0))
            "DeletePlaylist" -> { deletePlaylist(args.optLong(0)); null }
            "GetPlaylist" -> getPlaylist(args.optLong(0))
            "AddTrackToPlaylist" -> { addTrackToPlaylist(args.optLong(0), args.optJSONObject(1) ?: JSONObject()); null }
            "RemoveTrackFromPlaylist" -> { removeTrackFromPlaylist(args.optLong(0), args.optLong(1)); null }
            "ImportPlaylist" -> importPlaylist(args.optString(0), args.optString(1))
            "RefreshPlaylistCovers" -> refreshPlaylistCovers(args.optLong(0))

            "LinkPlaylistSync" -> { linkPlaylistSync(args.optLong(0), args.optString(1)); null }
            "GetPlaylistSyncInfo" -> getPlaylistSyncInfo(args.optLong(0))
            "SyncPlaylist" -> syncPlaylist(args.optLong(0))
            "SyncAllPlaylists" -> syncAllPlaylists()

            "DownloadTrack" -> downloadTrack(args.optJSONObject(0) ?: JSONObject())
            "ListOfflineTracks" -> listOfflineTracks()
            "DeleteOfflineTrack" -> { deleteOfflineTrack(args.optString(0)); null }

            "CreateJam" -> createJam(args.optString(0), args.optString(1))
            "CheckJam" -> checkJam(args.optString(0))

            "RecordPlay" -> { recordPlay(args.optJSONObject(0) ?: JSONObject()); null }
            "GetRecentHistory" -> getRecentHistory()
            "GetDiscover" -> getDiscover(args.optBoolean(0, false))

            else -> throw IllegalArgumentException("Método não suportado: $method")
        }
    }

    // --- HTTP Helpers ---

    private fun urlEnc(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    private fun apiRequest(method: String, path: String, body: JSONObject? = null, timeoutMs: Int = 45000): String {
        val base = getServerURL()
        val conn = (URL(base + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15000
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "Chafy-Android/1.0")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (body != null) {
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                val detail = try { JSONObject(text).optString("detail", "") } catch (_: Exception) { "" }
                throw IllegalStateException(detail.ifEmpty { "Servidor retornou HTTP $code" })
            }
            return text
        } finally {
            conn.disconnect()
        }
    }

    private fun httpGetText(targetUrl: String, timeoutMs: Int = 12000): Pair<Int, String> {
        val conn = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = timeoutMs
            readTimeout = timeoutMs
            instanceFollowRedirects = true
            setRequestProperty(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
            )
            setRequestProperty("Accept-Language", "pt-BR,pt;q=0.9,en;q=0.8")
        }
        return try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            code to text
        } finally {
            conn.disconnect()
        }
    }

    private fun resolveAbsoluteURL(base: String, raw: String): String {
        val r = raw.trim()
        if (r.isEmpty()) return ""
        if (r.startsWith("http://") || r.startsWith("https://")) return r
        return if (r.startsWith("/")) base + r else "$base/$r"
    }

    private fun toRelativeStreamPath(base: String, raw: String): String {
        val r = raw.trim()
        return if (r.startsWith(base)) r.removePrefix(base) else r
    }

    private fun normalizeTrackKey(title: String, artist: String): String {
        val ct = RE_NON_ALNUM.replace(RE_BRACKETS.replace(title, "").lowercase().trim(), " ").trim()
        val ca = RE_NON_ALNUM.replace(RE_TOPIC.replace(artist, "").lowercase().trim(), " ").trim()
        return "$ct|$ca"
    }

    private fun makeLazyStreamURL(rowId: Long, title: String, artist: String): String {
        val q = "$title $artist".trim()
        return "$LAZY_PREFIX$rowId?q=${urlEnc(q)}"
    }

    private fun parseDurationAny(v: Any?): Int {
        return when (v) {
            is Number -> v.toInt()
            is String -> {
                val s = v.trim()
                if (s.isEmpty()) 0
                else if (s.contains(":")) {
                    var total = 0
                    for (p in s.split(":")) {
                        val n = p.trim().toIntOrNull() ?: return 0
                        total = total * 60 + n
                    }
                    total
                } else s.toDoubleOrNull()?.toInt() ?: 0
            }
            else -> 0
        }
    }

    private fun mapRawTrack(raw: JSONObject, offSet: Set<String>): JSONObject? {
        val base = getServerURL()
        val source = raw.optString("source", "").trim().lowercase()
        val rowId = raw.optLong("row_id", 0L)
        var id = if (source == "local") {
            raw.optString("track_id", "").ifEmpty { raw.optString("id", "") }
        } else {
            raw.optString("video_id", "")
                .ifEmpty { raw.optString("track_id", "") }
                .ifEmpty { raw.optString("id", "") }
        }.trim()

        var streamRel = toRelativeStreamPath(base, raw.optString("stream_url", "").ifEmpty { raw.optString("audio_url", "") })
        if (streamRel.isEmpty() && id.isNotEmpty()) {
            streamRel = when (source) {
                "local" -> "/api/stream/local/${urlEnc(id)}"
                else -> "/api/stream/yt/${urlEnc(id)}"
            }
        }
        if (id.isEmpty() && rowId > 0) id = "row-$rowId"
        if (id.isEmpty() && streamRel.isNotEmpty()) id = streamRel
        if (id.isEmpty()) return null

        val rawCover = raw.optString("cover", "")
            .ifEmpty { raw.optString("thumbnail", "") }
            .ifEmpty { raw.optString("cover_url", "") }.trim()

        return JSONObject().apply {
            put("id", id)
            if (rowId > 0) put("rowId", rowId)
            put("title", raw.optString("title", "").ifEmpty { raw.optString("name", "") }.trim())
            put(
                "artist",
                raw.optString("artist", "")
                    .ifEmpty { raw.optString("channel", "") }
                    .ifEmpty { raw.optString("uploader", "") }.trim()
            )
            put("album", raw.optString("album", "").trim())
            put("thumbnail", resolveAbsoluteURL(base, rawCover))
            put("rawCover", rawCover)
            put("duration", parseDurationAny(raw.opt("duration")))
            put("source", source)
            put("quality", raw.optString("quality", "").trim())
            put("hires", raw.optBoolean("hires", false))
            put("streamUrl", streamRel)
            put("offline", offSet.contains(id))
        }
    }

    // --- Busca, Stream & Letras ---

    fun searchMusic(queryRaw: String): JSONArray {
        val query = queryRaw.trim()
        if (query.isEmpty()) return JSONArray()
        val text = apiRequest("GET", "/api/search?q=${urlEnc(query)}")
        val payload = JSONObject(text)
        val arr = payload.optJSONArray("tracks") ?: JSONArray()
        val offSet = db.offlineIdSet()
        val out = JSONArray()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val mapped = mapRawTrack(item, offSet)
            if (mapped != null) out.put(mapped)
        }
        return out
    }

    private fun resolveLazyStream(streamPath: String): Pair<String, String> {
        if (!streamPath.startsWith(LAZY_PREFIX)) return "" to streamPath
        val rest = streamPath.removePrefix(LAZY_PREFIX)
        val qIdx = rest.indexOf('?')
        val rowId = (if (qIdx >= 0) rest.substring(0, qIdx) else rest).trim().toLongOrNull() ?: 0L
        var query = ""
        if (qIdx >= 0) {
            for (pair in rest.substring(qIdx + 1).split("&")) {
                val eq = pair.indexOf('=')
                if (eq > 0 && pair.substring(0, eq) == "q") {
                    query = URLDecoder.decode(pair.substring(eq + 1), "UTF-8").trim()
                }
            }
        }

        var hasLocalRow = false
        var dbStream = ""
        var dbTrackId = ""
        if (rowId > 0) {
            db.readableDatabase.rawQuery(
                "SELECT title, artist, stream_url, track_id FROM chafy_playlist_tracks WHERE id = ?",
                arrayOf(rowId.toString())
            ).use { c ->
                if (c.moveToFirst()) {
                    hasLocalRow = true
                    val dbTitle = c.getString(0) ?: ""
                    val dbArtist = c.getString(1) ?: ""
                    dbStream = c.getString(2) ?: ""
                    dbTrackId = c.getString(3) ?: ""
                    if (dbStream.isNotEmpty() && !dbStream.startsWith(LAZY_PREFIX)) {
                        if (query.isEmpty() || query.lowercase().contains(dbTitle.trim().lowercase())) {
                            return dbTrackId to dbStream
                        }
                    }
                    if (query.isEmpty()) query = "$dbTitle $dbArtist".trim()
                }
            }
        }

        if (query.isEmpty()) throw IllegalStateException("Não foi possível identificar a faixa")

        var results = try { searchMusic("$query official audio") } catch (_: Exception) { JSONArray() }
        if (results.length() == 0) results = searchMusic(query)
        if (results.length() == 0) throw IllegalStateException("Áudio não encontrado para esta faixa")

        val hit = results.getJSONObject(0)
        val hitId = hit.optString("id", "")
        var resolvedStream = toRelativeStreamPath(getServerURL(), hit.optString("streamUrl", ""))
        if (resolvedStream.isEmpty() && hitId.isNotEmpty()) {
            resolvedStream = "/api/stream/yt/${urlEnc(hitId)}"
        }
        if (resolvedStream.isEmpty()) throw IllegalStateException("Stream indisponível")

        if (hasLocalRow && rowId > 0 && (dbStream == streamPath || dbStream.startsWith(LAZY_PREFIX))) {
            val cv = ContentValues().apply {
                put("stream_url", resolvedStream)
                put("track_id", hitId.ifEmpty { dbTrackId })
            }
            db.writableDatabase.update("chafy_playlist_tracks", cv, "id = ?", arrayOf(rowId.toString()))
        }
        return hitId to resolvedStream
    }

    fun getStreamURL(trackIdRaw: String, streamPathRaw: String): String {
        var trackId = trackIdRaw.trim()
        var streamPath = streamPathRaw.trim()

        if (streamPath.startsWith(LAZY_PREFIX)) {
            val (resolvedId, resolvedStream) = resolveLazyStream(streamPath)
            if (resolvedId.isNotEmpty()) trackId = resolvedId
            streamPath = resolvedStream
        }

        val port = getLocalPort()
        if (port > 0 && trackId.isNotEmpty()) {
            db.readableDatabase.rawQuery(
                "SELECT file_name FROM offline_tracks WHERE track_id = ?",
                arrayOf(trackId)
            ).use { c ->
                if (c.moveToFirst()) {
                    val fileName = c.getString(0) ?: ""
                    if (fileName.isNotEmpty() && File(offlineDir, fileName).exists()) {
                        return "http://127.0.0.1:$port/offline/${urlEnc(fileName)}"
                    }
                }
            }
        }

        val base = getServerURL()
        val remoteUrl = if (streamPath.isNotEmpty()) {
            resolveAbsoluteURL(base, streamPath)
        } else {
            if (trackId.isEmpty()) throw IllegalArgumentException("ID da faixa vazio")
            "$base/api/stream/yt/${urlEnc(trackId)}"
        }

        return if (port > 0) {
            "http://127.0.0.1:$port/stream-proxy?url=${urlEnc(remoteUrl)}"
        } else {
            remoteUrl
        }
    }

    fun getLyrics(title: String, artist: String): JSONObject {
        val text = apiRequest("GET", "/api/lyrics?title=${urlEnc(title)}&artist=${urlEnc(artist)}")
        return JSONObject(text)
    }

    // --- Playlists Locais (SQLite) ---

    private fun loadLocalPlaylistTracks(playlistId: Long): JSONArray {
        val base = getServerURL()
        val offSet = db.offlineIdSet()
        val out = JSONArray()

        db.readableDatabase.rawQuery(
            """
            SELECT id, track_id, source, title, artist, album, duration, quality, hires, cover, stream_url
            FROM chafy_playlist_tracks
            WHERE playlist_id = ?
            ORDER BY position ASC, id ASC
            """.trimIndent(),
            arrayOf(playlistId.toString())
        ).use { c ->
            while (c.moveToNext()) {
                val rowId = c.getLong(0)
                var id = c.getString(1) ?: ""
                val source = c.getString(2) ?: "youtube"
                val title = c.getString(3) ?: ""
                val artist = c.getString(4) ?: ""
                val album = c.getString(5) ?: ""
                val duration = c.getInt(6)
                val quality = c.getString(7) ?: ""
                val hires = c.getInt(8) != 0
                val rawCover = c.getString(9) ?: ""
                var streamUrl = c.getString(10) ?: ""

                if (id.isEmpty()) id = "row-$rowId"
                if (streamUrl.isEmpty()) {
                    streamUrl = if (source == "spotify") {
                        makeLazyStreamURL(rowId, title, artist)
                    } else {
                        "/api/stream/yt/${urlEnc(id)}"
                    }
                }
                out.put(JSONObject().apply {
                    put("id", id)
                    put("rowId", rowId)
                    put("title", title)
                    put("artist", artist)
                    put("album", album)
                    put("thumbnail", resolveAbsoluteURL(base, rawCover))
                    put("rawCover", rawCover)
                    put("duration", duration)
                    put("source", source)
                    put("quality", quality)
                    put("hires", hires)
                    put("streamUrl", streamUrl)
                    put("offline", offSet.contains(id))
                })
            }
        }
        return out
    }

    fun listPlaylists(): JSONArray {
        val base = getServerURL()
        val out = JSONArray()
        db.readableDatabase.rawQuery(
            """
            SELECT p.id, p.name, p.source, p.cover, COUNT(pt.id) AS track_count
            FROM chafy_playlists p
            LEFT JOIN chafy_playlist_tracks pt ON pt.playlist_id = p.id
            GROUP BY p.id
            ORDER BY p.created_at DESC, p.id DESC
            """.trimIndent(),
            null
        ).use { c ->
            while (c.moveToNext()) {
                out.put(JSONObject().apply {
                    put("id", c.getLong(0))
                    put("name", c.getString(1) ?: "")
                    put("source", c.getString(2) ?: "custom")
                    put("cover", resolveAbsoluteURL(base, c.getString(3) ?: ""))
                    put("trackCount", c.getInt(4))
                })
            }
        }
        return out
    }

    fun createPlaylist(nameRaw: String): JSONObject {
        val name = nameRaw.trim()
        if (name.isEmpty()) throw IllegalArgumentException("digite um nome para a playlist")
        val cv = ContentValues().apply {
            put("name", name)
            put("source", "custom")
            put("cover", "")
        }
        val id = db.writableDatabase.insertOrThrow("chafy_playlists", null, cv)
        return JSONObject().apply {
            put("id", id)
            put("name", name)
            put("source", "custom")
            put("cover", "")
            put("trackCount", 0)
        }
    }

    fun deletePlaylist(playlistId: Long) {
        val w = db.writableDatabase
        w.delete("chafy_playlist_tracks", "playlist_id = ?", arrayOf(playlistId.toString()))
        w.delete("chafy_playlists", "id = ?", arrayOf(playlistId.toString()))
    }

    fun getPlaylist(playlistId: Long): JSONObject {
        val base = getServerURL()
        var plObj: JSONObject? = null
        db.readableDatabase.rawQuery(
            "SELECT id, name, source, cover FROM chafy_playlists WHERE id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (c.moveToFirst()) {
                plObj = JSONObject().apply {
                    put("id", c.getLong(0))
                    put("name", c.getString(1) ?: "")
                    put("source", c.getString(2) ?: "custom")
                    put("cover", resolveAbsoluteURL(base, c.getString(3) ?: ""))
                }
            }
        }
        val pl = plObj ?: throw IllegalArgumentException("playlist não encontrada")
        val tracks = loadLocalPlaylistTracks(playlistId)
        pl.put("trackCount", tracks.length())
        return JSONObject().apply {
            put("playlist", pl)
            put("tracks", tracks)
        }
    }

    fun addTrackToPlaylist(playlistId: Long, track: JSONObject) {
        var plCover = ""
        db.readableDatabase.rawQuery(
            "SELECT cover FROM chafy_playlists WHERE id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (!c.moveToFirst()) throw IllegalArgumentException("playlist não encontrada")
            plCover = c.getString(0) ?: ""
        }

        var nextPos = 0
        db.readableDatabase.rawQuery(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM chafy_playlist_tracks WHERE playlist_id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (c.moveToFirst()) nextPos = c.getInt(0)
        }

        val base = getServerURL()
        val id = track.optString("id", "").trim()
        val title = track.optString("title", "").trim()
        val artist = track.optString("artist", "").trim()
        val cover = track.optString("rawCover", "").ifEmpty { track.optString("thumbnail", "") }.trim()
        var streamRel = toRelativeStreamPath(base, track.optString("streamUrl", ""))
        if (streamRel.isEmpty() && id.isNotEmpty() && !id.startsWith("row-")) {
            streamRel = "/api/stream/yt/${urlEnc(id)}"
        }

        val cv = ContentValues().apply {
            put("playlist_id", playlistId)
            put("track_id", id)
            put("source", track.optString("source", "youtube").ifEmpty { "youtube" })
            put("title", title)
            put("artist", artist)
            put("album", track.optString("album", ""))
            put("duration", track.optInt("duration", 0))
            put("quality", track.optString("quality", "YOUTUBE").ifEmpty { "YOUTUBE" })
            put("hires", if (track.optBoolean("hires", false)) 1 else 0)
            put("cover", cover)
            put("stream_url", streamRel)
            put("position", nextPos)
        }
        val rowId = db.writableDatabase.insertOrThrow("chafy_playlist_tracks", null, cv)
        if (streamRel.isEmpty()) {
            val up = ContentValues().apply { put("stream_url", makeLazyStreamURL(rowId, title, artist)) }
            db.writableDatabase.update("chafy_playlist_tracks", up, "id = ?", arrayOf(rowId.toString()))
        }
        if (plCover.isBlank() && cover.isNotEmpty()) {
            val up = ContentValues().apply { put("cover", cover) }
            db.writableDatabase.update("chafy_playlists", up, "id = ?", arrayOf(playlistId.toString()))
        }
    }

    fun removeTrackFromPlaylist(playlistId: Long, rowId: Long) {
        db.writableDatabase.delete(
            "chafy_playlist_tracks",
            "id = ? AND playlist_id = ?",
            arrayOf(rowId.toString(), playlistId.toString())
        )
    }

    // --- Importação & Sync de Playlists (Spotify / YouTube) ---

    private data class ImportedItem(
        val id: String,
        val source: String,
        val title: String,
        val artist: String,
        val album: String,
        val duration: Int,
        val quality: String,
        var cover: String,
        val streamUrl: String
    )

    private fun fetchTrackCover(title: String, artist: String, spTrackId: String): String {
        if (spTrackId.isNotEmpty() && RE_SPOTIFY_ID.matches(spTrackId)) {
            try {
                val (code, text) = httpGetText(
                    "https://open.spotify.com/oembed?url=${urlEnc("https://open.spotify.com/track/$spTrackId")}",
                    8000
                )
                if (code == 200) {
                    val thumb = JSONObject(text).optString("thumbnail_url", "").trim()
                    if (thumb.isNotEmpty()) return thumb
                }
            } catch (_: Exception) {
            }
        }

        val q = "${RE_BRACKETS.replace(title, "").trim()} ${RE_TOPIC.replace(artist, "").trim()}".trim()
        if (q.isNotEmpty()) {
            try {
                val (code, text) = httpGetText(
                    "https://itunes.apple.com/search?media=music&entity=song&limit=1&term=${urlEnc(q)}",
                    8000
                )
                if (code == 200) {
                    val arr = JSONObject(text).optJSONArray("results")
                    if (arr != null && arr.length() > 0) {
                        val art = arr.getJSONObject(0).optString("artworkUrl100", "").trim()
                        if (art.isNotEmpty()) return art.replace("100x100bb", "600x600bb")
                    }
                }
            } catch (_: Exception) {
            }
        }
        return ""
    }

    private suspend fun fetchSpotifyCollection(rawUrl: String): Triple<String, String, List<ImportedItem>> {
        val m = RE_SPOTIFY_URL.find(rawUrl) ?: throw IllegalArgumentException("link do Spotify inválido")
        val kind = m.groupValues[1]
        val spId = m.groupValues[2]

        try {
            val (code, html) = httpGetText("https://open.spotify.com/embed/$kind/$spId", 15000)
            if (code == 200) {
                val nextMatch = RE_NEXT_DATA.find(html)
                if (nextMatch != null) {
                    val entity = JSONObject(nextMatch.groupValues[1])
                        .optJSONObject("props")
                        ?.optJSONObject("pageProps")
                        ?.optJSONObject("state")
                        ?.optJSONObject("data")
                        ?.optJSONObject("entity")
                    if (entity != null) {
                        val plName = entity.optString("name", "").ifEmpty { entity.optString("title", "Playlist Spotify") }
                        val coverSources = entity.optJSONObject("coverArt")?.optJSONArray("sources")
                            ?: entity.optJSONObject("visualIdentity")?.optJSONArray("image")
                        val plCover = if (coverSources != null && coverSources.length() > 0) {
                            coverSources.optJSONObject(0)?.optString("url", "") ?: ""
                        } else ""

                        val items = ArrayList<ImportedItem>()
                        val trackList = entity.optJSONArray("trackList")
                        if (trackList != null && trackList.length() > 0) {
                            for (i in 0 until trackList.length()) {
                                val tm = trackList.optJSONObject(i) ?: continue
                                val title = tm.optString("title", "").trim()
                                if (title.isEmpty()) continue
                                val artist = tm.optString("subtitle", "Spotify").replace('\u00a0', ' ').trim().ifEmpty { "Spotify" }
                                val uri = tm.optString("uri", "")
                                val spTid = if (uri.contains("spotify:track:")) uri.substringAfterLast(":") else ""
                                val durSec = (tm.optLong("duration", 0L) / 1000L).toInt()
                                items.add(ImportedItem(spTid, "spotify", title, artist, plName, durSec, "SPOTIFY", plCover, ""))
                            }
                            if (kind == "playlist" && items.isNotEmpty()) {
                                coroutineScope {
                                    val sem = Semaphore(6)
                                    items.map { item ->
                                        async(Dispatchers.IO) {
                                            sem.withPermit {
                                                val c = fetchTrackCover(item.title, item.artist, item.id)
                                                if (c.isNotEmpty()) item.cover = c
                                            }
                                        }
                                    }.awaitAll()
                                }
                            }
                        } else if (kind == "track") {
                            val artistsArr = entity.optJSONArray("artists")
                            val names = ArrayList<String>()
                            if (artistsArr != null) {
                                for (i in 0 until artistsArr.length()) {
                                    val n = artistsArr.optJSONObject(i)?.optString("name", "") ?: ""
                                    if (n.isNotEmpty()) names.add(n)
                                }
                            }
                            items.add(
                                ImportedItem(
                                    spId, "spotify", plName,
                                    names.joinToString(", ").ifEmpty { "Spotify" },
                                    plName, (entity.optLong("duration", 0L) / 1000L).toInt(),
                                    "SPOTIFY", plCover, ""
                                )
                            )
                        }
                        if (items.isNotEmpty()) return Triple(plName, plCover, items)
                    }
                }
            }
        } catch (_: Exception) {
        }

        // Fallback oEmbed
        val (oCode, oText) = httpGetText("https://open.spotify.com/oembed?url=${urlEnc(rawUrl)}", 10000)
        if (oCode == 200) {
            val o = JSONObject(oText)
            val title = o.optString("title", "").trim()
            val thumb = o.optString("thumbnail_url", "").trim()
            if (title.isNotEmpty()) {
                return Triple(title, thumb, listOf(ImportedItem(spId, "spotify", title, "Spotify", title, 0, "SPOTIFY", thumb, "")))
            }
        }
        throw IllegalStateException("Não foi possível ler essa playlist do Spotify. Verifique se ela está pública.")
    }

    private fun fetchYouTubeCollection(rawUrl: String): Triple<String, String, List<ImportedItem>> {
        val tracks = searchMusic(rawUrl)
        if (tracks.length() == 0) {
            throw IllegalStateException("Nenhuma faixa encontrada. Verifique se a playlist está pública ou não listada.")
        }

        var plName = "Playlist YouTube"
        try {
            val (code, html) = httpGetText(rawUrl, 8000)
            if (code == 200) {
                val tm = RE_HTML_TITLE.find(html)?.groupValues?.get(1)
                    ?.replace("&amp;", "&")
                    ?.replace("&#39;", "'")
                    ?.replace("&quot;", "\"")
                    ?.removeSuffix(" - YouTube Music")
                    ?.removeSuffix(" - YouTube")
                    ?.trim() ?: ""
                if (tm.isNotEmpty() && !tm.equals("YouTube", true) && !tm.equals("YouTube Music", true)) {
                    plName = tm
                }
            }
        } catch (_: Exception) {
        }

        val base = getServerURL()
        var plCover = ""
        val items = ArrayList<ImportedItem>()
        for (i in 0 until tracks.length()) {
            val t = tracks.getJSONObject(i)
            val title = t.optString("title", "").trim()
            if (title.isEmpty() || title == "[Deleted video]" || title == "[Private video]") continue
            val cover = t.optString("rawCover", "").ifEmpty { t.optString("thumbnail", "") }.trim()
            if (plCover.isEmpty() && cover.isNotEmpty()) plCover = cover
            val artist = RE_TOPIC.replace(t.optString("artist", ""), "").trim().ifEmpty { "YouTube Music" }
            val tid = t.optString("id", "")
            var streamRel = toRelativeStreamPath(base, t.optString("streamUrl", ""))
            if (streamRel.isEmpty() && tid.isNotEmpty()) streamRel = "/api/stream/yt/${urlEnc(tid)}"
            items.add(
                ImportedItem(
                    tid, "youtube", title, artist, plName,
                    t.optInt("duration", 0),
                    t.optString("quality", "OPUS RAW").ifEmpty { "OPUS RAW" },
                    cover, streamRel
                )
            )
        }
        if (items.isEmpty()) throw IllegalStateException("Nenhuma faixa disponível encontrada nesta playlist")
        return Triple(plName, plCover, items)
    }

    private suspend fun resolveExternalPlaylist(rawUrl: String): Pair<String, Triple<String, String, List<ImportedItem>>> {
        val u = rawUrl.trim()
        return when {
            u.contains("open.spotify.com") -> "spotify" to fetchSpotifyCollection(u)
            u.contains("youtube.com") || u.contains("youtu.be") -> "youtube" to fetchYouTubeCollection(u)
            else -> throw IllegalArgumentException("Link não reconhecido. Use uma URL do Spotify ou YouTube Music.")
        }
    }

    suspend fun importPlaylist(playlistUrlRaw: String, customNameRaw: String): JSONObject {
        val urlStr = playlistUrlRaw.trim()
        if (urlStr.isEmpty()) throw IllegalArgumentException("cole o link da playlist do Spotify ou YouTube Music")
        val (source, triple) = resolveExternalPlaylist(urlStr)
        val (plName, plCover, items) = triple
        val finalName = customNameRaw.trim().ifEmpty { plName }.ifEmpty { "Playlist Importada" }
        val now = System.currentTimeMillis() / 1000L

        val w = db.writableDatabase
        w.beginTransaction()
        try {
            val plCv = ContentValues().apply {
                put("name", finalName)
                put("source", source)
                put("cover", plCover)
                put("sync_url", urlStr)
                put("last_synced", now)
            }
            val plId = w.insertOrThrow("chafy_playlists", null, plCv)
            items.forEachIndexed { idx, it ->
                val cv = ContentValues().apply {
                    put("playlist_id", plId)
                    put("track_id", it.id)
                    put("source", it.source)
                    put("title", it.title)
                    put("artist", it.artist)
                    put("album", finalName)
                    put("duration", it.duration)
                    put("quality", it.quality)
                    put("hires", 0)
                    put("cover", it.cover.ifEmpty { plCover })
                    put("stream_url", it.streamUrl)
                    put("position", idx)
                }
                val rowId = w.insertOrThrow("chafy_playlist_tracks", null, cv)
                if (it.streamUrl.isEmpty()) {
                    val up = ContentValues().apply { put("stream_url", makeLazyStreamURL(rowId, it.title, it.artist)) }
                    w.update("chafy_playlist_tracks", up, "id = ?", arrayOf(rowId.toString()))
                }
            }
            w.setTransactionSuccessful()
            return JSONObject().apply {
                put("id", plId)
                put("name", finalName)
                put("imported", items.size)
                put("source", source)
            }
        } finally {
            w.endTransaction()
        }
    }

    suspend fun refreshPlaylistCovers(playlistId: Long): JSONArray {
        var plCover = ""
        db.readableDatabase.rawQuery(
            "SELECT cover FROM chafy_playlists WHERE id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (!c.moveToFirst()) throw IllegalArgumentException("playlist não encontrada")
            plCover = c.getString(0) ?: ""
        }

        data class Target(val rowId: Long, val trackId: String, val source: String, val title: String, val artist: String)
        val targets = ArrayList<Target>()
        db.readableDatabase.rawQuery(
            "SELECT id, track_id, source, title, artist, cover FROM chafy_playlist_tracks WHERE playlist_id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            while (c.moveToNext()) {
                val cov = c.getString(5) ?: ""
                if (cov.isBlank() || (plCover.isNotEmpty() && cov == plCover)) {
                    targets.add(Target(c.getLong(0), c.getString(1) ?: "", c.getString(2) ?: "", c.getString(3) ?: "", c.getString(4) ?: ""))
                }
            }
        }

        if (targets.isNotEmpty()) {
            val updates = coroutineScope {
                val sem = Semaphore(6)
                targets.map { t ->
                    async(Dispatchers.IO) {
                        sem.withPermit {
                            val spId = if (t.source == "spotify") t.trackId else ""
                            val c = fetchTrackCover(t.title, t.artist, spId)
                            if (c.isNotEmpty()) t.rowId to c else null
                        }
                    }
                }.awaitAll().filterNotNull()
            }
            if (updates.isNotEmpty()) {
                val w = db.writableDatabase
                w.beginTransaction()
                try {
                    for ((rowId, cov) in updates) {
                        val cv = ContentValues().apply { put("cover", cov) }
                        w.update("chafy_playlist_tracks", cv, "id = ?", arrayOf(rowId.toString()))
                    }
                    w.setTransactionSuccessful()
                } finally {
                    w.endTransaction()
                }
            }
        }
        return loadLocalPlaylistTracks(playlistId)
    }

    fun linkPlaylistSync(playlistId: Long, sourceUrlRaw: String) {
        val u = sourceUrlRaw.trim()
        if (u.isEmpty()) throw IllegalArgumentException("cole o link da playlist do Spotify ou YouTube")
        if (!u.contains("open.spotify.com") && !u.contains("youtube.com") && !u.contains("youtu.be")) {
            throw IllegalArgumentException("link não reconhecido. Use uma URL pública do Spotify ou YouTube")
        }
        val cv = ContentValues().apply { put("sync_url", u) }
        val affected = db.writableDatabase.update("chafy_playlists", cv, "id = ?", arrayOf(playlistId.toString()))
        if (affected == 0) throw IllegalArgumentException("playlist não encontrada")
    }

    fun getPlaylistSyncInfo(playlistId: Long): JSONObject {
        db.readableDatabase.rawQuery(
            "SELECT COALESCE(sync_url, ''), COALESCE(last_synced, 0) FROM chafy_playlists WHERE id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (!c.moveToFirst()) return JSONObject().apply {
                put("linked", false); put("source_url", ""); put("last_synced", 0)
            }
            val u = c.getString(0) ?: ""
            return JSONObject().apply {
                put("linked", u.isNotBlank())
                put("source_url", u)
                put("last_synced", c.getLong(1))
            }
        }
    }

    suspend fun syncPlaylist(playlistId: Long): JSONObject {
        var plName = ""
        var plCover = ""
        var syncUrl = ""
        db.readableDatabase.rawQuery(
            "SELECT name, COALESCE(cover, ''), COALESCE(sync_url, '') FROM chafy_playlists WHERE id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            if (!c.moveToFirst()) throw IllegalArgumentException("playlist não encontrada")
            plName = c.getString(0) ?: ""
            plCover = c.getString(1) ?: ""
            syncUrl = (c.getString(2) ?: "").trim()
        }
        if (syncUrl.isEmpty()) throw IllegalArgumentException("vincule um link do Spotify ou YouTube antes de sincronizar")

        val (_, triple) = resolveExternalPlaylist(syncUrl)
        val (_, extCover, extItems) = triple

        val existingIds = HashSet<String>()
        val existingKeys = HashSet<String>()
        var maxPos = -1
        db.readableDatabase.rawQuery(
            "SELECT track_id, title, artist, position FROM chafy_playlist_tracks WHERE playlist_id = ?",
            arrayOf(playlistId.toString())
        ).use { c ->
            while (c.moveToNext()) {
                val tid = c.getString(0) ?: ""
                if (tid.isNotEmpty()) existingIds.add(tid)
                existingKeys.add(normalizeTrackKey(c.getString(1) ?: "", c.getString(2) ?: ""))
                val p = c.getInt(3)
                if (p > maxPos) maxPos = p
            }
        }

        var added = 0
        val w = db.writableDatabase
        w.beginTransaction()
        try {
            for (it in extItems) {
                val key = normalizeTrackKey(it.title, it.artist)
                if ((it.id.isNotEmpty() && existingIds.contains(it.id)) || existingKeys.contains(key)) continue
                maxPos++
                val cv = ContentValues().apply {
                    put("playlist_id", playlistId)
                    put("track_id", it.id)
                    put("source", it.source)
                    put("title", it.title)
                    put("artist", it.artist)
                    put("album", plName)
                    put("duration", it.duration)
                    put("quality", it.quality)
                    put("hires", 0)
                    put("cover", it.cover.ifEmpty { extCover }.ifEmpty { plCover })
                    put("stream_url", it.streamUrl)
                    put("position", maxPos)
                }
                val rowId = w.insertOrThrow("chafy_playlist_tracks", null, cv)
                if (it.streamUrl.isEmpty()) {
                    val up = ContentValues().apply { put("stream_url", makeLazyStreamURL(rowId, it.title, it.artist)) }
                    w.update("chafy_playlist_tracks", up, "id = ?", arrayOf(rowId.toString()))
                }
                if (it.id.isNotEmpty()) existingIds.add(it.id)
                existingKeys.add(key)
                added++
            }
            val plUp = ContentValues().apply {
                put("last_synced", System.currentTimeMillis() / 1000L)
                put("cover", plCover.ifEmpty { extCover })
            }
            w.update("chafy_playlists", plUp, "id = ?", arrayOf(playlistId.toString()))
            w.setTransactionSuccessful()
        } finally {
            w.endTransaction()
        }

        val allTracks = loadLocalPlaylistTracks(playlistId)
        return JSONObject().apply {
            put("added", added)
            put("total", allTracks.length())
            put("tracks", allTracks)
        }
    }

    suspend fun syncAllPlaylists(): JSONObject {
        val ids = ArrayList<Long>()
        db.readableDatabase.rawQuery(
            "SELECT id FROM chafy_playlists WHERE COALESCE(sync_url, '') != ''",
            null
        ).use { c ->
            while (c.moveToNext()) ids.add(c.getLong(0))
        }
        var synced = 0
        var addedTotal = 0
        for (id in ids) {
            try {
                val res = syncPlaylist(id)
                synced++
                addedTotal += res.optInt("added", 0)
            } catch (_: Exception) {
            }
        }
        return JSONObject().apply {
            put("synced_playlists", synced)
            put("added_tracks", addedTotal)
        }
    }

    // --- Downloads & Biblioteca Offline ---

    private fun safeFileKey(track: JSONObject): String {
        val raw = track.optString("id", "").ifEmpty {
            "${track.optString("title", "")}_${track.optString("artist", "")}_${track.optString("streamUrl", "")}"
        }
        val clean = raw.filter { it.isLetterOrDigit() || it == '-' || it == '_' }
        if (clean.length in 4..64) return clean
        val digest = MessageDigest.getInstance("SHA-1").digest(raw.toByteArray(Charsets.UTF_8))
        return digest.take(12).joinToString("") { "%02x".format(it) }
    }

    fun downloadTrack(track: JSONObject): JSONObject {
        var trackId = track.optString("id", "").trim()
        if (trackId.isEmpty()) trackId = safeFileKey(track)
        val title = track.optString("title", "")
        val artist = track.optString("artist", "")
        val base = getServerURL()
        var streamRel = toRelativeStreamPath(base, track.optString("streamUrl", ""))
        if (streamRel.startsWith(LAZY_PREFIX)) {
            streamRel = try {
                val (resId, resStream) = resolveLazyStream(streamRel)
                if (resId.isNotEmpty() && trackId.startsWith("row-")) trackId = resId
                resStream
            } catch (_: Exception) {
                ""
            }
        }

        val endpoint = "$base/api/download?title=${urlEnc(title)}&artist=${urlEnc(artist)}&stream_url=${urlEnc(streamRel)}"
        val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20000
            readTimeout = 300000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "Chafy-Android/1.0")
        }
        try {
            val code = conn.responseCode
            if (code != 200) {
                val err = conn.errorStream?.bufferedReader()?.use { it.readText() } ?: ""
                throw IllegalStateException("Download retornou HTTP $code: $err")
            }
            val ct = (conn.contentType ?: "").lowercase()
            val ext = when {
                ct.contains("webm") -> ".webm"
                ct.contains("mpeg") || ct.contains("mp3") -> ".mp3"
                ct.contains("flac") -> ".flac"
                ct.contains("ogg") || ct.contains("opus") -> ".ogg"
                else -> ".m4a"
            }
            val fileName = "${safeFileKey(track)}$ext"
            val finalFile = File(offlineDir, fileName)
            val tmpFile = File(offlineDir, "$fileName.part")
            conn.inputStream.use { ins ->
                FileOutputStream(tmpFile).use { outs -> ins.copyTo(outs) }
            }
            if (finalFile.exists()) finalFile.delete()
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }

            val cv = ContentValues().apply {
                put("track_id", trackId)
                put("title", title)
                put("artist", artist)
                put("album", track.optString("album", ""))
                put("duration", track.optInt("duration", 0))
                put("thumbnail", track.optString("thumbnail", ""))
                put("source", "offline")
                put("quality", "OFFLINE")
                put("file_name", fileName)
            }
            db.writableDatabase.insertWithOnConflict("offline_tracks", null, cv, android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE)
            track.put("id", trackId)
            track.put("offline", true)
            return track
        } finally {
            conn.disconnect()
        }
    }

    fun listOfflineTracks(): JSONArray {
        val out = JSONArray()
        db.readableDatabase.rawQuery(
            """
            SELECT track_id, title, artist, album, duration, thumbnail, quality, file_name
            FROM offline_tracks
            ORDER BY created_at DESC
            """.trimIndent(),
            null
        ).use { c ->
            while (c.moveToNext()) {
                val fileName = c.getString(7) ?: ""
                if (!File(offlineDir, fileName).exists()) continue
                out.put(JSONObject().apply {
                    put("id", c.getString(0) ?: "")
                    put("title", c.getString(1) ?: "")
                    put("artist", c.getString(2) ?: "")
                    put("album", c.getString(3) ?: "")
                    put("duration", c.getInt(4))
                    put("thumbnail", c.getString(5) ?: "")
                    put("quality", c.getString(6) ?: "OFFLINE")
                    put("source", "offline")
                    put("offline", true)
                })
            }
        }
        return out
    }

    fun deleteOfflineTrack(trackId: String) {
        db.readableDatabase.rawQuery(
            "SELECT file_name FROM offline_tracks WHERE track_id = ?",
            arrayOf(trackId)
        ).use { c ->
            if (c.moveToFirst()) {
                val fn = c.getString(0) ?: ""
                if (fn.isNotEmpty()) File(offlineDir, fn).delete()
            }
        }
        db.writableDatabase.delete("offline_tracks", "track_id = ?", arrayOf(trackId))
    }

    // --- Jam ---

    fun createJam(name: String, hostRaw: String): JSONObject {
        val host = hostRaw.trim()
        if (host.isEmpty()) throw IllegalArgumentException("faça login para criar uma Jam")
        val body = JSONObject().apply {
            put("name", name.trim())
            put("host", host)
        }
        return JSONObject(apiRequest("POST", "/api/jam/create", body))
    }

    fun checkJam(codeRaw: String): JSONObject {
        val clean = codeRaw.trim().uppercase()
        if (clean.isEmpty()) throw IllegalArgumentException("digite o código da Jam")
        return JSONObject(apiRequest("GET", "/api/jam/${urlEnc(clean)}"))
    }

    // --- Histórico & Descobertas locais ---

    fun recordPlay(track: JSONObject) {
        val id = track.optString("id", "").trim()
        val title = track.optString("title", "").trim()
        if (id.isEmpty() || title.isEmpty()) return
        val now = System.currentTimeMillis() / 1000L

        db.readableDatabase.rawQuery(
            "SELECT track_id, played_at FROM chafy_play_history ORDER BY id DESC LIMIT 1",
            null
        ).use { c ->
            if (c.moveToFirst() && c.getString(0) == id && now - c.getLong(1) < 30L) {
                return
            }
        }

        val cover = track.optString("rawCover", "").ifEmpty { track.optString("thumbnail", "") }.trim()
        val streamRel = toRelativeStreamPath(getServerURL(), track.optString("streamUrl", ""))
        val cv = ContentValues().apply {
            put("track_id", id)
            put("title", title)
            put("artist", track.optString("artist", ""))
            put("album", track.optString("album", ""))
            put("duration", track.optInt("duration", 0))
            put("cover", cover)
            put("source", track.optString("source", "youtube").ifEmpty { "youtube" })
            put("quality", track.optString("quality", ""))
            put("stream_url", streamRel)
            put("played_at", now)
        }
        val w = db.writableDatabase
        w.insert("chafy_play_history", null, cv)
        w.execSQL("DELETE FROM chafy_play_history WHERE id NOT IN (SELECT id FROM chafy_play_history ORDER BY id DESC LIMIT 500)")
    }

    fun getRecentHistory(): JSONArray {
        val base = getServerURL()
        val offSet = db.offlineIdSet()
        val seen = HashSet<String>()
        val out = JSONArray()
        db.readableDatabase.rawQuery(
            """
            SELECT track_id, title, artist, album, duration, cover, source, quality, stream_url
            FROM chafy_play_history
            ORDER BY played_at DESC, id DESC
            LIMIT 200
            """.trimIndent(),
            null
        ).use { c ->
            while (c.moveToNext() && out.length() < 40) {
                val id = c.getString(0) ?: ""
                val title = c.getString(1) ?: ""
                val artist = c.getString(2) ?: ""
                val key = id.ifEmpty { normalizeTrackKey(title, artist) }
                if (!seen.add(key)) continue
                val rawCover = c.getString(5) ?: ""
                out.put(JSONObject().apply {
                    put("id", id)
                    put("title", title)
                    put("artist", artist)
                    put("album", c.getString(3) ?: "")
                    put("duration", c.getInt(4))
                    put("thumbnail", resolveAbsoluteURL(base, rawCover))
                    put("rawCover", rawCover)
                    put("source", c.getString(6) ?: "youtube")
                    put("quality", c.getString(7) ?: "")
                    put("streamUrl", c.getString(8) ?: "")
                    put("offline", offSet.contains(id))
                })
            }
        }
        return out
    }

    private fun cleanArtistSeed(raw: String): String {
        var s = RE_TOPIC.replace(raw, "").trim()
        val sep = s.indexOfAny(charArrayOf(',', ';', '&'))
        if (sep > 0) s = s.substring(0, sep).trim()
        val lower = s.lowercase()
        if (lower in setOf("", "youtube", "youtube music", "spotify", "desconhecido", "unknown", "acervo local", "various artists")) {
            return ""
        }
        return if (s.length in 2..48) s else ""
    }

    suspend fun getDiscover(refresh: Boolean): JSONObject {
        val now = System.currentTimeMillis() / 1000L
        if (!refresh) {
            db.readableDatabase.rawQuery(
                "SELECT tracks_json, based_on_json, generated_at FROM chafy_discover_cache WHERE id = 1",
                null
            ).use { c ->
                if (c.moveToFirst() && now - c.getLong(2) < DISCOVER_TTL_SEC) {
                    val cachedTracks = JSONArray(c.getString(0))
                    val cachedBasedOn = JSONArray(c.getString(1))
                    if (cachedTracks.length() > 0) {
                        val offSet = db.offlineIdSet()
                        for (i in 0 until cachedTracks.length()) {
                            val t = cachedTracks.optJSONObject(i) ?: continue
                            t.put("offline", offSet.contains(t.optString("id", "")))
                        }
                        return JSONObject().apply {
                            put("tracks", cachedTracks)
                            put("generated_at", c.getLong(2))
                            put("based_on", cachedBasedOn)
                        }
                    }
                }
            }
        }

        val scores = HashMap<String, Int>()
        val display = HashMap<String, String>()
        val knownIds = HashSet<String>()
        val knownKeys = HashSet<String>()

        db.readableDatabase.rawQuery(
            "SELECT track_id, title, artist FROM chafy_play_history ORDER BY played_at DESC LIMIT 120",
            null
        ).use { c ->
            while (c.moveToNext()) {
                val tid = c.getString(0) ?: ""
                val title = c.getString(1) ?: ""
                val artist = c.getString(2) ?: ""
                if (tid.isNotEmpty()) knownIds.add(tid)
                knownKeys.add(normalizeTrackKey(title, artist))
                val clean = cleanArtistSeed(artist)
                if (clean.isNotEmpty()) {
                    val k = clean.lowercase()
                    scores[k] = (scores[k] ?: 0) + 3
                    display.putIfAbsent(k, clean)
                }
            }
        }

        db.readableDatabase.rawQuery(
            "SELECT track_id, title, artist FROM chafy_playlist_tracks ORDER BY id DESC LIMIT 200",
            null
        ).use { c ->
            while (c.moveToNext()) {
                val tid = c.getString(0) ?: ""
                val title = c.getString(1) ?: ""
                val artist = c.getString(2) ?: ""
                if (tid.isNotEmpty()) knownIds.add(tid)
                knownKeys.add(normalizeTrackKey(title, artist))
                val clean = cleanArtistSeed(artist)
                if (clean.isNotEmpty()) {
                    val k = clean.lowercase()
                    scores[k] = (scores[k] ?: 0) + 1
                    display.putIfAbsent(k, clean)
                }
            }
        }

        val ranked = scores.entries.sortedByDescending { it.value }.map { display[it.key]!! }
        val queries = ArrayList<String>()
        val basedOn = ArrayList<String>()

        if (ranked.isNotEmpty()) {
            val pool = ranked.take(12).shuffled()
            val suffixes = listOf("songs", "mix", "best tracks", "official audio")
            for (seed in pool.take(4)) {
                basedOn.add(seed)
                queries.add("$seed ${suffixes[Random.nextInt(suffixes.size)]}")
            }
        } else {
            val defaults = listOf("lofi chill beats", "indie pop hits", "synthwave night drive", "acoustic chill songs", "city pop classics").shuffled()
            queries.addAll(defaults.take(3))
            basedOn.add("Seleção inicial do Chafy")
        }

        val batches = coroutineScope {
            queries.map { q ->
                async(Dispatchers.IO) {
                    try { searchMusic(q) } catch (_: Exception) { JSONArray() }
                }
            }.awaitAll()
        }

        val picked = ArrayList<JSONObject>()
        val fallback = ArrayList<JSONObject>()
        val seenIds = HashSet<String>()
        val seenKeys = HashSet<String>()

        for (batch in batches) {
            for (i in 0 until batch.length()) {
                val t = batch.optJSONObject(i) ?: continue
                val tid = t.optString("id", "")
                if (tid.isEmpty() || !seenIds.add(tid)) continue
                val k = normalizeTrackKey(t.optString("title", ""), t.optString("artist", ""))
                if (!seenKeys.add(k)) continue
                if (knownIds.contains(tid) || knownKeys.contains(k)) fallback.add(t) else picked.add(t)
            }
        }

        picked.shuffle()
        if (picked.size < 16 && fallback.isNotEmpty()) {
            fallback.shuffle()
            picked.addAll(fallback)
        }
        val finalList = picked.take(20)
        val tracksArr = JSONArray().apply { finalList.forEach { put(it) } }
        val basedOnArr = JSONArray().apply { basedOn.forEach { put(it) } }

        if (finalList.isNotEmpty()) {
            val cv = ContentValues().apply {
                put("id", 1)
                put("tracks_json", tracksArr.toString())
                put("based_on_json", basedOnArr.toString())
                put("generated_at", now)
            }
            db.writableDatabase.insertWithOnConflict("chafy_discover_cache", null, cv, android.database.sqlite.SQLiteDatabase.CONFLICT_REPLACE)
        }

        return JSONObject().apply {
            put("tracks", tracksArr)
            put("generated_at", now)
            put("based_on", basedOnArr)
        }
    }
}
