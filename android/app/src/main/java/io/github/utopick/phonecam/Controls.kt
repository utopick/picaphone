package io.github.utopick.phonecam

import android.content.Context
import android.content.SharedPreferences
import android.hardware.camera2.CameraCharacteristics as CC
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest as CR
import android.graphics.Rect
import android.hardware.camera2.params.ColorSpaceTransform
import android.hardware.camera2.params.MeteringRectangle
import android.hardware.camera2.params.RggbChannelVector
import kotlin.math.ln
import kotlin.math.pow
import android.os.Build
import android.util.Range
import org.json.JSONArray
import org.json.JSONObject

/**
 * Network camera settings, changed from the control page the phone serves (assets/control.html) or the volume keys,
 * and remembered between runs. Camera settings go into the Camera2 request; picture settings go to the GPU shader.
 * Absent keys mean "automatic" / the camera's default.
 */
object Controls {
    private lateinit var prefs: SharedPreferences
    @Volatile var cfg = JSONObject(); private set

    // Camera2 enum values in order, so settings can be stored and shown by name.
    private val AWB = listOf("off", "auto", "incandescent", "fluorescent", "warm fluorescent", "daylight", "cloudy", "twilight", "shade")
    private val EFFECT = listOf("none", "mono", "negative", "solarize", "sepia", "posterize", "whiteboard", "blackboard", "aqua")
    private val NOISE = listOf("off", "fast", "high quality", "minimal", "zero shutter lag")
    private val EDGE = listOf("off", "fast", "high quality", "zero shutter lag")
    private val BANDING = listOf("off", "50 Hz", "60 Hz", "auto")
    private val SCENE = listOf("off", "face priority", "action", "portrait", "landscape", "night", "night portrait", "theatre",
        "beach", "snow", "sunset", "steady photo", "fireworks", "sports", "party", "candlelight", "barcode", "high speed video", "hdr")
    private val TONEMAP = listOf("contrast curve", "fast", "high quality", "gamma", "preset curve")
    private val QUALITY = listOf("off", "fast", "high quality")

    // Framing on the GPU, after the camera: name to (default, min, max).
    val FRAMING = linkedMapOf(
        "frameZoom" to Triple(1f, 1f, 4f),
        "panX" to Triple(0f, -1f, 1f),
        "panY" to Triple(0f, -1f, 1f),
    )

    /** The colour matrix auto white balance last used, which manual white balance keeps. Set from capture results. */
    @Volatile var lastTransform: ColorSpaceTransform? = null

    // GPU picture settings: name to (default, min, max).
    val PICTURE = linkedMapOf(
        "sharpen" to Triple(0f, 0f, 3f),
        "contrast" to Triple(1f, 0.5f, 2f),
        "brightness" to Triple(0f, -0.4f, 0.4f),
        "saturation" to Triple(1f, 0f, 2f),
        "warmth" to Triple(0f, -1f, 1f),
        "gamma" to Triple(1f, 0.5f, 2f),
        "tint" to Triple(0f, -1f, 1f),
        "hue" to Triple(0f, -180f, 180f),
        "vignette" to Triple(0f, 0f, 1f),
    )

    fun load(ctx: Context) {
        prefs = ctx.getSharedPreferences("phonecam", Context.MODE_PRIVATE)
        cfg = runCatching { JSONObject(prefs.getString("netcfg", "{}")!!) }.getOrElse { JSONObject() }
        // Settings from before the control page.
        if (prefs.contains("netrotation") && !cfg.has("rotation")) cfg.put("rotation", prefs.getInt("netrotation", 0))
        if (prefs.contains("netmirror") && !cfg.has("mirror")) cfg.put("mirror", prefs.getBoolean("netmirror", false))
    }

    /** Merge changes (null or "" removes a key, back to automatic); {"reset":true} clears everything but the turn. */
    @Synchronized
    fun update(changes: JSONObject) {
        val next = JSONObject(cfg.toString())
        if (changes.optBoolean("reset")) {
            for (k in next.keys().asSequence().toList()) if (k !in setOf("rotation", "mirror", "camera", "torch")) next.remove(k)
        }
        for (k in changes.keys()) {
            if (k == "reset") continue
            val v = changes.opt(k)
            if (v == null || v == JSONObject.NULL || v == "") next.remove(k) else next.put(k, v)
        }
        cfg = next
        prefs.edit().putString("netcfg", next.toString()).apply()
    }

