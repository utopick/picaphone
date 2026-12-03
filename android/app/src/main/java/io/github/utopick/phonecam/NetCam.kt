package io.github.utopick.phonecam

import android.annotation.SuppressLint
import android.content.Context
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.graphics.Bitmap
import android.opengl.GLES20
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaRecorder
import android.content.pm.PackageManager
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.util.Range
import android.view.Surface
import org.json.JSONObject
import org.webrtc.EglBase
import org.webrtc.picaphoneDrawer
import org.webrtc.SurfaceTextureHelper
import org.webrtc.TextureBufferImpl
import org.webrtc.ThreadUtils
import org.webrtc.VideoFrame
import org.webrtc.VideoFrameDrawer
import java.io.BufferedInputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CopyOnWriteArrayList

private const val TAG = "PhoneCamNet"

/**
 * "Network camera" mode: the phone acts as an ONVIF (Profile S) IP camera with an RTSP H.264 stream, so Windows 11
 * can add it under Settings → Bluetooth & devices → Cameras without any driver. Camera2 renders straight into a
 * hardware H.264 encoder; [Onvif] answers discovery and the SOAP calls, this file serves RTSP.
 */
object NetCam {
    const val USER = "phonecam"
    const val RTSP_PORT = 8554
    const val WIDTH = 1920
    const val HEIGHT = 1080
    const val FPS = 30
    const val BITRATE = 8_000_000
    private const val ALLOW_UDP = false // Windows' firewall drops RTP over UDP from the phone

    @Volatile var status = ""; private set
    @Volatile var running = false; private set
    var onChange: (() -> Unit)? = null
    lateinit var password: String; private set
    lateinit var uuid: String; private set

    private val main = Handler(Looper.getMainLooper())
    private var camThread: HandlerThread? = null
    private var camera: CameraDevice? = null
    private var encoder: MediaCodec? = null
    private var inputSurface: Surface? = null
    // Camera → GPU (rotate/mirror) → encoder.
    private var gl: SurfaceTextureHelper? = null
    private var glOut: EglBase? = null
    private var camSurface: Surface? = null
    private val frameDrawer = VideoFrameDrawer()
    private val rectDrawer = picaphoneDrawer { Controls.picture() }
    @Volatile private var sensorDeg = 90
    lateinit var app: Context; private set
    private var camHandler: Handler? = null
    private var session: CameraCaptureSession? = null
    private var cameraId = ""
    private var rtsp: ServerSocket? = null
    private var multicast: WifiManager.MulticastLock? = null
    @Volatile private var lastTs = 0
    @Volatile private var audioOn = false // microphone running, so the SDP offers an audio track
    private var audioThread: Thread? = null
    @Volatile private var sps: ByteArray? = null
    @Volatile private var pps: ByteArray? = null
    private val clients = CopyOnWriteArrayList<Client>()
    val realm = "PhoneCam"
    private val nonce = hex(ByteArray(16).also { SecureRandom().nextBytes(it) })

    @Synchronized
    fun start(context: Context) {
        if (running) return
        val ctx = context.applicationContext
        app = ctx
        Controls.load(ctx)
        val prefs = ctx.getSharedPreferences("phonecam", Context.MODE_PRIVATE)
        // Kept across runs so Windows remembers the camera and its password.
        password = password(ctx)
        uuid = prefs.getString("netuuid", null) ?: java.util.UUID.randomUUID().toString()
            .also { prefs.edit().putString("netuuid", it).apply() }
        running = true
        startedAt = SystemClock.elapsedRealtime()
        try {
            startEncoder()
            startGl()
            camThread = HandlerThread("netcam").apply { start() }
            camHandler = Handler(camThread!!.looper)
            openCamera(Controls.cameraId(ctx.getSystemService(CameraManager::class.java)))
            startRtsp()
            startAudio()
            multicast = ctx.getSystemService(WifiManager::class.java).createMulticastLock("phonecam").apply {
                setReferenceCounted(false); acquire()
            }
            Onvif.start(ctx)
        } catch (e: Exception) {
            Log.e(TAG, "start", e)
            stop()
            setStatus("Network camera failed: ${e.message}")
            return
        }
        describe()
    }

    private fun describe() = setStatus("Network camera on at ${localIp()?.hostAddress ?: "(no Wi-Fi)"}")

    /** The sign-in password, kept across runs so Windows remembers it; [renew] makes a new one. */
    fun password(ctx: Context, renew: Boolean = false): String {
        val prefs = ctx.getSharedPreferences("phonecam", Context.MODE_PRIVATE)
        return prefs.getString("netpass", null)?.takeUnless { renew }
            ?: (100000 + SecureRandom().nextInt(900000)).toString().also { prefs.edit().putString("netpass", it).apply() }
    }

