package online.aiuta.chafy

import android.content.Context
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

class ChafyLocalServer(
    private val context: Context,
    private val getServerURL: () -> String,
    private val offlineDir: File,
    private val wallpaperDir: File
) {
    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()

    var port: Int = 0
        private set

    fun start(): Int {
        if (running.getAndSet(true)) return port
        val ss = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        port = ss.localPort
        pool.execute {
            while (running.get()) {
                try {
                    val client = ss.accept()
                    pool.execute { handleClient(client) }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }
        return port
    }

    fun stop() {
        running.set(false)
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
    }

    private fun handleClient(socket: Socket) {
        socket.use { s ->
            s.soTimeout = 30000
            val input = BufferedInputStream(s.getInputStream())
            val output = BufferedOutputStream(s.getOutputStream())

            val reqLine = readLineCRLF(input) ?: return
            val parts = reqLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase()
            val rawTarget = parts[1]

            val headers = HashMap<String, String>()
            while (true) {
                val line = readLineCRLF(input) ?: break
                if (line.isEmpty()) break
                val idx = line.indexOf(':')
                if (idx > 0) {
                    headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                }
            }

            if (method == "OPTIONS") {
                sendSimple(output, 204, "No Content", "text/plain", ByteArray(0))
                return
            }

            val qIdx = rawTarget.indexOf('?')
            val path = if (qIdx >= 0) rawTarget.substring(0, qIdx) else rawTarget
            val query = if (qIdx >= 0) rawTarget.substring(qIdx + 1) else ""

            when {
                path.startsWith("/offline/") -> serveLocalFile(output, offlineDir, path.removePrefix("/offline/"), headers["range"])
                path.startsWith("/wallpaper/") -> serveLocalFile(output, wallpaperDir, path.removePrefix("/wallpaper/"), headers["range"])
                path == "/img-proxy" -> handleImgProxy(output, parseQueryParam(query, "url"))
                path == "/stream-proxy" -> handleStreamProxy(output, parseQueryParam(query, "url"), headers["range"])
                else -> serveWebAsset(output, path)
            }
        }
    }

    private fun readLineCRLF(input: InputStream): String? {
        val sb = StringBuilder()
        var prev = -1
        while (true) {
            val b = input.read()
            if (b == -1) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) {
                if (prev == '\r'.code && sb.isNotEmpty()) sb.setLength(sb.length - 1)
                return sb.toString()
            }
            sb.append(b.toChar())
            prev = b
        }
    }

    private fun parseQueryParam(query: String, key: String): String {
        if (query.isEmpty()) return ""
        for (pair in query.split("&")) {
            val idx = pair.indexOf('=')
            if (idx > 0 && pair.substring(0, idx) == key) {
                return URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
            }
        }
        return ""
    }

    private fun sendSimple(
        out: OutputStream,
        status: Int,
        reason: String,
        contentType: String,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap()
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append("Access-Control-Allow-Headers: Range, Content-Type\r\n")
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n")
        sb.append("Content-Type: ").append(contentType).append("\r\n")
        sb.append("Content-Length: ").append(body.size).append("\r\n")
        for ((k, v) in extraHeaders) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("Connection: close\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.UTF_8))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun mimeForPath(path: String): String {
        val p = path.lowercase()
        return when {
            p.endsWith(".html") -> "text/html; charset=utf-8"
            p.endsWith(".js") || p.endsWith(".mjs") -> "application/javascript; charset=utf-8"
            p.endsWith(".css") -> "text/css; charset=utf-8"
            p.endsWith(".json") -> "application/json; charset=utf-8"
            p.endsWith(".png") -> "image/png"
            p.endsWith(".jpg") || p.endsWith(".jpeg") -> "image/jpeg"
            p.endsWith(".gif") -> "image/gif"
            p.endsWith(".webp") -> "image/webp"
            p.endsWith(".svg") -> "image/svg+xml"
            p.endsWith(".woff2") -> "font/woff2"
            p.endsWith(".m4a") || p.endsWith(".mp4") -> "audio/mp4"
            p.endsWith(".webm") -> "audio/webm"
            p.endsWith(".mp3") -> "audio/mpeg"
            p.endsWith(".flac") -> "audio/flac"
            p.endsWith(".ogg") || p.endsWith(".opus") -> "audio/ogg"
            else -> "application/octet-stream"
        }
    }

    private fun serveWebAsset(out: OutputStream, rawPath: String) {
        val clean = URLDecoder.decode(rawPath, "UTF-8").trimStart('/')
        val assetPath = if (clean.isEmpty()) "www/index.html" else "www/$clean"
        if (assetPath.contains("..")) {
            sendSimple(out, 403, "Forbidden", "text/plain", "Forbidden".toByteArray())
            return
        }
        try {
            val bytes = context.assets.open(assetPath).use { it.readBytes() }
            sendSimple(out, 200, "OK", mimeForPath(assetPath), bytes)
        } catch (_: Exception) {
            // Fallback SPA para index.html
            try {
                val bytes = context.assets.open("www/index.html").use { it.readBytes() }
                sendSimple(out, 200, "OK", "text/html; charset=utf-8", bytes)
            } catch (_: Exception) {
                sendSimple(out, 404, "Not Found", "text/plain", "Not Found".toByteArray())
            }
        }
    }

    private fun serveLocalFile(out: OutputStream, dir: File, rawName: String, rangeHeader: String?) {
        val decoded = URLDecoder.decode(rawName, "UTF-8")
        val name = File(decoded).name
        if (name.isEmpty() || name == "." || name == "..") {
            sendSimple(out, 400, "Bad Request", "text/plain", "Invalid file".toByteArray())
            return
        }
        val file = File(dir, name)
        if (!file.exists() || !file.isFile) {
            sendSimple(out, 404, "Not Found", "text/plain", "Not Found".toByteArray())
            return
        }

        val totalLen = file.length()
        val mime = mimeForPath(name)
        var start = 0L
        var end = totalLen - 1
        var partial = false

        if (!rangeHeader.isNullOrBlank() && rangeHeader.startsWith("bytes=")) {
            val spec = rangeHeader.removePrefix("bytes=").split(",")[0].trim()
            val dash = spec.indexOf('-')
            if (dash >= 0) {
                val sPart = spec.substring(0, dash).trim()
                val ePart = spec.substring(dash + 1).trim()
                if (sPart.isNotEmpty()) {
                    start = sPart.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
                    end = if (ePart.isNotEmpty()) ePart.toLongOrNull()?.coerceAtMost(totalLen - 1) ?: (totalLen - 1) else (totalLen - 1)
                    partial = true
                }
            }
        }

        if (start >= totalLen) {
            sendSimple(out, 416, "Range Not Satisfiable", "text/plain", ByteArray(0), mapOf("Content-Range" to "bytes */$totalLen"))
            return
        }

        val contentLen = end - start + 1
        val sb = StringBuilder()
        if (partial) {
            sb.append("HTTP/1.1 206 Partial Content\r\n")
            sb.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(totalLen).append("\r\n")
        } else {
            sb.append("HTTP/1.1 200 OK\r\n")
        }
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append("Accept-Ranges: bytes\r\n")
        sb.append("Content-Type: ").append(mime).append("\r\n")
        sb.append("Content-Length: ").append(contentLen).append("\r\n")
        sb.append("Connection: close\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.UTF_8))

        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val buf = ByteArray(65536)
            var remaining = contentLen
            while (remaining > 0) {
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val read = raf.read(buf, 0, toRead)
                if (read <= 0) break
                out.write(buf, 0, read)
                remaining -= read
            }
        }
        out.flush()
    }

    private fun handleImgProxy(out: OutputStream, target: String) {
        if (!target.startsWith("http://") && !target.startsWith("https://")) {
            sendSimple(out, 400, "Bad Request", "text/plain", "Invalid URL".toByteArray())
            return
        }
        try {
            val conn = (URL(target).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10000
                readTimeout = 15000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", "Mozilla/5.0")
            }
            val code = conn.responseCode
            if (code != 200) {
                sendSimple(out, code, "Error", "text/plain", ByteArray(0))
                return
            }
            val ct = conn.contentType ?: "image/jpeg"
            val bytes = conn.inputStream.use { it.readBytes() }
            sendSimple(out, 200, "OK", ct, bytes, mapOf("Cache-Control" to "public, max-age=86400"))
        } catch (e: Exception) {
            sendSimple(out, 502, "Bad Gateway", "text/plain", (e.message ?: "Error").toByteArray())
        }
    }

    private fun handleStreamProxy(out: OutputStream, target: String, rangeHeader: String?) {
        val allowed = getServerURL()
        if (!target.startsWith(allowed)) {
            sendSimple(out, 403, "Forbidden", "text/plain", "Forbidden".toByteArray())
            return
        }
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(target).openConnection() as HttpURLConnection).apply {
                connectTimeout = 15000
                readTimeout = 60000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", "Mozilla/5.0")
                if (!rangeHeader.isNullOrBlank()) {
                    setRequestProperty("Range", rangeHeader)
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: return)
            val sb = StringBuilder()
            sb.append("HTTP/1.1 ").append(code).append(' ').append(conn.responseMessage ?: "OK").append("\r\n")
            sb.append("Access-Control-Allow-Origin: *\r\n")
            sb.append("Access-Control-Allow-Headers: Range, Content-Type\r\n")
            sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n")
            conn.contentType?.let { sb.append("Content-Type: ").append(it).append("\r\n") }
            conn.getHeaderField("Content-Length")?.let { sb.append("Content-Length: ").append(it).append("\r\n") }
            conn.getHeaderField("Content-Range")?.let { sb.append("Content-Range: ").append(it).append("\r\n") }
            val ar = conn.getHeaderField("Accept-Ranges") ?: "bytes"
            sb.append("Accept-Ranges: ").append(ar).append("\r\n")
            sb.append("Connection: close\r\n\r\n")
            out.write(sb.toString().toByteArray(Charsets.UTF_8))
            out.flush()

            stream.use { ins ->
                val buf = ByteArray(65536)
                while (true) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    out.write(buf, 0, n)
                }
            }
            out.flush()
        } catch (_: Exception) {
            // Cliente pode fechar a conexão durante seek/troca de faixa
        } finally {
            conn?.disconnect()
        }
    }
}
