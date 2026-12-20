package online.aiuta.chafy

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.Base64
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

class ChafyDatabase(context: Context) : SQLiteOpenHelper(context, "chafy.db", null, 1) {

    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT DEFAULT '',
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                created_at INTEGER DEFAULT (strftime('%s','now'))
            );
            """.trimIndent()
        )
        db.execSQL(
            """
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
                created_at INTEGER DEFAULT (strftime('%s','now'))
            );
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS chafy_playlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                source TEXT DEFAULT 'custom',
                cover TEXT DEFAULT '',
                sync_url TEXT DEFAULT '',
                last_synced INTEGER DEFAULT 0,
                created_at INTEGER DEFAULT (strftime('%s','now'))
            );
            """.trimIndent()
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS chafy_playlist_tracks (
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
                created_at INTEGER DEFAULT (strftime('%s','now')),
                FOREIGN KEY (playlist_id) REFERENCES chafy_playlists(id) ON DELETE CASCADE
            );
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_chafy_pl_tracks ON chafy_playlist_tracks(playlist_id, position, id);"
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS chafy_play_history (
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
            );
            """.trimIndent()
        )
        db.execSQL(
            "CREATE INDEX IF NOT EXISTS idx_chafy_hist_played ON chafy_play_history(played_at DESC);"
        )
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS chafy_discover_cache (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                tracks_json TEXT NOT NULL,
                based_on_json TEXT NOT NULL,
                generated_at INTEGER NOT NULL
            );
            """.trimIndent()
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
    }

    private fun hashPassword(password: String): String {
        val salt = ByteArray(16)
        SecureRandom().nextBytes(salt)
        val spec = PBEKeySpec(password.toCharArray(), salt, 12000, 256)
        val skf = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        val hash = skf.generateSecret(spec).encoded
        return Base64.encodeToString(salt, Base64.NO_WRAP) + ":" + Base64.encodeToString(hash, Base64.NO_WRAP)
    }

    private fun verifyPassword(password: String, stored: String): Boolean {
        val parts = stored.split(":")
        if (parts.size != 2) return false
        val salt = Base64.decode(parts[0], Base64.NO_WRAP)
        val expected = Base64.decode(parts[1], Base64.NO_WRAP)
        val spec = PBEKeySpec(password.toCharArray(), salt, 12000, 256)
        val skf = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
        val actual = skf.generateSecret(spec).encoded
        return MessageDigest.isEqual(expected, actual)
    }

    private fun validateUsername(raw: String): String {
        val u = raw.trim()
        if (u.length < 2 || u.length > 24) {
            throw IllegalArgumentException("o nome de usuário deve ter entre 2 e 24 caracteres")
        }
        if (u.contains("@")) {
            throw IllegalArgumentException("o nome de usuário não pode conter @")
        }
        return u
    }

    fun register(username: String, emailRaw: String, password: String): JSONObject {
        val cleanUser = validateUsername(username)
        val email = emailRaw.trim().lowercase()
        if (email.isEmpty() || password.length < 4) {
            throw IllegalArgumentException("e-mail inválido ou senha muito curta (mín. 4 caracteres)")
        }

        val db = writableDatabase
        db.rawQuery(
            "SELECT id FROM users WHERE username != '' AND LOWER(username) = LOWER(?)",
            arrayOf(cleanUser)
        ).use { c ->
            if (c.moveToFirst()) throw IllegalArgumentException("este nome de usuário já está em uso")
        }

        val cv = ContentValues().apply {
            put("username", cleanUser)
            put("email", email)
            put("password_hash", hashPassword(password))
        }
        val id = try {
            db.insertOrThrow("users", null, cv)
        } catch (e: Exception) {
            if (e.message?.contains("UNIQUE", ignoreCase = true) == true) {
                throw IllegalArgumentException("este e-mail já está cadastrado")
            }
            throw e
        }

        return JSONObject().apply {
            put("id", id)
            put("username", cleanUser)
            put("email", email)
        }
    }

    fun login(identifierRaw: String, password: String): JSONObject {
        val identifier = identifierRaw.trim().lowercase()
        if (identifier.isEmpty()) {
            throw IllegalArgumentException("informe seu nome de usuário ou e-mail")
        }

        val db = readableDatabase
        db.rawQuery(
            """
            SELECT id, COALESCE(username, ''), email, password_hash
            FROM users
            WHERE LOWER(email) = ? OR (username != '' AND LOWER(username) = ?)
            """.trimIndent(),
            arrayOf(identifier, identifier)
        ).use { c ->
            if (!c.moveToFirst()) throw IllegalArgumentException("usuário não encontrado")
            val id = c.getLong(0)
            val username = c.getString(1) ?: ""
            val email = c.getString(2) ?: ""
            val hash = c.getString(3) ?: ""
            if (!verifyPassword(password, hash)) {
                throw IllegalArgumentException("senha incorreta")
            }
            return JSONObject().apply {
                put("id", id)
                put("username", username)
                put("email", email)
            }
        }
    }

    fun updateUsername(userID: Long, username: String): JSONObject {
        val cleanUser = validateUsername(username)
        val db = writableDatabase
        db.rawQuery(
            "SELECT id FROM users WHERE username != '' AND LOWER(username) = LOWER(?) AND id != ?",
            arrayOf(cleanUser, userID.toString())
        ).use { c ->
            if (c.moveToFirst()) throw IllegalArgumentException("este nome de usuário já está em uso")
        }

        val cv = ContentValues().apply { put("username", cleanUser) }
        db.update("users", cv, "id = ?", arrayOf(userID.toString()))

        var email = ""
        db.rawQuery("SELECT email FROM users WHERE id = ?", arrayOf(userID.toString())).use { c ->
            if (c.moveToFirst()) email = c.getString(0) ?: ""
        }
        return JSONObject().apply {
            put("id", userID)
            put("username", cleanUser)
            put("email", email)
        }
    }

    fun getUserById(userID: Long): JSONObject? {
        if (userID <= 0L) return null
        readableDatabase.rawQuery(
            "SELECT id, COALESCE(username, ''), email FROM users WHERE id = ?",
            arrayOf(userID.toString())
        ).use { c ->
            if (!c.moveToFirst()) return null
            return JSONObject().apply {
                put("id", c.getLong(0))
                put("username", c.getString(1) ?: "")
                put("email", c.getString(2) ?: "")
            }
        }
    }

    fun offlineIdSet(): Set<String> {
        val set = HashSet<String>()
        readableDatabase.rawQuery("SELECT track_id FROM offline_tracks", null).use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0)
                if (!id.isNullOrEmpty()) set.add(id)
            }
        }
        return set
    }
}
