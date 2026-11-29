package app.photosjpeg.android

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Updates. The release workflow puts a small update-android.json next to each release's files:
 *   { "version": "2.5.0", "url": "https://…/photos.jpeg-2.5.0-android.apk", "sha256": "<hex>", "notes": "…", "changes": ["…"] }
 * and …/releases/latest/download/update-android.json always answers with the newest one.
 *
 * When its version is higher than this app's, the editor shows what is new (src/js/updates.js). The APK is
 * downloaded into the app's cache, its SHA-256 is checked against the manifest, and it is handed to Android's
 * own installer, which asks before installing. Android only installs an update over an app signed with the
 * same key: a test build (signed with a key that exists for one build only) is told so instead of being
 * offered a download that would fail. Nothing is sent except the request for the manifest.
 */
object Updater {
    private const val MANIFEST = "https://github.com/jswyhart/photos.jpeg/releases/latest/download/update-android.json"

    private class Info(val version: String, val url: String, val sha: String, val notes: String, val changes: JSONArray)
    @Volatile private var latest: Info? = null
    @Volatile private var downloaded: File? = null

    private fun current(c: Context): String = runCatching { c.packageManager.getPackageInfo(c.packageName, 0).versionName }.getOrNull() ?: "0"
    private fun testBuild(c: Context) = (c.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    /** "2.10.0" is newer than "2.9.3": compared number by number. */
    fun newer(a: String, b: String): Boolean {
        val x = a.split('.').map { it.toIntOrNull() ?: 0 }
        val y = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(x.size, y.size)) {
            val p = x.getOrElse(i) { 0 }
            val q = y.getOrElse(i) { 0 }
            if (p != q) return p > q
        }
        return false
    }

    private fun open(address: String): HttpURLConnection {
        val conn = URL(address).openConnection() as HttpURLConnection
        conn.connectTimeout = 20000; conn.readTimeout = 60000
        conn.instanceFollowRedirects = true
        conn.setRequestProperty("User-Agent", "photos.jpeg-updater")
        return conn
    }

    /** What the editor asks for: { supported, current, latest ("" = up to date), notes, changes, how, canInstall, why }. */
    fun check(c: Context): JSONObject {
        val answer = JSONObject().put("supported", true).put("current", current(c)).put("latest", "").put("notes", "").put("changes", JSONArray()).put("how", "apk").put("canInstall", true)
        latest = null
        val conn = open(MANIFEST)
        try {
            val code = conn.responseCode
            if (code == 404) return answer                    // the newest release carries no update information
            if (code != 200) throw IOException("The check for updates did not get an answer ($code).")
            val obj = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val version = obj.optString("version")
            if (version.isEmpty()) throw IOException("The update information is not valid.")
            if (!newer(version, current(c))) return answer
            val url = obj.optString("url")
            val sha = obj.optString("sha256").lowercase()
            if (!url.startsWith("https://") || sha.length != 64) throw IOException("The update information is not valid.")
            val info = Info(version, url, sha, obj.optString("notes"), obj.optJSONArray("changes") ?: JSONArray())
            latest = info
            answer.put("latest", version).put("notes", info.notes).put("changes", info.changes)
            if (testBuild(c)) answer.put("canInstall", false).put("why",
                "This is a test build, signed with a key that exists for one build only, so Android will not install the new version over it. " +
                "Installing the new one means removing this one first, which also removes its catalog. A build signed with the project's own key updates in place.")
            return answer
        } finally { conn.disconnect() }
    }

    /** Download the APK into the cache and check it against the manifest. progress: 0…1. */
    fun download(c: Context, progress: (Double) -> Unit): JSONObject {
        val info = latest ?: run { check(c); latest } ?: throw IOException("There is no newer version to download.")
        val dir = File(c.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }                 // an older download is not kept
        val file = File(dir, "photos.jpeg-${info.version}.apk")
        val conn = open(info.url)
        try {
            if (conn.responseCode != 200) throw IOException("The download failed (${conn.responseCode}) — is this device online?")
            val total = conn.contentLengthLong
            val sha = MessageDigest.getInstance("SHA-256")
            var got = 0L
            var said = -1.0
            conn.inputStream.use { src -> file.outputStream().use { dst ->
                val buf = ByteArray(1 shl 16)
                while (true) {
                    val n = src.read(buf); if (n <= 0) break
                    dst.write(buf, 0, n); sha.update(buf, 0, n); got += n
                    val f = if (total > 0) minOf(1.0, got.toDouble() / total) else 0.0
                    if (f - said >= 0.01) { said = f; progress(f) }
                }
            } }
            val hex = sha.digest().joinToString("") { "%02x".format(it) }
            if (hex != info.sha) { file.delete(); throw IOException("The downloaded update doesn't match its published checksum, so it was not kept.") }
            progress(1.0)
            downloaded = file
            return JSONObject().put("ready", true).put("version", info.version)
        } finally { conn.disconnect() }
    }

    /** Hand the downloaded APK to Android's installer, which asks before installing. */
    fun install(a: Activity): JSONObject {
        val file = downloaded?.takeIf { it.isFile } ?: throw IOException("The update has not been downloaded yet.")
        val uri = FileProvider.getUriForFile(a, "${a.packageName}.files", file)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        a.runOnUiThread { a.startActivity(intent) }
        return JSONObject().put("opened", true)
    }
}