    val rotation get() = cfg.optInt("rotation", 0)
    val mirror get() = cfg.optBoolean("mirror", false)
    val audio get() = cfg.optBoolean("audio", true)
    val torch get() = cfg.optBoolean("torch", false)
    val frameZoom get() = cfg.optDouble("frameZoom", 1.0).toFloat().coerceIn(1f, 4f)
    val panX get() = cfg.optDouble("panX", 0.0).toFloat().coerceIn(-1f, 1f)
    val panY get() = cfg.optDouble("panY", 0.0).toFloat().coerceIn(-1f, 1f)
    val fps get() = cfg.optInt("fps", NetCam.FPS)
    val bitrate get() = (cfg.optDouble("bitrate", NetCam.BITRATE / 1e6) * 1e6).toInt()
    fun cameraId(cm: CameraManager): String {
        val ids = cm.cameraIdList
        return cfg.optString("camera").takeIf { it in ids }
            ?: ids.firstOrNull { cm.getCameraCharacteristics(it).get(CC.LENS_FACING) == CC.LENS_FACING_BACK } ?: ids.first()
    }

    /** Picture values for the shader, in PicaphoneDrawer.NAMES order. */
    fun picture(): FloatArray {
        val c = cfg
        return PICTURE.map { (k, d) -> c.optDouble(k, d.first.toDouble()).toFloat() }.toFloatArray()
    }

    private fun <T> range(r: Range<T>?) where T : Comparable<T>, T : Number =
        r?.let { JSONObject().put("min", it.lower).put("max", it.upper) }

    private fun names(all: List<String>, avail: IntArray?) =
        JSONArray(avail?.filter { it in all.indices }?.map { all[it] } ?: emptyList<String>())

