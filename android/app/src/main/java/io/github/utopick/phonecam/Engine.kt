package io.github.utopick.phonecam

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSink
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.nio.ByteBuffer
import java.security.SecureRandom

private const val TAG = "PhoneCam"

/**
 * Native drop-in for public/camera/: the same PeerJS signaling and control protocol (README, "Control protocol"),
 * so the viewer, studio and bridge work unchanged. Everything runs on one thread, [h].
 */
object Engine {
    private const val PREFIX = "phonecam-v1-"
    private const val SIGNAL = "wss://0.peerjs.com/peerjs?key=peerjs&version=1.5.5"
    private val ice = listOf("stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478")
        .map { PeerConnection.IceServer.builder(it).createIceServer() }

    private val h = Handler(HandlerThread("phonecam").apply { start() }.looper)
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient()
    val egl: EglBase by lazy { EglBase.create() }

    // Read by the UI. onChange is called on the main thread whenever they change.
    @Volatile var status = "Stopped"; private set
    @Volatile var running = false; private set
    @Volatile var front = false; private set
    @Volatile var preview: VideoSink? = null
    var onChange: (() -> Unit)? = null

    private class Leg(val type: String, val id: String) {
        lateinit var pc: PeerConnection
        var answered = false
        var closed = false
        val pending = mutableListOf<IceCandidate>()
    }

    private data class Quality(val w: Int, val h: Int, val fps: Int, val bitrate: Long)

    private lateinit var ctx: Context
    private var factory: PeerConnectionFactory? = null
    private var audioSource: org.webrtc.AudioSource? = null
    private var helper: SurfaceTextureHelper? = null
    private var source: VideoSource? = null
    private var capturer: CameraVideoCapturer? = null
    private var track: VideoTrack? = null
    private var cameraName = ""
    private var quality = Quality(1920, 1080, 30, 0)
    @Volatile private var frameW = 0
    @Volatile private var frameH = 0

    private var viewerId = ""
    private var ws: WebSocket? = null
    private var wsOpen = false
    private var call: Leg? = null
    private var ctrl: Leg? = null
    private var dc: DataChannel? = null

    fun start(context: Context, code: String) {
        ctx = context.applicationContext
        h.post {
            if (running) return@post
            running = true
            viewerId = PREFIX + code
            try {
                initFactory()
                openCamera()
            } catch (e: Exception) {
                Log.e(TAG, "camera", e)
                running = false
                setStatus("Camera unavailable: ${e.message}")
                return@post
            }
            connectSignaling()
            h.post(beat)
        }
    }

    fun stop() = h.post {
        running = false
        h.removeCallbacks(retryRun)
        h.removeCallbacks(beat)
        closeLegs()
        ws?.close(1000, null)
        ws = null
        wsOpen = false
        capturer?.run { runCatching { stopCapture() }; dispose() }
        capturer = null
        track?.dispose()
        track = null
        audioSource?.dispose()
        audioSource = null
        source?.dispose()
        source = null
        helper?.dispose()
        helper = null
        setStatus("Stopped")
    }

    fun flip() = h.post {
        if (capturer == null) return@post
        val en = Camera2Enumerator(ctx)
        val wantFront = !en.isFrontFacing(cameraName)
        en.deviceNames.firstOrNull { en.isFrontFacing(it) == wantFront }?.let(::switchTo)
    }

    // ---------- camera ----------

