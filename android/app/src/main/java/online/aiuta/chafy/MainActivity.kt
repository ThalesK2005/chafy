package online.aiuta.chafy

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var db: ChafyDatabase
    private lateinit var backend: ChafyBackend
    private lateinit var localServer: ChafyLocalServer

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var pendingImagePick: CompletableDeferred<Uri?>? = null

    private val imagePicker = registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        pendingImagePick?.complete(uri)
        pendingImagePick = null
    }

    private val notifPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, true)
        window.statusBarColor = Color.parseColor("#090b10")
        window.navigationBarColor = Color.parseColor("#090b10")

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        db = ChafyDatabase(applicationContext)
        backend = ChafyBackend(
            context = applicationContext,
            db = db,
            getLocalPort = { if (::localServer.isInitialized) localServer.port else 0 },
            pickImageFromGallery = {
                val deferred = CompletableDeferred<Uri?>()
                pendingImagePick = deferred
                runOnUiThread { imagePicker.launch("image/*") }
                deferred.await()
            }
        )
        localServer = ChafyLocalServer(
            context = applicationContext,
            getServerURL = { backend.getServerURL() },
            offlineDir = backend.offlineDir,
            wallpaperDir = backend.wallpaperDir
        )
        val port = localServer.start()

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#090b10"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
                useWideViewPort = true
                loadWithOverviewMode = true
            }
            webViewClient = WebViewClient()
            webChromeClient = WebChromeClient()
            addJavascriptInterface(AndroidBridge(), "ChafyAndroid")
        }

        setContentView(webView)

        MediaPlaybackService.onMediaAction = { action ->
            runOnUiThread {
                if (::webView.isInitialized) {
                    webView.evaluateJavascript("window.__chafyMediaAction && window.__chafyMediaAction(${JSONObject.quote(action)});", null)
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.__chafyHandleBack ? window.__chafyHandleBack() : false") { result ->
                    if (result != "true") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        webView.loadUrl("http://127.0.0.1:$port/")
    }

    override fun onDestroy() {
        MediaPlaybackService.onMediaAction = null
        try {
            stopService(Intent(this, MediaPlaybackService::class.java))
        } catch (_: Exception) {
        }
        scope.cancel()
        if (::localServer.isInitialized) localServer.stop()
        if (::db.isInitialized) db.close()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun invoke(callId: Int, method: String, argsJson: String) {
            scope.launch {
                try {
                    val args = if (argsJson.isBlank()) JSONArray() else JSONArray(argsJson)
                    val result = backend.dispatch(method, args)
                    val payload = when (result) {
                        null -> "null"
                        is JSONObject -> result.toString()
                        is JSONArray -> result.toString()
                        is String -> JSONObject.quote(result)
                        is Number, is Boolean -> result.toString()
                        else -> JSONObject.quote(result.toString())
                    }
                    deliver(callId, true, payload)
                } catch (e: Exception) {
                    val msg = e.message ?: "Erro interno"
                    deliver(callId, false, JSONObject.quote(msg))
                }
            }
        }

        @JavascriptInterface
        fun updateMediaState(title: String, artist: String, playing: Boolean) {
            val intent = Intent(applicationContext, MediaPlaybackService::class.java).apply {
                action = MediaPlaybackService.ACTION_UPDATE
                putExtra(MediaPlaybackService.EXTRA_TITLE, title)
                putExtra(MediaPlaybackService.EXTRA_ARTIST, artist)
                putExtra(MediaPlaybackService.EXTRA_PLAYING, playing)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(intent)
                } else {
                    startService(intent)
                }
            } catch (_: Exception) {
            }
        }

        private fun deliver(callId: Int, ok: Boolean, payloadJson: String) {
            val js = "window.__chafyNativeCallback && window.__chafyNativeCallback($callId, $ok, ${JSONObject.quote(payloadJson)});"
            runOnUiThread {
                if (::webView.isInitialized) {
                    webView.evaluateJavascript(js, null)
                }
            }
        }
    }
}