    // Encoder output over the last second, and when the camera started, for Health.
    @Volatile var outFps = 0.0; private set
    @Volatile var outKbps = 0.0; private set
    @Volatile var startedAt = 0L; private set
    private var winStart = 0L
    private var winFrames = 0
    private var winBytes = 0L

    /** What the camera is actually doing (ISO, shutter, focus…), from its capture results; refreshed a few times a second. */
    @Volatile var reading = JSONObject(); private set
    private val AF_STATE = listOf("inactive", "scanning", "focused", "scanning", "locked", "failed", "unfocused")
    private val AE_STATE = listOf("inactive", "searching", "converged", "locked", "needs flash", "precapture")
    private val AWB_STATE = listOf("inactive", "searching", "converged", "locked")
    private val results = object : CameraCaptureSession.CaptureCallback() {
        private var n = 0
        override fun onCaptureCompleted(s: CameraCaptureSession, req: CaptureRequest, r: TotalCaptureResult) {
            // Manual white balance reuses the colour matrix auto white balance last chose for this light.
            if (Controls.cfg.optString("awb") != "manual") r.get(CaptureResult.COLOR_CORRECTION_TRANSFORM)?.let { Controls.lastTransform = it }
            if (n++ % 10 != 0) return
            reading = JSONObject().apply {
                r.get(CaptureResult.SENSOR_SENSITIVITY)?.let { put("iso", it) }
                r.get(CaptureResult.SENSOR_EXPOSURE_TIME)?.let { put("shutter", it) }
                r.get(CaptureResult.SENSOR_FRAME_DURATION)?.let { put("frame", it) }
                r.get(CaptureResult.LENS_FOCUS_DISTANCE)?.let { put("focus", it.toDouble()) }
                r.get(CaptureResult.LENS_APERTURE)?.let { put("aperture", it.toDouble()) }
                r.get(CaptureResult.LENS_FOCAL_LENGTH)?.let { put("focal", it.toDouble()) }
                if (Build.VERSION.SDK_INT >= 30) r.get(CaptureResult.CONTROL_ZOOM_RATIO)?.let { put("zoom", it.toDouble()) }
                r.get(CaptureResult.CONTROL_AF_STATE)?.let { put("af", AF_STATE.getOrElse(it) { "$it" }) }
                r.get(CaptureResult.CONTROL_AE_STATE)?.let { put("ae", AE_STATE.getOrElse(it) { "$it" }) }
                r.get(CaptureResult.CONTROL_AWB_STATE)?.let { put("awb", AWB_STATE.getOrElse(it) { "$it" }) }
                r.get(CaptureResult.COLOR_CORRECTION_GAINS)?.let {
                    put("gains", org.json.JSONArray(listOf(it.red, it.greenEven, it.blue).map { g -> Math.round(g * 100) / 100.0 }))
                }
            }
        }
    }

    // A snapshot request waiting for the GL thread to read the next finished frame.
    private class Snap { val done = CountDownLatch(1); var pixels: ByteBuffer? = null }
    @Volatile private var snap: Snap? = null

