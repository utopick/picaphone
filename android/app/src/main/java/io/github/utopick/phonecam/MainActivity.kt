package io.github.utopick.phonecam

import android.Manifest
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.ValueAnimator
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import org.json.JSONObject
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoSink

class MainActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("phonecam", MODE_PRIVATE) }
    private val ui = Handler(Looper.getMainLooper())
    private val name by lazy { getString(R.string.app_name) }
    private val medium: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

    private lateinit var root: FrameLayout
    private lateinit var renderer: SurfaceViewRenderer
    private lateinit var home: ScrollView
    private lateinit var homeStatus: TextView
    private lateinit var reconnect: TextView
    private lateinit var live: FrameLayout
    private lateinit var liveBars: FrameLayout
    private lateinit var pillDot: View
    private lateinit var pillText: TextView
    private lateinit var info: TextView
    private lateinit var hint: TextView
    private lateinit var flipBtn: ImageView
    private lateinit var lensBtn: ImageView
    private lateinit var rotateBtn: ImageView
    private lateinit var mirrorBtn: ImageView
    private lateinit var torchBtn: ImageView
    private lateinit var loading: FrameLayout
    private lateinit var loadingText: TextView
    private lateinit var dim: FrameLayout
    private lateinit var settings: FrameLayout
    private lateinit var settingsBody: LinearLayout

    private var booting = true
    private var infoOpen = true
    private var pendingNetwork = false
    private var pendingCode = ""
    @Volatile private var waitingFrame = false

    // Both engines feed the preview through this, so the loading screen can lift on the first real frame.
    private val sink = VideoSink { f ->
        if (waitingFrame) { waitingFrame = false; ui.post { hideLoading() } }
        renderer.onFrame(f)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        edgeToEdge()

        renderer = SurfaceViewRenderer(this)
        root = FrameLayout(this).apply {
            setBackgroundColor(BG)
            addView(renderer, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(buildLive(), MATCH_PARENT, MATCH_PARENT)
            addView(buildHome(), MATCH_PARENT, MATCH_PARENT)
            addView(buildDim(), MATCH_PARENT, MATCH_PARENT)
            addView(buildSettings(), MATCH_PARENT, MATCH_PARENT)
            addView(buildLoading(), MATCH_PARENT, MATCH_PARENT)
        }
        root.setOnApplyWindowInsetsListener { _, insets ->
            val r = systemBars(insets)
            for (v in listOf(home, liveBars, settings)) v.setPadding(r.left, r.top, r.right, r.bottom)
            insets
        }
        setContentView(root)

        // Creating the shared GL context is the slow part of starting up; do it behind the loading screen.
        showLoading("Getting the camera ready…")
        val shown = System.currentTimeMillis()
        Thread {
            val egl = Engine.egl.eglBaseContext
            ui.post {
                if (isDestroyed) return@post
                renderer.init(egl, null)
                renderer.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                Engine.preview = sink
                NetCam.preview = sink
                ui.postDelayed({
                    booting = false
                    if (!waitingFrame) hideLoading()
                }, (900 - (System.currentTimeMillis() - shown)).coerceAtLeast(0))
            }
        }.start()

        Engine.onChange = ::refresh
        NetCam.onChange = ::refresh
        refresh()
    }

    override fun onResume() {
        super.onResume()
        ui.post(tick)
    }

    override fun onPause() {
        ui.removeCallbacks(tick)
        super.onPause()
    }

    // The RTSP viewer count has no change event, so the overlay checks it once a second.
    private val tick = object : Runnable {
        override fun run() { refresh(); ui.postDelayed(this, 1000) }
    }

    // ---------- screens ----------

    private fun buildHome(): View {
        val logo = ImageView(this).apply { setImageResource(R.drawable.logo) }
        val header = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(logo, LinearLayout.LayoutParams(dp(40), dp(40)))
            addView(text(name, 24f, bold = true).apply { setPadding(dp(12), 0, 0, 0) }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(roundButton(R.drawable.ic_settings, "Settings", 44, CARD) { openSettings() })
        }
        reconnect = text("", 15f, ACCENT, bold = true).apply {
            setPadding(0, dp(14), 0, 0)
            setOnClickListener { prefs.getString("code", null)?.let { start(false, it) } }
        }
        val viewer = card(
            R.drawable.ic_browser, "Stream to a viewer",
            "On the computer, open utopick.github.io/picaphone and choose Viewer, then scan the QR code it shows. " +
                "The viewer works in any browser and as a source in OBS.",
            buttonRow(
                pill("Scan QR code", R.drawable.ic_qr, primary = true) { scan() },
                pill("Type code", R.drawable.ic_keyboard) { askCode() },
            ),
            reconnect,
        )
        val network = card(
            R.drawable.ic_windows, "Network camera",
            "Windows 11 can add this phone as a camera over Wi-Fi, with nothing to install, so Teams, Zoom and the " +
                "Camera app use it like a webcam. The Picaphone desktop app finds it too, on Windows, macOS and Linux.",
            buttonRow(pill("Start network camera", null, primary = true) { start(network = true) }),
        )
        homeStatus = text("", 14f, AMBER).apply { setPadding(dp(4), dp(16), dp(4), 0) }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(24))
            addView(header)
            addView(text("Use this phone as a camera for your computer.", 16f, MUTED).apply { setPadding(0, dp(18), 0, dp(4)) })
            addView(viewer)
            addView(network)
            addView(homeStatus)
        }
        home = ScrollView(this).apply { clipToPadding = false; setBackgroundColor(BG); addView(column) }
        return home
    }

    private fun buildLive(): View {
        pillDot = View(this).apply { background = oval(RED) }
        ObjectAnimator.ofFloat(pillDot, View.ALPHA, 1f, 0.25f).apply {
            duration = 800; repeatMode = ValueAnimator.REVERSE; repeatCount = ValueAnimator.INFINITE; start()
        }
        pillText = text("", 14f, bold = true).apply { setPadding(dp(8), 0, 0, 0); maxLines = 1 }
        val pill = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(8), dp(14), dp(8))
            background = rounded(SCRIM, dp(20).toFloat())
            addView(pillDot, LinearLayout.LayoutParams(dp(9), dp(9)))
            addView(pillText)
        }
        val top = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(16), dp(12), dp(16), 0)
            addView(LinearLayout(this@MainActivity).apply { addView(pill) }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = dp(12) })
            addView(roundButton(R.drawable.ic_moon, "Dim the screen", 44) { dimScreen(true) })
            addView(space(8))
            addView(roundButton(R.drawable.ic_settings, "Settings", 44) { openSettings() })
        }
        info = text("", 14f).apply {
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = rounded(SCRIM, dp(16).toFloat())
            setLineSpacing(0f, 1.15f)
            maxWidth = dp(360)
            setOnClickListener { infoOpen = !infoOpen; refresh() }
        }
        hint = text("", 15f, bold = true).apply {
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = rounded(SCRIM, dp(20).toFloat())
            alpha = 0f
        }
        flipBtn = roundButton(R.drawable.ic_flip, "Switch camera") { Engine.flip() }
        lensBtn = roundButton(R.drawable.ic_lens, "Next lens") { nextLens() }
        rotateBtn = roundButton(R.drawable.ic_rotate, "Rotate") { rotate() }
        mirrorBtn = roundButton(R.drawable.ic_mirror, "Mirror") { mirror() }
        torchBtn = roundButton(R.drawable.ic_torch, "Torch") { torch() }
        val stop = ImageView(this).apply {
            setImageDrawable(GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(5).toFloat(); setSize(dp(22), dp(22)) })
            scaleType = ImageView.ScaleType.CENTER
            background = ripple(oval(RED).apply { setStroke(dp(3), 0x66FFFFFF) })
            contentDescription = "Stop"
            setOnClickListener { stopAll() }
        }
        val bottom = LinearLayout(this).apply {
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, dp(24))
            for (b in listOf(flipBtn, lensBtn, rotateBtn)) addView(b)
            addView(stop, LinearLayout.LayoutParams(dp(72), dp(72)).apply { marginStart = dp(14); marginEnd = dp(14) })
            for (b in listOf(mirrorBtn, torchBtn)) addView(b)
        }
        for (b in listOf(flipBtn, lensBtn, rotateBtn, mirrorBtn, torchBtn)) {
            (b.layoutParams as LinearLayout.LayoutParams).apply { marginStart = dp(5); marginEnd = dp(5) }
        }
        liveBars = FrameLayout(this).apply {
            addView(top, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))
            addView(info, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.START).apply {
                setMargins(dp(16), dp(72), dp(16), 0)
            })
            addView(hint, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
                bottomMargin = dp(120)
            })
            addView(bottom, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM))
        }
        // Soft shades behind the bars keep them readable over a bright picture.
        live = FrameLayout(this).apply {
            addView(shade(GradientDrawable.Orientation.TOP_BOTTOM), FrameLayout.LayoutParams(MATCH_PARENT, dp(170), Gravity.TOP))
            addView(shade(GradientDrawable.Orientation.BOTTOM_TOP), FrameLayout.LayoutParams(MATCH_PARENT, dp(190), Gravity.BOTTOM))
            addView(liveBars, MATCH_PARENT, MATCH_PARENT)
        }
        return live
    }

    private fun buildLoading(): View {
        val rings = FrameLayout(this)
        for (i in 0..1) {
            val ring = View(this).apply { background = oval(Color.TRANSPARENT).apply { setStroke(dp(2), ACCENT) } }
            rings.addView(ring, FrameLayout.LayoutParams(dp(96), dp(96), Gravity.CENTER))
            ObjectAnimator.ofPropertyValuesHolder(
                ring,
                PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.8f),
                PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.8f),
                PropertyValuesHolder.ofFloat(View.ALPHA, 0.7f, 0f),
            ).apply { duration = 1600; startDelay = i * 800L; repeatCount = ValueAnimator.INFINITE; start() }
        }
        rings.addView(ImageView(this).apply { setImageResource(R.drawable.logo) }, FrameLayout.LayoutParams(dp(88), dp(88), Gravity.CENTER))
        loadingText = text("", 15f, MUTED).apply { gravity = Gravity.CENTER; setPadding(dp(32), dp(8), dp(32), 0) }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            addView(rings, LinearLayout.LayoutParams(dp(180), dp(180)))
            addView(text(name, 26f, bold = true).apply { gravity = Gravity.CENTER })
            addView(loadingText, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        loading = FrameLayout(this).apply {
            setBackgroundColor(BG)
            isClickable = true // keep taps from reaching the screen underneath
            addView(column, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER))
        }
        return loading
    }

    private fun buildDim(): View {
        dim = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            visibility = View.GONE
            setOnClickListener { dimScreen(false) }
            addView(text("Still streaming. Tap anywhere to wake the screen.", 14f, 0x55FFFFFF).apply { gravity = Gravity.CENTER },
                FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        }
        return dim
    }

    private fun buildSettings(): View {
        settingsBody = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), 0, dp(20), dp(32)) }
        val header = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(20), dp(12), dp(12), dp(8))
            addView(text("Settings", 24f, bold = true), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(roundButton(R.drawable.ic_close, "Close", 44, CARD) { closeSettings() })
        }
        settings = FrameLayout(this).apply {
            setBackgroundColor(BG)
            isClickable = true
            visibility = View.GONE
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.VERTICAL
                addView(header)
                addView(ScrollView(this@MainActivity).apply { addView(settingsBody) }, MATCH_PARENT, MATCH_PARENT)
            })
        }
        return settings
    }

    // Rebuilt on every open so it shows the current code, address and password.
    private fun fillSettings() {
        val b = settingsBody
        b.removeAllViews()
        val ip = NetCam.localIp()?.hostAddress
        val code = prefs.getString("code", null)

        b.addView(heading("Viewer"))
        b.addView(setting("Pairing code", code ?: "None yet",
            pill("Scan", R.drawable.ic_qr) { closeSettings(); scan() },
            pill("Type") { closeSettings(); askCode() }))
        b.addView(note("The code links this phone to a viewer page. Scanning the viewer's QR code fills it in and connects."))

        b.addView(heading("Network camera"))
        b.addView(setting("Address", ip ?: "Not on Wi-Fi"))
        b.addView(setting("User", NetCam.USER))
        val renew = pill("New") {
            if (NetCam.running) showHint("Stop the camera first") else { NetCam.password(this, renew = true); fillSettings() }
        }
        b.addView(setting("Password", NetCam.password(this), renew))
        if (ip != null) {
            val url = "http://$ip:${Onvif.HTTP_PORT}/"
            b.addView(setting("Control page", url, pill("Copy") {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Control page", url))
                showHint("Copied")
            }))
        }
        b.addView(note("Windows asks for the user and password the first time you add the camera. " +
            "After a new password, remove the camera in Windows and add it again."))

        b.addView(Switch(this).apply {
            text = "Send microphone sound"
            textSize = 16f
            setTextColor(TEXT)
            Controls.load(applicationContext)
            isChecked = Controls.audio
            val states = arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf())
            thumbTintList = ColorStateList(states, intArrayOf(ACCENT, 0xFFBBBBBB.toInt()))
            trackTintList = ColorStateList(states, intArrayOf(0x804F8CFF.toInt(), 0x40FFFFFF))
            setPadding(0, dp(10), 0, dp(10))
            setOnCheckedChangeListener { _, on -> Thread { NetCam.applySettings(JSONObject().put("audio", on)) }.start() }
        })

        b.addView(heading("Buttons"))
        b.addView(Switch(this).apply {
            text = "Volume keys rotate and mirror"
            textSize = 16f
            setTextColor(TEXT)
            isChecked = prefs.getBoolean("volkeys", true)
            val states = arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf())
            thumbTintList = ColorStateList(states, intArrayOf(ACCENT, 0xFFBBBBBB.toInt()))
            trackTintList = ColorStateList(states, intArrayOf(0x804F8CFF.toInt(), 0x40FFFFFF))
            setPadding(0, dp(10), 0, dp(10))
            setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean("volkeys", on).apply() }
        })
        b.addView(note("In network camera mode, volume up turns the picture a quarter turn and volume down mirrors it."))

        b.addView(heading("About"))
        b.addView(setting("Version", packageManager.getPackageInfo(packageName, 0).versionName ?: ""))
        b.addView(setting("Website", "utopick.github.io/picaphone", pill("Open") {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://utopick.github.io/picaphone/")))
        }))
    }

    private fun openSettings() {
        fillSettings()
        settings.visibility = View.VISIBLE
        settings.alpha = 0f
        settings.translationY = dp(24).toFloat()
        settings.animate().alpha(1f).translationY(0f).setDuration(180).withEndAction(null).start()
    }

    private fun closeSettings() {
        settings.animate().alpha(0f).translationY(dp(24).toFloat()).setDuration(150)
            .withEndAction { settings.visibility = View.GONE }.start()
    }

    // ---------- state ----------

    private fun refresh() {
        val net = NetCam.running
        val web = Engine.running
        home.visibility = if (net || web) View.GONE else View.VISIBLE
        live.visibility = if (net || web) View.VISIBLE else View.GONE

        if (!net && !web) {
            if (!waitingFrame && !booting) hideLoading()
            val code = prefs.getString("code", null)
            reconnect.text = code?.let { "Reconnect to viewer $it" } ?: ""
            reconnect.visibility = if (code == null) View.GONE else View.VISIBLE
            homeStatus.text = listOf(NetCam.status, Engine.status)
                .firstOrNull { it.isNotBlank() && it != "Stopped" && !it.startsWith("Network camera on") } ?: ""
            return
        }

        for (b in listOf(lensBtn, rotateBtn, mirrorBtn, torchBtn)) b.visibility = if (net) View.VISIBLE else View.GONE
        flipBtn.visibility = if (web) View.VISIBLE else View.GONE

        if (web) {
            val streaming = Engine.status == "Streaming"
            setPill(if (streaming) RED else AMBER, if (streaming) "LIVE" else Engine.status.removeSuffix("…"))
            info.text = titled("Viewer ${prefs.getString("code", "")}",
                if (streaming) "Streaming to the viewer." else "Waiting for the viewer page to answer. Keep it open on the computer.")
            renderer.setMirror(Engine.front)
        } else {
            val ip = NetCam.localIp()?.hostAddress ?: "no Wi-Fi"
            val watching = NetCam.viewers
            val problem = !NetCam.status.startsWith("Network camera on")
            setPill(
                if (problem) AMBER else if (watching > 0) RED else GREEN,
                if (problem) NetCam.status else if (watching > 0) "LIVE" else "Ready",
            )
            val login = "User  ${NetCam.USER}     Password  ${NetCam.password(this)}"
            info.text = if (infoOpen) titled("Add it in Windows 11",
                "Settings → Bluetooth & devices → Cameras → Search for cameras, then pick $name. " +
                    "The Picaphone desktop app finds it by itself.\n\nAddress  $ip\n$login\n\nTap to fold")
            else titled(login, "Tap for help")
            setOn(mirrorBtn, Controls.mirror)
            setOn(torchBtn, Controls.torch)
            renderer.setMirror(Controls.mirror)
        }
    }

    private fun setPill(color: Int, label: String) {
        (pillDot.background as GradientDrawable).setColor(color)
        pillText.text = label
    }

    private fun titled(title: String, body: String) = SpannableStringBuilder(title).apply {
        setSpan(StyleSpan(Typeface.BOLD), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        append("\n")
        val at = length
        append(body)
        setSpan(ForegroundColorSpan(0xCCFFFFFF.toInt()), at, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        setSpan(RelativeSizeSpan(0.93f), at, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }

    private fun showLoading(msg: String) {
        loadingText.text = msg
        loading.animate().cancel()
        loading.alpha = 1f
        loading.visibility = View.VISIBLE
    }

    private fun hideLoading() {
        if (loading.visibility != View.VISIBLE) return
        loading.animate().alpha(0f).setDuration(350).withEndAction { loading.visibility = View.GONE }.start()
    }

    private fun showHint(msg: String) {
        hint.text = msg
        hint.animate().cancel()
        hint.animate().alpha(1f).setStartDelay(0).setDuration(120).withEndAction {
            hint.animate().alpha(0f).setStartDelay(1400).setDuration(300).withEndAction(null).start()
        }.start()
    }

    private fun dimScreen(on: Boolean) {
        dim.visibility = if (on) View.VISIBLE else View.GONE
        window.attributes = window.attributes.apply {
            screenBrightness = if (on) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
        }
    }

    // ---------- actions ----------

    private fun start(network: Boolean = false, code: String = "") {
        pendingNetwork = network
        pendingCode = code
        if (!network) prefs.edit().putString("code", code).apply()
        val askMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED && !prefs.getBoolean("askedmic", false)
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED || askMic) {
            prefs.edit().putBoolean("askedmic", true).apply()
            val ask = listOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO) +
                if (Build.VERSION.SDK_INT >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()
            requestPermissions(ask.toTypedArray(), 1)
            return
        }
        homeStatus.text = ""
        infoOpen = true
        showLoading(if (network) "Starting the network camera…" else "Opening the camera for viewer $code…")
        waitingFrame = true
        // If no frame ever comes (a camera error), lift the screen anyway so the problem shows.
        ui.postDelayed({ if (waitingFrame) { waitingFrame = false; hideLoading() } }, 8_000)
        startForegroundService(Intent(this, StreamService::class.java))
        if (network) Thread { NetCam.start(this) }.start() else Engine.start(this, code)
    }

    private fun stopAll() {
        waitingFrame = false
        dimScreen(false)
        stopService(Intent(this, StreamService::class.java))
        Engine.stop()
        Thread { NetCam.stop() }.start()
        renderer.clearImage()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) start(pendingNetwork, pendingCode)
        else homeStatus.text = "$name needs the camera permission to work."
    }

    private fun scan() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { b ->
                val code = codeFrom(b.rawValue)
                if (code == null) homeStatus.text = "That QR code isn't from a $name viewer."
                else start(false, code)
            }
            .addOnFailureListener { e -> homeStatus.text = "The QR scanner didn't open (${e.message}). You can type the code instead." }
    }

    private fun askCode() {
        val field = EditText(this).apply {
            hint = "ABC123"
            setText(prefs.getString("code", "")); setSelectAllOnFocus(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            textSize = 22f
            letterSpacing = 0.15f
        }
        val box = FrameLayout(this).apply { setPadding(dp(24), dp(8), dp(24), 0); addView(field) }
        AlertDialog.Builder(this)
            .setTitle("Viewer code")
            .setMessage("Type the code shown under the QR code on the viewer page.")
            .setView(box)
            .setPositiveButton("Connect") { _, _ ->
                val c = codeFrom(field.text.toString())
                if (c == null) homeStatus.text = "Codes are 4 to 12 letters and digits." else start(false, c)
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun nextLens() {
        val cm = getSystemService(CameraManager::class.java)
        val ids = cm.cameraIdList
        val next = ids[(ids.indexOf(Controls.cameraId(cm)) + 1) % ids.size]
        val front = cm.getCameraCharacteristics(next).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT
        Thread { NetCam.applySettings(JSONObject().put("camera", next)) }.start()
        showHint("Camera $next, ${if (front) "front" else "back"}")
    }

    private fun rotate() {
        NetCam.toggleRotate()
        showHint("Turned to ${Controls.rotation}°")
        refresh()
    }

    private fun mirror() {
        NetCam.toggleMirror()
        showHint(if (Controls.mirror) "Mirrored" else "Not mirrored")
        refresh()
    }

    private fun torch() {
        val cm = getSystemService(CameraManager::class.java)
        if (cm.getCameraCharacteristics(Controls.cameraId(cm)).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) != true) {
            showHint("This lens has no torch")
            return
        }
        NetCam.applySettings(JSONObject().put("torch", !Controls.torch))
        showHint(if (Controls.torch) "Torch on" else "Torch off")
        refresh()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (NetCam.running && prefs.getBoolean("volkeys", true)) {
            if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) { rotate(); return true }
            if (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) { mirror(); return true }
        }
        return super.onKeyDown(keyCode, event)
    }

    @Deprecated("Still the simplest back handling for a plain Activity")
    override fun onBackPressed() {
        when {
            settings.visibility == View.VISIBLE -> closeSettings()
            dim.visibility == View.VISIBLE -> dimScreen(false)
            // From the camera view, Back means "take me to the main screen", which needs the camera stopped.
            Engine.running || NetCam.running -> AlertDialog.Builder(this)
                .setTitle("Stop the camera?")
                .setMessage("Going back to the main screen stops the camera. To leave it running, use the Home button instead.")
                .setPositiveButton("Stop and go back") { _, _ -> stopAll() }
                .setNegativeButton("Keep streaming", null)
                .show()
            else -> @Suppress("DEPRECATION") super.onBackPressed()
        }
    }

    override fun onDestroy() {
        ui.removeCallbacksAndMessages(null)
        Engine.preview = null
        NetCam.preview = null
        Engine.onChange = null
        NetCam.onChange = null
        renderer.release()
        super.onDestroy()
    }

    // ---------- small view helpers ----------

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun text(s: CharSequence, size: Float, color: Int = TEXT, bold: Boolean = false) = TextView(this).apply {
        text = s
        textSize = size
        setTextColor(color)
        if (bold) typeface = medium
    }

    private fun space(w: Int) = View(this).apply { layoutParams = LinearLayout.LayoutParams(dp(w), 1) }

    private fun rounded(color: Int, radius: Float) = GradientDrawable().apply { setColor(color); cornerRadius = radius }
    private fun oval(color: Int) = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(color) }
    private fun ripple(d: Drawable) = RippleDrawable(ColorStateList.valueOf(0x40FFFFFF), d, null)
    private fun shade(o: GradientDrawable.Orientation) = View(this).apply { background = GradientDrawable(o, intArrayOf(0x99000000.toInt(), 0)) }

    private fun roundButton(icon: Int, desc: String, size: Int = 52, color: Int = SCRIM, onClick: () -> Unit) = ImageView(this).apply {
        val bg = oval(color)
        tag = bg to color
        setImageResource(icon)
        scaleType = ImageView.ScaleType.CENTER
        background = ripple(bg)
        contentDescription = desc
        layoutParams = LinearLayout.LayoutParams(dp(size), dp(size))
        setOnClickListener { onClick() }
    }

    @Suppress("UNCHECKED_CAST")
    private fun setOn(b: ImageView, on: Boolean) {
        val (bg, off) = b.tag as Pair<GradientDrawable, Int>
        bg.setColor(if (on) ACCENT else off)
    }

    private fun pill(label: String, icon: Int? = null, primary: Boolean = false, onClick: () -> Unit) = TextView(this).apply {
        text = label
        textSize = 15f
        typeface = medium
        gravity = Gravity.CENTER
        setTextColor(TEXT)
        setPadding(dp(16), dp(11), dp(16), dp(11))
        background = ripple(rounded(if (primary) ACCENT else 0x1FFFFFFF, dp(14).toFloat()))
        if (icon != null) { setCompoundDrawablesRelativeWithIntrinsicBounds(icon, 0, 0, 0); compoundDrawablePadding = dp(8) }
        setOnClickListener { onClick() }
    }

    private fun buttonRow(vararg buttons: View) = LinearLayout(this).apply {
        setPadding(0, dp(16), 0, 0)
        buttons.forEachIndexed { i, v ->
            addView(v, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { if (i > 0) marginStart = dp(10) })
        }
    }

    private fun card(icon: Int, title: String, body: String, vararg extra: View) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(18), dp(18), dp(18), dp(18))
        background = rounded(CARD, dp(22).toFloat()).apply { setStroke(dp(1), LINE) }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(16) }
        addView(LinearLayout(this@MainActivity).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(ImageView(this@MainActivity).apply {
                setImageResource(icon)
                imageTintList = ColorStateList.valueOf(ACCENT)
            })
            addView(text(title, 18f, bold = true).apply { setPadding(dp(10), 0, 0, 0) })
        })
        addView(text(body, 15f, MUTED).apply { setPadding(0, dp(8), 0, 0); setLineSpacing(0f, 1.15f) })
        for (v in extra) addView(v)
    }

    private fun heading(s: String) = text(s.uppercase(), 13f, ACCENT, bold = true).apply {
        letterSpacing = 0.08f
        setPadding(0, dp(24), 0, dp(4))
    }

    private fun note(s: String) = text(s, 13f, MUTED).apply { setPadding(0, dp(2), 0, dp(4)); setLineSpacing(0f, 1.1f) }

    private fun setting(label: String, value: String, vararg actions: View) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(0, dp(8), 0, dp(8))
        addView(LinearLayout(this@MainActivity).apply {
            orientation = LinearLayout.VERTICAL
            addView(text(label, 13f, MUTED))
            addView(text(value, 17f).apply { setTextIsSelectable(true) })
        }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        for (a in actions) addView(a, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(8) })
    }

    private fun edgeToEdge() {
        @Suppress("DEPRECATION") window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION") window.navigationBarColor = Color.TRANSPARENT
        // Draw behind the camera hole too; the insets keep the controls clear of it.
        if (Build.VERSION.SDK_INT >= 28) window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        else @Suppress("DEPRECATION") {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
        }
    }

    private fun systemBars(insets: WindowInsets): Rect =
        if (Build.VERSION.SDK_INT >= 30) insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()).let {
            Rect(it.left, it.top, it.right, it.bottom)
        } else @Suppress("DEPRECATION") Rect(
            insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom,
        )

    companion object {
        private const val BG = 0xFF0E0F12.toInt()
        private const val CARD = 0xFF181A20.toInt()
        private const val LINE = 0x22FFFFFF
        private const val SCRIM = 0x73000000
        private const val ACCENT = 0xFF4F8CFF.toInt()
        private const val TEXT = 0xFFF2F3F5.toInt()
        private const val MUTED = 0xFF9AA0AA.toInt()
        private const val RED = 0xFFFF4D4F.toInt()
        private const val AMBER = 0xFFFFB020.toInt()
        private const val GREEN = 0xFF34C759.toInt()

        /** The pairing code from a scanned viewer link (…/camera/?code=ABC123) or a typed code. */
        fun codeFrom(raw: String?): String? {
            val r = raw?.trim() ?: return null
            val v = if ("://" in r) Uri.parse(r).getQueryParameter("code") else r
            return v?.uppercase()?.takeIf { Regex("[A-Z0-9]{4,12}").matches(it) }
        }
    }
}
