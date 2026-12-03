package io.github.utopick.phonecam

import android.content.Context
import android.content.SharedPreferences
import android.hardware.camera2.CameraCharacteristics as CC
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest as CR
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

    // GPU picture settings: name to (default, min, max).
    val PICTURE = linkedMapOf(
        "sharpen" to Triple(0f, 0f, 3f),
        "contrast" to Triple(1f, 0.5f, 2f),
        "brightness" to Triple(0f, -0.4f, 0.4f),
        "saturation" to Triple(1f, 0f, 2f),
        "warmth" to Triple(0f, -1f, 1f),
        "gamma" to Triple(1f, 0.5f, 2f),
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
            for (k in next.keys().asSequence().toList()) if (k !in setOf("rotation", "mirror", "camera")) next.remove(k)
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
    val fps get() = cfg.optInt("fps", NetCam.FPS)
    val bitrate get() = (cfg.optDouble("bitrate", NetCam.BITRATE / 1e6) * 1e6).toInt()
    fun cameraId(cm: CameraManager): String {
        val ids = cm.cameraIdList
        return cfg.optString("camera").takeIf { it in ids }
            ?: ids.firstOrNull { cm.getCameraCharacteristics(it).get(CC.LENS_FACING) == CC.LENS_FACING_BACK } ?: ids.first()
    }

    /** Picture values for the shader, in PhoneCamDrawer.NAMES order. */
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
            else -> if (CR.CONTROL_AF_MODE_CONTINUOUS_VIDEO in af) b.set(CR.CONTROL_AF_MODE, CR.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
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
    }

    private fun pick(all: List<String>, name: String, avail: IntArray?): Int? =
        all.indexOf(name).takeIf { it >= 0 && avail?.contains(it) == true }

    /** The control page's API: GET /api/state, POST /api/set with a JSON object of changes. */
    fun http(method: String, path: String, body: String): Pair<String, ByteArray> {
        if (path == "/" || path.startsWith("/?")) {
            return "text/html; charset=utf-8" to NetCam.app.assets.open("control.html").use { it.readBytes() }
        }
        if (path == "/api/set" && method == "POST") NetCam.applySettings(JSONObject(body.ifBlank { "{}" }))
        if (path == "/api/set" || path == "/api/state") {
            return "application/json" to JSONObject().put("caps", NetCam.caps()).put("cfg", cfg).toString().toByteArray()
        }
        return "text/plain" to "Not found".toByteArray()
    }
}
