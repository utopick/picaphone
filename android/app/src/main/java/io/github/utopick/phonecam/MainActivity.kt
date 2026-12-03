package io.github.utopick.phonecam

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.KeyEvent
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer

class MainActivity : Activity() {
    private lateinit var renderer: SurfaceViewRenderer
    private lateinit var status: TextView
    private lateinit var code: EditText
    private lateinit var startBtn: Button
    private lateinit var stopBtn: Button
    private lateinit var flipBtn: Button
    private lateinit var netBtn: Button
    private val prefs by lazy { getSharedPreferences("phonecam", MODE_PRIVATE) }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        renderer = SurfaceViewRenderer(this).apply {
            init(Engine.egl.eglBaseContext, null)
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
        }
        status = TextView(this).apply { setTextColor(Color.WHITE); textSize = 16f }
        code = EditText(this).apply {
            hint = "Code from the viewer"
            setText(prefs.getString("code", ""))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setTextColor(Color.WHITE)
            setHintTextColor(Color.GRAY)
        }
        startBtn = Button(this).apply { text = "Start camera"; setOnClickListener { start() } }
        stopBtn = Button(this).apply {
            text = "Stop"
            setOnClickListener {
                stopService(Intent(this@MainActivity, StreamService::class.java))
                Engine.stop()
                Thread { NetCam.stop() }.start()
            }
        }
        // Network camera mode: an ONVIF/RTSP camera on the Wi-Fi that Windows 11 can add without a driver.
        netBtn = Button(this).apply { text = "Network camera (Windows)"; setOnClickListener { start(network = true) } }
        flipBtn = Button(this).apply { text = "Flip"; setOnClickListener { Engine.flip() } }

        val row = LinearLayout(this).apply {
            for (b in listOf(startBtn, stopBtn, flipBtn)) addView(b, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 24, 32, 24)
            setBackgroundColor(0x99000000.toInt())
            addView(status)
            addView(code)
            addView(row)
            addView(netBtn)
        }
        setContentView(FrameLayout(this).apply {
            fitsSystemWindows = true
            setBackgroundColor(Color.BLACK)
            addView(renderer, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(bar, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM))
        })

        Engine.preview = renderer
        Engine.onChange = ::refresh
        NetCam.onChange = ::refresh
        refresh()
    }

    private fun refresh() {
        val busy = Engine.running || NetCam.running
        status.text = if (NetCam.running || Engine.status == "Stopped" && NetCam.status.isNotEmpty() && NetCam.status != "Stopped") NetCam.status else Engine.status
        startBtn.isEnabled = !busy
        netBtn.isEnabled = !busy
        stopBtn.isEnabled = busy
        flipBtn.isEnabled = Engine.running
        code.isEnabled = !busy
        renderer.setMirror(Engine.front)
    }

    private var pendingNetwork = false

    private fun start(network: Boolean = false) {
        pendingNetwork = network
        val c = code.text.toString().uppercase().filter { it.isLetterOrDigit() }
        if (!network && c.length < 4) {
            status.text = "Enter the code from the viewer."
            return
        }
        if (!network) prefs.edit().putString("code", c).apply()
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            val ask = listOf(Manifest.permission.CAMERA) +
                if (Build.VERSION.SDK_INT >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()
            requestPermissions(ask.toTypedArray(), 1)
            return
        }
        startForegroundService(Intent(this, StreamService::class.java))
        if (network) Thread { NetCam.start(this) }.start() else Engine.start(this, c)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) start(pendingNetwork)
        else status.text = "PhoneCam needs the camera permission."
    }

    // In network camera mode the volume keys turn the picture: + rotates 180°, − mirrors.
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (NetCam.running && keyCode == KeyEvent.KEYCODE_VOLUME_UP) { NetCam.toggleRotate(); return true }
        if (NetCam.running && keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) { NetCam.toggleMirror(); return true }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        Engine.preview = null
        Engine.onChange = null
        NetCam.onChange = null
        renderer.release()
        super.onDestroy()
    }
}