    /** What this phone's camera can do, for the control page. */
    fun caps(cm: CameraManager, id: String): JSONObject {
        val ch = cm.getCameraCharacteristics(id)
        val caps = ch.get(CC.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
        val manual = CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR in caps
        val o = JSONObject()
        o.put("cameras", JSONArray(cm.cameraIdList.map { cid ->
            val c = cm.getCameraCharacteristics(cid)
            val facing = if (c.get(CC.LENS_FACING) == CC.LENS_FACING_FRONT) "front" else "back"
            val mm = c.get(CC.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
            JSONObject().put("id", cid).put("label", "Camera $cid, $facing" + (mm?.let { " (%.1f mm)".format(it) } ?: ""))
        }))
        o.put("camera", id)
        if (Build.VERSION.SDK_INT >= 30) o.put("zoom", range(ch.get(CC.CONTROL_ZOOM_RATIO_RANGE)))
        val minFocus = ch.get(CC.LENS_INFO_MINIMUM_FOCUS_DISTANCE) ?: 0f
        val af = ch.get(CC.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
        o.put("focus", JSONArray(listOfNotNull(
            "continuous".takeIf { CR.CONTROL_AF_MODE_CONTINUOUS_VIDEO in af },
            "auto".takeIf { CR.CONTROL_AF_MODE_AUTO in af },
            "macro".takeIf { CR.CONTROL_AF_MODE_MACRO in af },
            "manual".takeIf { minFocus > 0 && manualFocus(ch) },
        )))
        o.put("focusMax", minFocus) // diopters (1/m); 0 = infinity
        val ev = ch.get(CC.CONTROL_AE_COMPENSATION_RANGE)
        val step = ch.get(CC.CONTROL_AE_COMPENSATION_STEP)
        if (ev != null && step != null && ev.upper > ev.lower) o.put("ev", range(ev)!!.put("step", step.toDouble()))
        o.put("aeLock", ch.get(CC.CONTROL_AE_LOCK_AVAILABLE) == true)
        if (manual) {
            o.put("iso", range(ch.get(CC.SENSOR_INFO_SENSITIVITY_RANGE)))
            o.put("shutter", range(ch.get(CC.SENSOR_INFO_EXPOSURE_TIME_RANGE))) // nanoseconds
        }
        o.put("antibanding", names(BANDING, ch.get(CC.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES)))
        o.put("awb", names(AWB, ch.get(CC.CONTROL_AWB_AVAILABLE_MODES)).also { a -> (0 until a.length()).firstOrNull { a[it] == "off" }?.let { a.remove(it) } })
        o.put("awbLock", ch.get(CC.CONTROL_AWB_LOCK_AVAILABLE) == true)
        o.put("torch", ch.get(CC.FLASH_INFO_AVAILABLE) == true)
        o.put("stabilization", (ch.get(CC.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES) ?: IntArray(0)).contains(CR.CONTROL_VIDEO_STABILIZATION_MODE_ON))
        o.put("ois", (ch.get(CC.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION) ?: IntArray(0)).contains(CR.LENS_OPTICAL_STABILIZATION_MODE_ON))
        o.put("noise", names(NOISE, ch.get(CC.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES)))
        o.put("edge", names(EDGE, ch.get(CC.EDGE_AVAILABLE_EDGE_MODES)))
        o.put("effect", names(EFFECT, ch.get(CC.CONTROL_AVAILABLE_EFFECTS)))
        o.put("fps", JSONArray((ch.get(CC.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES) ?: emptyArray())
            .filter { it.lower == it.upper && it.upper <= 30 }.map { it.upper }.distinct().sorted()))
        o.put("point", (ch.get(CC.CONTROL_MAX_REGIONS_AF) ?: 0) > 0 || (ch.get(CC.CONTROL_MAX_REGIONS_AE) ?: 0) > 0)
        o.put("scene", names(SCENE, ch.get(CC.CONTROL_AVAILABLE_SCENE_MODES)))
        o.put("wbManual", CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_POST_PROCESSING in caps)
        o.put("tonemap", names(TONEMAP, ch.get(CC.TONEMAP_AVAILABLE_TONE_MAP_MODES)).also { a ->
            (0 until a.length()).firstOrNull { a[it] == "contrast curve" }?.let { a.remove(it) }
        })
        o.put("hotPixel", names(QUALITY, ch.get(CC.HOT_PIXEL_AVAILABLE_HOT_PIXEL_MODES)))
        o.put("shading", names(QUALITY, ch.get(CC.SHADING_AVAILABLE_MODES)))
        o.put("aberration", names(QUALITY, ch.get(CC.COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES)))
        if (Build.VERSION.SDK_INT >= 28) o.put("distortion", names(QUALITY, ch.get(CC.DISTORTION_CORRECTION_AVAILABLE_MODES)))
        fun choices(v: FloatArray?) = JSONArray(v?.takeIf { it.size > 1 }?.map { it.toDouble() } ?: emptyList<Double>())
        o.put("apertures", choices(ch.get(CC.LENS_INFO_AVAILABLE_APERTURES)))
        o.put("filters", choices(ch.get(CC.LENS_INFO_AVAILABLE_FILTER_DENSITIES)))
        o.put("focals", choices(ch.get(CC.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)))
        if (Build.VERSION.SDK_INT >= 30) o.put("bokeh", ch.get(CC.CONTROL_AVAILABLE_EXTENDED_SCENE_MODE_CAPABILITIES)
            ?.any { it.mode == CR.CONTROL_EXTENDED_SCENE_MODE_BOKEH_CONTINUOUS } == true)
        o.put("framing", JSONObject().apply {
            FRAMING.forEach { (k, d) -> put(k, JSONObject().put("default", d.first).put("min", d.second).put("max", d.third)) }
        })
        o.put("picture", JSONObject().apply {
            PICTURE.forEach { (k, d) -> put(k, JSONObject().put("default", d.first).put("min", d.second).put("max", d.third)) }
        })
        return o
    }

    private fun manualFocus(ch: CC) =
        CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR in (ch.get(CC.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0))

    /** Put the current settings into a capture request for camera [ch]. Unsupported values are skipped. */
    fun apply(b: CR.Builder, ch: CC) {
        val c = cfg
        val f = fps
        b.set(CR.CONTROL_MODE, CR.CONTROL_MODE_AUTO)
        if (Build.VERSION.SDK_INT >= 30 && c.has("zoom")) {
            ch.get(CC.CONTROL_ZOOM_RATIO_RANGE)?.let { r -> b.set(CR.CONTROL_ZOOM_RATIO, r.clamp(c.optDouble("zoom").toFloat())) }
        }

        // Focus
        val af = ch.get(CC.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
        when (c.optString("focusMode")) {
            "manual" -> if (manualFocus(ch)) {
                b.set(CR.CONTROL_AF_MODE, CR.CONTROL_AF_MODE_OFF)
                b.set(CR.LENS_FOCUS_DISTANCE, c.optDouble("focus", 0.0).toFloat().coerceIn(0f, ch.get(CC.LENS_INFO_MINIMUM_FOCUS_DISTANCE) ?: 0f))
            }
            "macro" -> if (CR.CONTROL_AF_MODE_MACRO in af) b.set(CR.CONTROL_AF_MODE, CR.CONTROL_AF_MODE_MACRO)
            "auto" -> if (CR.CONTROL_AF_MODE_AUTO in af) b.set(CR.CONTROL_AF_MODE, CR.CONTROL_AF_MODE_AUTO)
            else -> if (CR.CONTROL_AF_MODE_CONTINUOUS_VIDEO in af) b.set(CR.CONTROL_AF_MODE, CR.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
        }

        // Where to focus and meter, picked on the control page's snapshot.
        if (c.has("pointX")) region(ch, c.optDouble("pointX"), c.optDouble("pointY"))?.let { r ->
            if ((ch.get(CC.CONTROL_MAX_REGIONS_AF) ?: 0) > 0) b.set(CR.CONTROL_AF_REGIONS, arrayOf(r))
            if ((ch.get(CC.CONTROL_MAX_REGIONS_AE) ?: 0) > 0) b.set(CR.CONTROL_AE_REGIONS, arrayOf(r))
            if ((ch.get(CC.CONTROL_MAX_REGIONS_AWB) ?: 0) > 0) b.set(CR.CONTROL_AWB_REGIONS, arrayOf(r))
        }

        // Exposure
        if (c.optString("exposure") == "manual" && ch.get(CC.SENSOR_INFO_SENSITIVITY_RANGE) != null) {
            val frame = 1_000_000_000L / f
            b.set(CR.CONTROL_AE_MODE, CR.CONTROL_AE_MODE_OFF)
            ch.get(CC.SENSOR_INFO_SENSITIVITY_RANGE)?.let { b.set(CR.SENSOR_SENSITIVITY, it.clamp(c.optInt("iso", 400))) }
            ch.get(CC.SENSOR_INFO_EXPOSURE_TIME_RANGE)?.let {
                b.set(CR.SENSOR_EXPOSURE_TIME, it.clamp(c.optLong("shutter", frame / 2)).coerceAtMost(frame))
            }
            b.set(CR.SENSOR_FRAME_DURATION, frame)
        } else {
            b.set(CR.CONTROL_AE_MODE, CR.CONTROL_AE_MODE_ON)
            b.set(CR.CONTROL_AE_TARGET_FPS_RANGE, Range(f, f))
            ch.get(CC.CONTROL_AE_COMPENSATION_RANGE)?.let { b.set(CR.CONTROL_AE_EXPOSURE_COMPENSATION, it.clamp(c.optInt("ev", 0))) }
            b.set(CR.CONTROL_AE_LOCK, c.optBoolean("aeLock"))
        }
        pick(BANDING, c.optString("antibanding"), ch.get(CC.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES))?.let { b.set(CR.CONTROL_AE_ANTIBANDING_MODE, it) }

        // Colour
        pick(AWB, c.optString("awb"), ch.get(CC.CONTROL_AWB_AVAILABLE_MODES))?.let { b.set(CR.CONTROL_AWB_MODE, it) }
        val transform = lastTransform
        if (c.optString("awb") == "manual" && transform != null &&
            CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_POST_PROCESSING in (ch.get(CC.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0))
        ) {
            b.set(CR.CONTROL_AWB_MODE, CR.CONTROL_AWB_MODE_OFF)
            b.set(CR.COLOR_CORRECTION_MODE, CR.COLOR_CORRECTION_MODE_TRANSFORM_MATRIX)
            b.set(CR.COLOR_CORRECTION_TRANSFORM, transform)
            b.set(CR.COLOR_CORRECTION_GAINS, gains(c.optDouble("kelvin", 5500.0), c.optDouble("wbTint", 0.0)))
        }
        b.set(CR.CONTROL_AWB_LOCK, c.optBoolean("awbLock"))
        pick(EFFECT, c.optString("effect"), ch.get(CC.CONTROL_AVAILABLE_EFFECTS))?.let { b.set(CR.CONTROL_EFFECT_MODE, it) }

        // Light, stabilization and processing
        if (ch.get(CC.FLASH_INFO_AVAILABLE) == true) {
            b.set(CR.FLASH_MODE, if (c.optBoolean("torch")) CR.FLASH_MODE_TORCH else CR.FLASH_MODE_OFF)
        }
        if (c.has("stabilization")) b.set(CR.CONTROL_VIDEO_STABILIZATION_MODE,
            if (c.optBoolean("stabilization")) CR.CONTROL_VIDEO_STABILIZATION_MODE_ON else CR.CONTROL_VIDEO_STABILIZATION_MODE_OFF)
        if (c.has("ois")) b.set(CR.LENS_OPTICAL_STABILIZATION_MODE,
            if (c.optBoolean("ois")) CR.LENS_OPTICAL_STABILIZATION_MODE_ON else CR.LENS_OPTICAL_STABILIZATION_MODE_OFF)
        pick(NOISE, c.optString("noise"), ch.get(CC.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES))?.let { b.set(CR.NOISE_REDUCTION_MODE, it) }
        pick(EDGE, c.optString("edge"), ch.get(CC.EDGE_AVAILABLE_EDGE_MODES))?.let { b.set(CR.EDGE_MODE, it) }
        pick(QUALITY, c.optString("hotPixel"), ch.get(CC.HOT_PIXEL_AVAILABLE_HOT_PIXEL_MODES))?.let { b.set(CR.HOT_PIXEL_MODE, it) }
        pick(QUALITY, c.optString("shading"), ch.get(CC.SHADING_AVAILABLE_MODES))?.let { b.set(CR.SHADING_MODE, it) }
        pick(QUALITY, c.optString("aberration"), ch.get(CC.COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES))
            ?.let { b.set(CR.COLOR_CORRECTION_ABERRATION_MODE, it) }
        if (Build.VERSION.SDK_INT >= 28) pick(QUALITY, c.optString("distortion"), ch.get(CC.DISTORTION_CORRECTION_AVAILABLE_MODES))
            ?.let { b.set(CR.DISTORTION_CORRECTION_MODE, it) }

        // Tone curve
        pick(TONEMAP, c.optString("tonemap"), ch.get(CC.TONEMAP_AVAILABLE_TONE_MAP_MODES))?.let { m ->
            b.set(CR.TONEMAP_MODE, m)
            if (m == CR.TONEMAP_MODE_GAMMA_VALUE) b.set(CR.TONEMAP_GAMMA, c.optDouble("tonemapGamma", 2.2).toFloat().coerceIn(1f, 5f))
            if (m == CR.TONEMAP_MODE_PRESET_CURVE) b.set(CR.TONEMAP_PRESET_CURVE,
                if (c.optString("tonemapPreset") == "rec709") CR.TONEMAP_PRESET_CURVE_REC709 else CR.TONEMAP_PRESET_CURVE_SRGB)
        }

        // Lens hardware, on the few phones that have a choice
        fun nearest(v: FloatArray?, key: String) = v?.takeIf { it.size > 1 && c.has(key) }
            ?.minByOrNull { kotlin.math.abs(it - c.optDouble(key).toFloat()) }
        nearest(ch.get(CC.LENS_INFO_AVAILABLE_APERTURES), "aperture")?.let { b.set(CR.LENS_APERTURE, it) }
        nearest(ch.get(CC.LENS_INFO_AVAILABLE_FILTER_DENSITIES), "filter")?.let { b.set(CR.LENS_FILTER_DENSITY, it) }
        nearest(ch.get(CC.LENS_INFO_AVAILABLE_FOCAL_LENGTHS), "focal")?.let { b.set(CR.LENS_FOCAL_LENGTH, it) }

        if (Build.VERSION.SDK_INT >= 30 && c.optBoolean("bokeh")) b.set(CR.CONTROL_EXTENDED_SCENE_MODE, CR.CONTROL_EXTENDED_SCENE_MODE_BOKEH_CONTINUOUS)

        // A scene mode goes last: it takes over exposure, focus and colour.
        pick(SCENE, c.optString("scene"), ch.get(CC.CONTROL_AVAILABLE_SCENE_MODES))?.takeIf { it > 0 }?.let {
            b.set(CR.CONTROL_MODE, CR.CONTROL_MODE_USE_SCENE_MODE)
            b.set(CR.CONTROL_SCENE_MODE, it)
        }
    }

    /**
     * White balance gains that neutralise light of [kelvin] (Tanner Helland's blackbody fit), with [tint] from
     * -1 (green) to 1 (magenta). Normalised so green is 1.
     */
    fun gains(kelvin: Double, tint: Double): RggbChannelVector {
        val t = kelvin.coerceIn(1500.0, 15000.0) / 100
        val r = if (t <= 66) 255.0 else 329.698727446 * (t - 60).pow(-0.1332047592)
        val g = if (t <= 66) 99.4708025861 * ln(t) - 161.1195681661 else 288.1221695283 * (t - 60).pow(-0.0755148492)
        val bl = if (t >= 66) 255.0 else if (t <= 19) 1.0 else 138.5177312231 * ln(t - 10) - 305.0447927307
        val (rr, gg, bb) = listOf(r, g, bl).map { it.coerceIn(1.0, 255.0) }
        val green = 1 - 0.25 * tint.coerceIn(-1.0, 1.0)
        return RggbChannelVector((gg / rr).toFloat(), green.toFloat(), green.toFloat(), (gg / bb).toFloat())
    }

    /**
     * The sensor area under the point ([x], [y], 0 to 1 from the top left) of the picture being sent, undoing the
     * framing, mirror, turn, sideways crop and zoom that draw() and the camera apply.
     */
    fun region(ch: CC, x: Double, y: Double): MeteringRectangle? {
        val active = ch.get(CC.SENSOR_INFO_ACTIVE_ARRAY_SIZE) ?: return null
        val fz = frameZoom
        val k = 0.5 - 0.5 / fz
        var u = 0.5 + (x - 0.5) / fz + panX * k
        val v = 0.5 + (y - 0.5) / fz + panY * k
        if (mirror) u = 1 - u
        var (sx, sy) = when (rotation) {
            90 -> v to 1 - u
            180 -> 1 - u to 1 - v
            270 -> 1 - v to u
            else -> u to v
        }
        // Turned sideways, draw() keeps only the middle (9/16)² of the 16:9 picture's width.
        if (rotation % 180 != 0) sx = 0.5 + (sx - 0.5) * 81.0 / 256
        // The 16:9 stream is the middle band of the sensor, narrowed further by zoom.
        val z = if (Build.VERSION.SDK_INT >= 30) cfg.optDouble("zoom", 1.0).coerceAtLeast(1.0) else 1.0
        val w = active.width() / z
        val h = minOf(active.height().toDouble(), active.width() * 9.0 / 16) / z
        val cx = active.centerX() + (sx - 0.5) * w
        val cy = active.centerY() + (sy - 0.5) * h
        val half = w * 0.06
        val r = Rect((cx - half).toInt(), (cy - half).toInt(), (cx + half).toInt(), (cy + half).toInt())
        if (!r.intersect(Rect(0, 0, active.width() - 1, active.height() - 1))) return null
        return MeteringRectangle(r, MeteringRectangle.METERING_WEIGHT_MAX)
    }

    private fun pick(all: List<String>, name: String, avail: IntArray?): Int? =
        all.indexOf(name).takeIf { it >= 0 && avail?.contains(it) == true }

    /** The control page's API: GET /api/state, POST /api/set with a JSON object of changes. */
    fun http(method: String, path: String, body: String): Pair<String, ByteArray> {
        if (path == "/" || path.startsWith("/?")) {
            return "text/html; charset=utf-8" to NetCam.app.assets.open("control.html").use { it.readBytes() }
        }
        if (path == "/controls-ui.js") {
            return "text/javascript; charset=utf-8" to NetCam.app.assets.open("controls-ui.js").use { it.readBytes() }
        }
        if (path == "/api/set" && method == "POST") NetCam.applySettings(JSONObject(body.ifBlank { "{}" }))
        if (path == "/api/status") {
            return "application/json" to JSONObject().put("health", Health.json(NetCam.app)).put("reading", NetCam.reading).toString().toByteArray()
        }
        if (path.startsWith("/api/snapshot")) {
            val w = Regex("[?&]w=(\\d+)").find(path)?.groupValues?.get(1)?.toIntOrNull() ?: 960
            NetCam.snapshot(w)?.let { return "image/jpeg" to it }
            return "text/plain" to "No picture yet".toByteArray()
        }
        if (path == "/api/set" || path == "/api/state") {
            return "application/json" to JSONObject().put("caps", NetCam.caps()).put("cfg", cfg).toString().toByteArray()
        }
        return "text/plain" to "Not found".toByteArray()
    }
}
