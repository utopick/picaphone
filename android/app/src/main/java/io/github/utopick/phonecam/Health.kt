package io.github.utopick.phonecam

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import org.json.JSONObject

/** The phone's battery, heat, Wi-Fi and stream numbers, for the control page and the desktop app (GET /api/status). */
object Health {
    private val THERMAL = listOf("none", "light", "moderate", "severe", "critical", "emergency", "shutdown")

    // Android says microamps, but Samsung and some others report milliamps.
    // shortcut: guesses the unit from the size, so a phone drawing under 20 mA in µA would read 1000× too high.
    private fun currentMa(ctx: Context): Int {
        val raw = ctx.getSystemService(BatteryManager::class.java).getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)
        return if (kotlin.math.abs(raw) > 20_000) raw / 1000 else raw
    }

    fun json(ctx: Context): JSONObject {
        val o = JSONObject()
        ctx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))?.let { b ->
            val level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
            val status = b.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            o.put("battery", JSONObject()
                .put("percent", if (level >= 0) level * 100 / scale else JSONObject.NULL)
                .put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)
                .put("plugged", when (b.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)) {
                    BatteryManager.BATTERY_PLUGGED_AC -> "charger"
                    BatteryManager.BATTERY_PLUGGED_USB -> "usb"
                    BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
                    0 -> "unplugged"
                    else -> "other"
                })
                .put("temperature", b.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) / 10.0) // °C
                .put("voltage", b.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0) / 1000.0) // V
                // Positive while charging, negative while draining, on most phones.
                .put("currentMa", currentMa(ctx)))
        }
        if (Build.VERSION.SDK_INT >= 29) {
            o.put("thermal", THERMAL.getOrElse(ctx.getSystemService(PowerManager::class.java).currentThermalStatus) { "unknown" })
        }
        @Suppress("DEPRECATION")
        ctx.applicationContext.getSystemService(WifiManager::class.java).connectionInfo?.let { w ->
            o.put("wifi", JSONObject()
                .put("rssi", w.rssi) // dBm
                .put("signal", WifiManager.calculateSignalLevel(w.rssi, 5)) // 0 to 4 bars
                .put("linkMbps", w.linkSpeed)
                .put("frequencyMhz", w.frequency))
        }
        o.put("stream", JSONObject()
            .put("running", NetCam.running)
            .put("viewers", NetCam.viewers)
            .put("fps", Math.round(NetCam.outFps * 10) / 10.0)
            .put("kbps", NetCam.outKbps.toInt())
            .put("seconds", if (NetCam.running) (SystemClock.elapsedRealtime() - NetCam.startedAt) / 1000 else 0))
        return o
    }
}