    private fun initFactory() {
        if (factory != null) return
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(ctx).createInitializationOptions())
        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
    }

    // Feeds the on-screen preview and notices size changes for the info message. Runs on the capture thread.
    private val sink = VideoSink { f ->
        if (f.rotatedWidth != frameW || f.rotatedHeight != frameH) {
            frameW = f.rotatedWidth
            frameH = f.rotatedHeight
            h.post { sendInfo() }
        }
        preview?.onFrame(f)
    }

    private fun openCamera() {
        val en = Camera2Enumerator(ctx)
        if (cameraName !in en.deviceNames) cameraName = en.deviceNames.firstOrNull(en::isBackFacing) ?: en.deviceNames.first()
        front = en.isFrontFacing(cameraName)
        helper = SurfaceTextureHelper.create("capture", egl.eglBaseContext)
        source = factory!!.createVideoSource(false)
        capturer = en.createCapturer(cameraName, null).apply {
            initialize(helper, ctx, source!!.capturerObserver)
            startCapture(quality.w, quality.h, quality.fps)
        }
        track = factory!!.createVideoTrack("video", source).apply { addSink(sink) }
    }

    private fun switchTo(name: String) {
        capturer?.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFront: Boolean) = h.post {
                cameraName = name
                front = isFront
                setStatus(status)
                sendInfo()
            }.let {}

            override fun onCameraSwitchError(e: String) = h.post { send(error("Could not open that camera: $e")) }.let {}
        }, name)
    }

    private fun bitrate(): Long = if (quality.bitrate > 0) quality.bitrate else when {
        quality.h >= 2160 -> 35_000_000
        quality.h >= 1080 -> 14_000_000
        quality.h >= 720 -> 7_000_000
        else -> 2_500_000
    }

    // WebRTC's default cap (~2.5 Mbps) throws away most of what the sensor captures.
    private fun applyEncoding() {
        val sender = call?.pc?.senders?.firstOrNull { it.track()?.kind() == "video" } ?: return
        val p = sender.parameters
        if (p.encodings.isEmpty()) return
        p.encodings[0].maxBitrateBps = bitrate().toInt()
        p.encodings[0].maxFramerate = quality.fps
        p.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
        sender.setParameters(p)
    }

    // ---------- control channel ----------

    private fun error(msg: String) = JSONObject().put("type", "error").put("message", msg)

    private fun send(o: JSONObject) {
        val ch = dc ?: return
        if (ch.state() != DataChannel.State.OPEN) return
        // PeerJS "json" serialization: UTF-8 JSON in binary messages.
        ch.send(DataChannel.Buffer(ByteBuffer.wrap(o.toString().toByteArray()), true))
    }

    private fun sendInfo() {
        if (dc == null || capturer == null) return
        val en = Camera2Enumerator(ctx)
        val cm = ctx.getSystemService(CameraManager::class.java)
        val devices = JSONArray()
        for (n in en.deviceNames) {
            val mm = runCatching {
                cm.getCameraCharacteristics(n).get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
            }.getOrNull()
            val label = "Camera $n, ${if (en.isFrontFacing(n)) "front" else "back"}" + (mm?.let { " (%.1f mm)".format(it) } ?: "")
            devices.put(JSONObject().put("deviceId", n).put("label", label))
        }
        send(
            JSONObject().put("type", "info")
                .put("facing", if (front) "user" else "environment")
                .put("torch", false).put("torchOn", false)
                .put("width", frameW).put("height", frameH).put("fps", quality.fps)
                .put("bitrate", bitrate())
                .put("deviceId", cameraName).put("devices", devices)
                .put("caps", JSONObject()).put("settings", JSONObject())
                .put("recMimes", JSONArray()).put("recording", false).put("recStarted", 0)
        )
    }

    private fun onControl(m: JSONObject) {
        when (m.optString("type")) {
            "quality" -> {
                quality = Quality(
                    m.optInt("width", 1920), m.optInt("height", 1080),
                    m.optInt("fps", 30).takeIf { it > 0 } ?: 30, m.optLong("bitrate", 0),
                )
                capturer?.changeCaptureFormat(quality.w, quality.h, quality.fps)
                applyEncoding()
                sendInfo()
            }
            "flip" -> flip()
            "device" -> {
                val id = m.optString("deviceId")
                if (id in Camera2Enumerator(ctx).deviceNames) switchTo(id) else send(error("Unknown camera $id"))
            }
            "torch" -> send(error("The Android app has no torch control yet"))
            "set" -> send(error("The Android app has no pro camera controls yet"))
            "rec-start" -> send(error("The Android app can't record yet"))
        }
    }

    private fun channelObserver(ch: DataChannel) = object : DataChannel.Observer {
        override fun onBufferedAmountChange(previous: Long) {}
        override fun onStateChange() {
            h.post { if (ch === dc && ch.state() == DataChannel.State.OPEN) sendInfo() }
        }
        override fun onMessage(b: DataChannel.Buffer) {
            val bytes = ByteArray(b.data.remaining()).also { b.data.get(it) }
            h.post {
                if (ch === dc) runCatching { onControl(JSONObject(String(bytes))) }.onFailure { Log.w(TAG, "control", it) }
            }
        }
    }

    // ---------- signaling (PeerJS server protocol) ----------

    private fun setStatus(s: String) {
        status = s
        main.post { onChange?.invoke() }
    }

    private fun rand(n: Int): String {
        val r = SecureRandom()
        val a = "abcdefghijklmnopqrstuvwxyz0123456789"
        return String(CharArray(n) { a[r.nextInt(a.length)] })
    }

    private val beat = object : Runnable {
        override fun run() {
            ws?.send("""{"type":"HEARTBEAT"}""")
            h.postDelayed(this, 5000)
        }
    }

    private val retryRun = Runnable {
        if (!running) return@Runnable
        if (ws == null) connectSignaling() else if (wsOpen) callViewer() // else OPEN will call
    }

    private fun retry(why: String) {
        if (!running) return
        setStatus("$why, retrying…")
        h.removeCallbacks(retryRun)
        h.postDelayed(retryRun, 3000)
    }

    private fun dropSocket() {
        ws?.cancel()
        ws = null
        wsOpen = false
    }

    private fun connectSignaling() {
        setStatus("Connecting to signaling…")
        val req = Request.Builder().url("$SIGNAL&id=phonecam-android-${rand(12)}&token=${rand(11)}").build()
        ws = http.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                h.post {
                    if (webSocket === ws) runCatching { onServer(JSONObject(text)) }.onFailure { Log.w(TAG, "signal", it) }
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost(webSocket, "Signaling unreachable")
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost(webSocket, "Signaling lost")
            private fun lost(w: WebSocket, why: String) = h.post {
                if (w === ws) {
                    ws = null
                    wsOpen = false
                    retry(why)
                }
            }.let {}
        })
    }

    private fun signal(type: String, payload: JSONObject) {
        ws?.send(JSONObject().put("type", type).put("payload", payload).put("dst", viewerId).toString())
    }

    private fun legFor(p: JSONObject?) = listOfNotNull(call, ctrl).firstOrNull { it.id == p?.optString("connectionId") }

    private fun onServer(m: JSONObject) {
        val p = m.optJSONObject("payload")
        val src = m.optString("src")
        when (m.optString("type")) {
            "OPEN" -> { wsOpen = true; callViewer() }
            "ID-TAKEN" -> { dropSocket(); retry("Signaling id taken") }
            "ERROR" -> { dropSocket(); retry("Signaling error: ${p?.optString("msg")}") }
            "EXPIRE" -> if (src == viewerId) retry("Viewer not found (is it open?)")
            "LEAVE" -> if (src == viewerId) retry("Viewer closed")
            "ANSWER" -> legFor(p)?.let { leg ->
                val sdp = p!!.getJSONObject("sdp").getString("sdp")
                leg.pc.setRemoteDescription(Sdp {
                    h.post {
                        if (leg.closed) return@post
                        leg.answered = true
                        leg.pending.forEach { leg.pc.addIceCandidate(it) }
                        leg.pending.clear()
                    }
                }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
            }
            "CANDIDATE" -> legFor(p)?.let { leg ->
                val c = p!!.getJSONObject("candidate")
                val ic = IceCandidate(c.optString("sdpMid"), c.optInt("sdpMLineIndex"), c.getString("candidate"))
                if (leg.answered) leg.pc.addIceCandidate(ic) else leg.pending += ic
            }
        }
    }

    private fun closeLegs() {
        dc?.run { unregisterObserver(); close(); dispose() }
        dc = null
        for (leg in listOfNotNull(call, ctrl)) {
            leg.closed = true
            leg.pc.dispose()
        }
        call = null
        ctrl = null
    }

    private fun newLeg(type: String, prefix: String): Leg {
        val leg = Leg(type, prefix + rand(16))
        val cfg = PeerConnection.RTCConfiguration(ice).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN }
        leg.pc = factory!!.createPeerConnection(cfg, object : PcObserver() {
            override fun onIceCandidate(c: IceCandidate) {
                h.post {
                    if (leg.closed) return@post
                    val cand = JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex)
                    signal("CANDIDATE", JSONObject().put("candidate", cand).put("type", type).put("connectionId", leg.id))
                }
            }
            override fun onConnectionChange(s: PeerConnection.PeerConnectionState) {
                h.post {
                    if (leg.closed || leg !== call) return@post // the media leg drives the status, as on the web
                    when (s) {
                        PeerConnection.PeerConnectionState.CONNECTED -> { setStatus("Streaming"); applyEncoding() }
                        PeerConnection.PeerConnectionState.FAILED,
                        PeerConnection.PeerConnectionState.DISCONNECTED,
                        PeerConnection.PeerConnectionState.CLOSED -> retry("Connection lost")
                        else -> {}
                    }
                }
            }
        })!!
        return leg
    }

    private fun offer(leg: Leg, extra: JSONObject) {
        leg.pc.createOffer(Sdp { d ->
            h.post {
                if (leg.closed || d == null) return@post
                leg.pc.setLocalDescription(Sdp(), d)
                val sdp = JSONObject().put("type", "offer").put("sdp", d.description)
                signal("OFFER", extra.put("sdp", sdp).put("type", leg.type).put("connectionId", leg.id))
            }
        }, MediaConstraints())
    }

    private fun callViewer() {
        if (!running) return
        setStatus("Calling viewer…")
        closeLegs()
        // JSON control connection, so the bridge can read it too.
        ctrl = newLeg("data", "dc_").also { leg ->
            dc = leg.pc.createDataChannel("control", DataChannel.Init().apply { ordered = true })
                .also { it.registerObserver(channelObserver(it)) }
            offer(leg, JSONObject().put("label", "control").put("reliable", true).put("serialization", "json"))
        }
        call = newLeg("media", "mc_").also { leg ->
            leg.pc.addTrack(track, listOf("phonecam"))
            Controls.load(ctx)
            if (Controls.audio && ctx.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                val src = audioSource ?: factory!!.createAudioSource(MediaConstraints()).also { audioSource = it }
                leg.pc.addTrack(factory!!.createAudioTrack("audio", src), listOf("phonecam"))
            }
            offer(leg, JSONObject())
        }
        // A viewer that took the call but never answered (closed or frozen) would leave the phone calling forever.
        h.removeCallbacks(answerTimeout)
        h.postDelayed(answerTimeout, 15000)
    }

    private val answerTimeout = Runnable { if (running && call?.answered == false) retry("No answer from the viewer") }

    private class Sdp(val ok: (SessionDescription?) -> Unit = {}) : SdpObserver {
        override fun onCreateSuccess(d: SessionDescription) = ok(d)
        override fun onSetSuccess() = ok(null)
        override fun onCreateFailure(e: String) { Log.w(TAG, "sdp create: $e") }
        override fun onSetFailure(e: String) { Log.w(TAG, "sdp set: $e") }
    }

    private open class PcObserver : PeerConnection.Observer {
        override fun onSignalingChange(s: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(s: PeerConnection.IceConnectionState) {}
        override fun onIceConnectionReceivingChange(b: Boolean) {}
        override fun onIceGatheringChange(s: PeerConnection.IceGatheringState) {}
        override fun onIceCandidate(c: IceCandidate) {}
        override fun onIceCandidatesRemoved(c: Array<out IceCandidate>) {}
        override fun onAddStream(s: MediaStream) {}
        override fun onRemoveStream(s: MediaStream) {}
        override fun onDataChannel(d: DataChannel) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(r: RtpReceiver, s: Array<out MediaStream>) {}
    }
}