    /** A JPEG of the picture being sent (with every setting applied), [width] pixels wide. */
    fun snapshot(width: Int): ByteArray? {
        if (!running) return null
        val s = Snap()
        snap = s
        if (!s.done.await(2, TimeUnit.SECONDS)) return null
        val full = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888)
        full.copyPixelsFromBuffer(s.pixels!!.rewind())
        val w = width.coerceIn(160, WIDTH)
        // GL hands rows over bottom first, so the scale also flips the picture upright.
        val m = android.graphics.Matrix().apply { postScale(w.toFloat() / WIDTH, -w.toFloat() / WIDTH) }
        val small = Bitmap.createBitmap(full, 0, 0, WIDTH, HEIGHT, m, true)
        full.recycle()
        return ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 82, it); small.recycle() }.toByteArray()
    }

    /** How many RTSP players are watching. */
    val viewers get() = clients.size

    /** The app's on-screen preview, fed the turned picture (before the GPU picture settings). */
    @Volatile var preview: org.webrtc.VideoSink? = null

    fun toggleRotate() = applySettings(JSONObject().put("rotation", (Controls.rotation + 90) % 360))
    fun toggleMirror() = applySettings(JSONObject().put("mirror", !Controls.mirror))

    /** Apply setting changes from the control page or the volume keys to the running camera. */
    fun applySettings(changes: JSONObject) {
        // "focusNow" is an action, not a setting to remember.
        val focusNow = changes.optBoolean("focusNow")
        changes.remove("focusNow")
        val before = Controls.cfg
        Controls.update(changes)
        if (!running) return
        val cm = app.getSystemService(CameraManager::class.java)
        val h = camHandler ?: return
        h.post {
            val id = Controls.cameraId(cm)
            if (id != cameraId) {
                runCatching { camera?.close() }; camera = null; session = null
                openCamera(id)
            } else applyCamera(focusNow)
        }
        if (before.optBoolean("audio", true) != Controls.audio) { if (Controls.audio) startAudio() else stopAudio() }
        if (before.optDouble("bitrate") != Controls.cfg.optDouble("bitrate")) runCatching {
            encoder?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, Controls.bitrate) })
        }
        describe()
    }

    fun caps(): JSONObject = Controls.caps(app.getSystemService(CameraManager::class.java), cameraId.ifEmpty { Controls.cameraId(app.getSystemService(CameraManager::class.java)) })

    // Runs on the camera thread.
    private fun applyCamera(focusNow: Boolean = false) {
        val dev = camera ?: return
        val s = session ?: return
        val surface = camSurface ?: return
        val ch = app.getSystemService(CameraManager::class.java).getCameraCharacteristics(cameraId)
        val req = dev.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply { addTarget(surface) }
        runCatching { Controls.apply(req, ch) }.onFailure { Log.w(TAG, "settings", it) }
        runCatching { s.setRepeatingRequest(req.build(), results, camHandler) }.onFailure { Log.e(TAG, "repeat", it) }
        if (focusNow) runCatching {
            req.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_CANCEL)
            s.capture(req.build(), null, camHandler)
            req.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START)
            s.capture(req.build(), null, camHandler)
        }.onFailure { Log.w(TAG, "focus now", it) }
    }

    private fun startGl() {
        val helper = SurfaceTextureHelper.create("netcam-gl", Engine.egl.eglBaseContext)
            ?: throw IllegalStateException("no GL")
        gl = helper
        helper.setTextureSize(WIDTH, HEIGHT)
        camSurface = Surface(helper.surfaceTexture)
        ThreadUtils.invokeAtFrontUninterruptibly(helper.handler) {
            glOut = EglBase.create(Engine.egl.eglBaseContext, EglBase.CONFIG_RECORDABLE).apply {
                createSurface(inputSurface)
                makeCurrent()
            }
        }
        helper.startListening { frame -> draw(frame) }
    }

    // Runs on the GL thread for every camera frame.
    private fun draw(frame: VideoFrame) {
        val out = glOut ?: return
        // Turned sideways, crop the middle of the camera picture so the upright result fills the 16:9 frame.
        // The camera's texture transform turns the picture for a phone held upright; undo that first, as WebRTC's
        // own Camera2Session does, so the buffer holds the sensor's landscape picture.
        val raw = frame.buffer as TextureBufferImpl
        val unturn = android.graphics.Matrix().apply {
            preTranslate(0.5f, 0.5f); preRotate(-sensorDeg.toFloat()); preTranslate(-0.5f, -0.5f)
        }
        val b = raw.applyTransformMatrix(unturn, raw.width, raw.height)
        val rotation = Controls.rotation
        val src = if (rotation % 180 != 0) {
            val cw = b.height * b.height / b.width
            b.cropAndScale((b.width - cw) / 2, 0, cw, b.height, cw, b.height).also { b.release() }
        } else b
        val turned = VideoFrame(src, rotation, frame.timestampNs)
        // Framing crops into the output picture (GL texture space, so y points up, hence -panY); then the mirror.
        val m = android.graphics.Matrix()
        val fz = Controls.frameZoom
        if (fz > 1f) {
            val k = 0.5f - 0.5f / fz
            m.postScale(1f / fz, 1f / fz, 0.5f, 0.5f)
            m.postTranslate(Controls.panX * k, -Controls.panY * k)
        }
        if (Controls.mirror) m.postScale(-1f, 1f, 0.5f, 0.5f)
        frameDrawer.drawFrame(turned, rectDrawer, m, 0, 0, WIDTH, HEIGHT)
        snap?.let { s ->
            snap = null
            val px = ByteBuffer.allocateDirect(WIDTH * HEIGHT * 4).order(ByteOrder.nativeOrder())
            GLES20.glReadPixels(0, 0, WIDTH, HEIGHT, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, px)
            s.pixels = px
            s.done.countDown()
        }
        preview?.onFrame(turned)
        turned.release()
        out.swapBuffers(frame.timestampNs)
    }

    @Synchronized
    fun stop() {
        if (!running && camera == null && encoder == null) return
        running = false
        Onvif.stop()
        stopAudio()
        multicast?.release(); multicast = null
        runCatching { rtsp?.close() }; rtsp = null
        clients.forEach { it.close() }; clients.clear()
        runCatching { camera?.close() }; camera = null
        gl?.let { helper ->
            helper.stopListening()
            ThreadUtils.invokeAtFrontUninterruptibly(helper.handler) {
                frameDrawer.release(); rectDrawer.release()
                glOut?.release(); glOut = null
            }
            helper.dispose()
        }
        gl = null
        camSurface?.release(); camSurface = null
        runCatching { encoder?.stop() }; runCatching { encoder?.release() }; encoder = null
        inputSurface?.release(); inputSurface = null
        session = null; cameraId = ""
        camThread?.quitSafely(); camThread = null; camHandler = null
        sps = null; pps = null
        outFps = 0.0; outKbps = 0.0; reading = JSONObject()
        setStatus("Stopped")
    }

    private fun setStatus(s: String) {
        status = s
        main.post { onChange?.invoke() }
    }

    // ---------- camera → encoder ----------

    private fun startEncoder() {
        val f = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, WIDTH, HEIGHT).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, Controls.bitrate)
            setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
            // SPS/PPS before every key frame, so a client joining late can always start decoding.
            if (Build.VERSION.SDK_INT >= 29) setInteger(MediaFormat.KEY_PREPEND_HEADER_TO_SYNC_FRAMES, 1)
        }
        val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        enc.configure(f, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        inputSurface = enc.createInputSurface()
        enc.start()
        encoder = enc
        Thread({ drain(enc) }, "encoder").start()
    }

    private fun drain(enc: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        try {
            while (encoder === enc) {
                val i = enc.dequeueOutputBuffer(info, 100_000)
                if (i < 0) continue
                val buf = enc.getOutputBuffer(i)!!
                val data = ByteArray(info.size).also { buf.position(info.offset); buf.get(it) }
                enc.releaseOutputBuffer(i, false)
                val nals = splitAnnexB(data)
                for (n in nals) when (n[0].toInt() and 0x1f) {
                    7 -> sps = n
                    8 -> pps = n
                }
                if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    val ts = (info.presentationTimeUs * 90 / 1000).toInt()
                    lastTs = ts
                    winFrames++
                    winBytes += data.size
                    val now = SystemClock.elapsedRealtime()
                    if (now - winStart >= 1000) {
                        outFps = winFrames * 1000.0 / (now - winStart)
                        outKbps = winBytes * 8.0 / (now - winStart)
                        winStart = now; winFrames = 0; winBytes = 0
                    }
                    for (c in clients) c.sendFrame(nals, ts)
                }
            }
        } catch (e: IllegalStateException) {
            // encoder stopped
        }
    }

    fun h264Profile() = when (sps?.getOrNull(1)?.toInt()?.and(0xff)) {
        66 -> "Baseline"
        100 -> "High"
        else -> "Main"
    }

    fun requestKeyFrame() {
        runCatching { encoder?.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) }) }
    }

    @SuppressLint("MissingPermission") // the activity asks for the camera before starting
    private fun openCamera(id: String) {
        val cm = app.getSystemService(CameraManager::class.java)
        cameraId = id
        sensorDeg = cm.getCameraCharacteristics(id).get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
        val h = camHandler ?: return
        cm.openCamera(id, object : CameraDevice.StateCallback() {
            override fun onOpened(dev: CameraDevice) {
                if (!running || cameraId != id) { dev.close(); return }
                camera = dev
                val surface = camSurface ?: return
                @Suppress("DEPRECATION")
                dev.createCaptureSession(listOf(surface), object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(s: CameraCaptureSession) {
                        if (camera !== dev) return
                        session = s
                        applyCamera()
                    }
                    override fun onConfigureFailed(s: CameraCaptureSession) = setStatus("Camera session failed")
                }, h)
            }
            override fun onDisconnected(dev: CameraDevice) { dev.close(); if (camera === dev) camera = null }
            override fun onError(dev: CameraDevice, error: Int) {
                dev.close()
                if (camera === dev) camera = null
                setStatus("Camera error $error")
            }
        }, h)
    }

    // ---------- microphone → AAC ----------

    /** AudioSpecificConfig for AAC-LC, 48 kHz, mono (RFC 3640 "config="). */
    private const val AAC_CONFIG = "1188"
    private const val AUDIO_RATE = 48000

    @SuppressLint("MissingPermission")
    @Synchronized
    private fun startAudio() {
        if (audioThread != null || !Controls.audio) return
        if (app.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
        val minBuf = AudioRecord.getMinBufferSize(AUDIO_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = AudioRecord(MediaRecorder.AudioSource.MIC, AUDIO_RATE, AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, 16384))
        val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        try {
            enc.configure(MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, AUDIO_RATE, 1).apply {
                setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
            }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            enc.start()
            rec.startRecording()
        } catch (e: Exception) {
            Log.e(TAG, "audio start", e)
            runCatching { enc.release() }; rec.release()
            return
        }
        audioOn = true
        audioThread = Thread({
            val pcm = ByteArray(2048)
            val info = MediaCodec.BufferInfo()
            var samples = 0L
            var base = -1L // microphone clock origin, microseconds on the same clock as the camera frames
            try {
                while (audioOn) {
                    val n = rec.read(pcm, 0, pcm.size)
                    if (n <= 0) continue
                    val now = SystemClock.elapsedRealtimeNanos() / 1000
                    if (base < 0) base = now - n / 2 * 1_000_000L / AUDIO_RATE
                    val i = enc.dequeueInputBuffer(20_000)
                    if (i >= 0) {
                        enc.getInputBuffer(i)!!.put(pcm, 0, n)
                        enc.queueInputBuffer(i, 0, n, base + samples * 1_000_000L / AUDIO_RATE, 0)
                        samples += n / 2
                    }
                    while (true) {
                        val o = enc.dequeueOutputBuffer(info, 0)
                        if (o < 0) break
                        if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                            val frame = ByteArray(info.size).also { enc.getOutputBuffer(o)!!.apply { position(info.offset) }.get(it) }
                            val ts = (info.presentationTimeUs * 48 / 1000).toInt()
                            for (c in clients) c.sendAudio(frame, ts)
                        }
                        enc.releaseOutputBuffer(o, false)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "audio stopped: ${e.message}")
            } finally {
                audioOn = false
                runCatching { rec.stop() }; rec.release()
                runCatching { enc.stop() }; runCatching { enc.release() }
            }
        }, "audio").also { it.start() }
    }

    @Synchronized
    private fun stopAudio() {
        audioOn = false
        audioThread?.join(1000)
        audioThread = null
    }

    // ---------- RTSP ----------

    private fun startRtsp() {
        val ss = ServerSocket(RTSP_PORT)
        rtsp = ss
        Thread({
            while (!ss.isClosed) {
                val s = runCatching { ss.accept() }.getOrNull() ?: break
                Thread({ serve(s) }, "rtsp-client").start()
            }
        }, "rtsp").start()
    }

    private class Request(val method: String, val uri: String, val headers: Map<String, String>)

    private fun readRequest(inp: BufferedInputStream): Request? {
        while (true) {
            inp.mark(1)
            val b = inp.read()
            if (b < 0) return null
            if (b == '$'.code) { // interleaved RTCP from the client: skip it
                inp.read() // channel
                val len = (inp.read() shl 8) or inp.read()
                if (len < 0) return null
                skipFully(inp, len)
                continue
            }
            inp.reset()
            break
        }
        val lines = mutableListOf<String>()
        val sb = StringBuilder()
        while (true) {
            val c = inp.read()
            if (c < 0) return null
            if (c == '\n'.code) {
                val line = sb.toString().trimEnd('\r'); sb.clear()
                if (line.isEmpty()) { if (lines.isEmpty()) continue else break }
                lines += line
            } else sb.append(c.toChar())
        }
        val (method, uri) = lines[0].split(" ").let { it[0] to it.getOrElse(1) { "" } }
        val headers = lines.drop(1).mapNotNull { l ->
            val i = l.indexOf(':'); if (i < 0) null else l.substring(0, i).trim().lowercase() to l.substring(i + 1).trim()
        }.toMap()
        headers["content-length"]?.toIntOrNull()?.let { skipFully(inp, it) }
        return Request(method, uri, headers)
    }

    private fun serve(sock: Socket) {
        sock.tcpNoDelay = true
        sock.sendBufferSize = 1 shl 20
        val inp = BufferedInputStream(sock.getInputStream())
        val out = sock.getOutputStream()
        val client = Client(sock, out)
        val session = hex(ByteArray(8).also { SecureRandom().nextBytes(it) })
        try {
            while (true) {
                val r = readRequest(inp) ?: break
                Log.i(TAG, "RTSP ${r.method} ${r.uri} from ${sock.inetAddress.hostAddress}")
                val cseq = r.headers["cseq"] ?: "0"
                fun reply(code: String, extra: String = "", body: String = "") {
                    val head = "RTSP/1.0 $code\r\nCSeq: $cseq\r\nServer: Picaphone\r\n$extra" +
                        (if (body.isNotEmpty()) "Content-Length: ${body.toByteArray().size}\r\n" else "") + "\r\n"
                    client.writeRaw((head + body).toByteArray())
                }
                if (r.method !in setOf("OPTIONS", "TEARDOWN") && !authorized(r.method, r.headers["authorization"])) {
                    reply("401 Unauthorized", "WWW-Authenticate: ${digestChallenge()}\r\n")
                    continue
                }
                when (r.method) {
                    "OPTIONS" -> reply("200 OK", "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER, SET_PARAMETER\r\n")
                    "DESCRIBE" -> {
                        val sdp = sdp(sock.localAddress) ?: run { reply("503 Service Unavailable"); null } ?: continue
                        val base = r.uri.trimEnd('/') + "/"
                        reply("200 OK", "Content-Type: application/sdp\r\nContent-Base: $base\r\n", sdp)
                    }
                    "SETUP" -> {
                        val t = r.headers["transport"] ?: ""
                        val audio = r.uri.endsWith("track2")
                        if (audio && !audioOn) { reply("404 Not Found"); continue }
                        Log.i(TAG, "  transport asked: $t")
                        // RFC 2326: a client may name the SSRC it wants; Windows drops packets that don't carry it.
                        if (!audio) Regex("ssrc=([0-9A-Fa-f]{1,8})").find(t)?.let { client.ssrc = it.groupValues[1].toLong(16).toInt() }
                        val transport = if ("TCP" in t.uppercase() || "interleaved" in t) {
                            val ch = Regex("interleaved=(\\d+)").find(t)?.groupValues?.get(1)?.toInt() ?: 0
                            if (audio) client.audioChannel = ch else client.tcpChannel = ch
                            "RTP/AVP/TCP;unicast;interleaved=$ch-${ch + 1};ssrc=${"%08X".format(if (audio) client.audioSsrc else client.ssrc)}"
                        } else {
                            // Windows' firewall drops RTP over UDP from the phone, so ask for TCP instead.
                            if (!ALLOW_UDP) { reply("461 Unsupported Transport"); continue }
                            val m = Regex("client_port=(\\d+)").find(t)
                            if (m == null) { reply("461 Unsupported Transport"); continue }
                            val port = m.groupValues[1].toInt()
                            val udp = DatagramSocket()
                            client.udp = udp
                            client.udpTarget = sock.inetAddress to port
                            "RTP/AVP;unicast;client_port=$port-${port + 1};server_port=${udp.localPort}-${udp.localPort + 1};ssrc=${"%08X".format(client.ssrc)}"
                        }
                        reply("200 OK", "Transport: $transport\r\nSession: $session;timeout=60\r\n")
                    }
                    "PLAY" -> {
                        val url = r.uri.trimEnd('/') + "/track1"
                        val aInfo = if (client.audioChannel >= 0)
                            ",url=${r.uri.trimEnd('/')}/track2;seq=${client.nextAudioSeq};rtptime=${(SystemClock.elapsedRealtimeNanos() / 1000 * 48 / 1000).toInt()}" else ""
                        reply("200 OK", "Session: $session\r\nRange: npt=0.000-\r\n" +
                            "RTP-Info: url=$url;seq=${client.nextSeq};rtptime=$lastTs$aInfo\r\n")
                        client.start()
                        clients += client
                        requestKeyFrame()
                    }
                    "GET_PARAMETER", "SET_PARAMETER" -> reply("200 OK", "Session: $session\r\n")
                    "TEARDOWN" -> { reply("200 OK", "Session: $session\r\n"); break }
                    else -> reply("405 Method Not Allowed")
                }
            }
        } catch (e: Exception) {
            Log.i(TAG, "RTSP client gone: ${e.message}")
        } finally {
            clients.remove(client)
            client.close()
        }
    }

    private fun sdp(local: InetAddress): String? {
        // The encoder hands out SPS/PPS with its first output; wait briefly for it.
        repeat(30) { if (sps == null || pps == null) Thread.sleep(100) }
        val s = sps ?: return null
        val p = pps ?: return null
        val b64 = { a: ByteArray -> Base64.encodeToString(a, Base64.NO_WRAP) }
        val profile = "%02X%02X%02X".format(s[1], s[2], s[3])
        return "v=0\r\no=- 0 0 IN IP4 ${local.hostAddress}\r\ns=Picaphone\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\na=control:*\r\n" +
            "m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n" +
            "a=fmtp:96 packetization-mode=1;profile-level-id=$profile;sprop-parameter-sets=${b64(s)},${b64(p)}\r\n" +
            "a=framerate:$FPS\r\na=control:track1\r\n" +
            (if (audioOn) "m=audio 0 RTP/AVP 97\r\na=rtpmap:97 mpeg4-generic/$AUDIO_RATE/1\r\n" +
                "a=fmtp:97 streamtype=5;profile-level-id=1;mode=AAC-hbr;config=$AAC_CONFIG;sizelength=13;indexlength=3;indexdeltalength=3\r\n" +
                "a=control:track2\r\n" else "")
    }

    /** RTSP and ONVIF both accept HTTP Digest (and Basic, which some clients send first). */
    fun authorized(method: String, header: String?): Boolean {
        if (header == null) return false
        if (header.startsWith("Basic ", true)) {
            val up = String(Base64.decode(header.substring(6).trim(), Base64.DEFAULT))
            return up == "$USER:$password"
        }
        if (!header.startsWith("Digest ", true)) return false
        val f = Regex("(\\w+)=(\"([^\"]*)\"|[^,\\s]+)").findAll(header.substring(7))
            .associate { it.groupValues[1].lowercase() to (it.groups[3]?.value ?: it.groupValues[2]) }
        if (f["username"] != USER || f["nonce"] != nonce) return false
        val ha1 = md5("$USER:${f["realm"]}:$password")
        val ha2 = md5("$method:${f["uri"]}")
        val expected = if (f["qop"] != null) md5("$ha1:$nonce:${f["nc"]}:${f["cnonce"]}:${f["qop"]}:$ha2") else md5("$ha1:$nonce:$ha2")
        return expected.equals(f["response"], true)
    }

    fun digestChallenge() = "Digest realm=\"$realm\", qop=\"auth\", nonce=\"$nonce\""

    /** One RTSP viewer. Packets go through a bounded queue so a slow client can't stall the encoder. */
    private class Client(val sock: Socket, val out: OutputStream) {
        var ssrc = SecureRandom().nextInt()
        var tcpChannel = -1
        var audioChannel = -1
        val audioSsrc = SecureRandom().nextInt()
        private var aSeq = SecureRandom().nextInt(0x10000)
        val nextAudioSeq get() = aSeq
        private var aPackets = 0L
        private var aOctets = 0L
        private var lastAudioReport = 0L
        var udp: DatagramSocket? = null
        var udpTarget: Pair<InetAddress, Int>? = null
        private var seq = SecureRandom().nextInt(0x10000)
        val nextSeq get() = seq
        private val queue = ArrayBlockingQueue<ByteArray>(4000)
        private var packets = 0L
        private var octets = 0L
        private var lastReport = 0L
        @Volatile private var closed = false
        private var dropped = false

        fun writeRaw(b: ByteArray) = synchronized(out) { out.write(b); out.flush() }

        fun start() = Thread({
            try {
                while (!closed) {
                    val pkt = queue.take()
                    if (pkt.isEmpty()) continue
                    // RTCP packets (sender reports) go on the odd channel / port next to RTP.
                    val rtcp = (pkt[1].toInt() and 0xff) == 200
                    val audio = if (rtcp) java.nio.ByteBuffer.wrap(pkt).getInt(4) == audioSsrc else (pkt[1].toInt() and 0x7f) == 97
                    val u = udp
                    if (u != null) udpTarget?.let { (a, p) -> u.send(DatagramPacket(pkt, pkt.size, a, if (rtcp) p + 1 else p)) }
                    else synchronized(out) {
                        val ch = (if (audio) audioChannel else tcpChannel) + if (rtcp) 1 else 0
                        out.write(byteArrayOf('$'.code.toByte(), ch.toByte(), (pkt.size shr 8).toByte(), pkt.size.toByte()))
                        out.write(pkt)
                    }
                    if (queue.isEmpty() && u == null) synchronized(out) { out.flush() }
                }
            } catch (_: Exception) { close() }
        }, "rtsp-send").start()

        fun sendFrame(nals: List<ByteArray>, ts: Int) {
            val now = System.currentTimeMillis()
            if (now - lastReport >= 1000) { lastReport = now; queue.offer(senderReport(now, ts, ssrc, packets, octets)) }
            for ((ni, nal) in nals.withIndex()) {
                val last = ni == nals.size - 1
                if (nal.size <= 1400) { push(nal, 0, nal.size, ts, last, null); continue }
                // FU-A fragments (RFC 6184)
                val indicator = ((nal[0].toInt() and 0xe0) or 28).toByte()
                var off = 1
                while (off < nal.size) {
                    val n = minOf(1400, nal.size - off)
                    val end = off + n == nal.size
                    val hdr = ((if (off == 1) 0x80 else 0) or (if (end) 0x40 else 0) or (nal[0].toInt() and 0x1f)).toByte()
                    push(nal, off, n, ts, last && end, byteArrayOf(indicator, hdr))
                    off += n
                }
            }
        }

        /** One AAC frame per packet, RFC 3640 AAC-hbr: a 16-bit AU-headers length, then 13-bit size and 3-bit index. */
        fun sendAudio(frame: ByteArray, ts: Int) {
            if (audioChannel < 0 || closed) return
            val now = System.currentTimeMillis()
            if (now - lastAudioReport >= 1000) {
                lastAudioReport = now
                queue.offer(senderReport(now, ts, audioSsrc, aPackets, aOctets))
            }
            val pkt = ByteArray(16 + frame.size)
            pkt[0] = 0x80.toByte(); pkt[1] = (0x80 or 97).toByte()
            pkt[2] = (aSeq shr 8).toByte(); pkt[3] = aSeq.toByte()
            aSeq = (aSeq + 1) and 0xffff
            for (i in 0..3) pkt[4 + i] = (ts shr (24 - 8 * i)).toByte()
            for (i in 0..3) pkt[8 + i] = (audioSsrc shr (24 - 8 * i)).toByte()
            pkt[12] = 0; pkt[13] = 16
            pkt[14] = (frame.size shr 5).toByte(); pkt[15] = ((frame.size and 0x1f) shl 3).toByte()
            frame.copyInto(pkt, 16)
            aPackets++; aOctets += frame.size + 4
            queue.offer(pkt)
        }

        private fun push(src: ByteArray, off: Int, len: Int, ts: Int, marker: Boolean, prefix: ByteArray?) {
            val p = prefix?.size ?: 0
            val pkt = ByteArray(12 + p + len)
            pkt[0] = 0x80.toByte()
            pkt[1] = ((if (marker) 0x80 else 0) or 96).toByte()
            pkt[2] = (seq shr 8).toByte(); pkt[3] = seq.toByte()
            seq = (seq + 1) and 0xffff
            for (i in 0..3) pkt[4 + i] = (ts shr (24 - 8 * i)).toByte()
            for (i in 0..3) pkt[8 + i] = (ssrc shr (24 - 8 * i)).toByte()
            prefix?.copyInto(pkt, 12)
            src.copyInto(pkt, 12 + p, off, off + len)
            packets++; octets += p + len
            if (!queue.offer(pkt) && !dropped) { dropped = true; Log.w(TAG, "client too slow, dropping video") }
        }

        /** RTCP sender report: ties RTP time to wall-clock time, which some players wait for before showing video. */
        private fun senderReport(nowMs: Long, ts: Int, ssrc: Int, packets: Long, octets: Long): ByteArray {
            val b = java.nio.ByteBuffer.allocate(28)
            b.put(0x80.toByte()).put(200.toByte()).putShort(6)
            b.putInt(ssrc)
            b.putInt((nowMs / 1000 + 2208988800L).toInt()) // NTP seconds since 1900
            b.putInt(((nowMs % 1000) * 4294967296L / 1000).toInt())
            b.putInt(ts).putInt(packets.toInt()).putInt(octets.toInt())
            return b.array()
        }

        fun close() {
            closed = true
            queue.offer(ByteArray(0))
            udp?.close()
            runCatching { sock.close() }
        }
    }

    // ---------- helpers ----------

    fun localIp(): Inet4Address? = NetworkInterface.getNetworkInterfaces().toList()
        .filter { it.isUp && !it.isLoopback }
        .sortedBy { if (it.name.startsWith("wlan")) 0 else 1 }
        .flatMap { it.inetAddresses.toList() }
        .filterIsInstance<Inet4Address>()
        .firstOrNull { it.isSiteLocalAddress }

    fun skipFully(inp: java.io.InputStream, n: Int) {
        var left = n
        while (left > 0) { if (inp.read() < 0) return; left-- }
    }

    private fun md5(s: String) = hex(MessageDigest.getInstance("MD5").digest(s.toByteArray()))
    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    /** Split an Annex-B buffer (00 00 01 / 00 00 00 01 start codes) into NAL units. */
    fun splitAnnexB(d: ByteArray): List<ByteArray> {
        val starts = mutableListOf<Pair<Int, Int>>() // (start code position, payload position)
        var i = 0
        while (i + 2 < d.size) {
            if (d[i].toInt() == 0 && d[i + 1].toInt() == 0 && d[i + 2].toInt() == 1) {
                starts += (if (i > 0 && d[i - 1].toInt() == 0) i - 1 else i) to i + 3
                i += 3
            } else i++
        }
        if (starts.isEmpty()) return if (d.isEmpty()) emptyList() else listOf(d)
        return starts.mapIndexed { k, (_, from) ->
            val to = if (k + 1 < starts.size) starts[k + 1].first else d.size
            d.copyOfRange(from, to)
        }.filter { it.isNotEmpty() }
    }
}
