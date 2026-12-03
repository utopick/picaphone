package org.webrtc

import android.opengl.GLES20

/**
 * WebRTC's GlGenericDrawer (package-private, so this file lives in org.webrtc) with PhoneCam's picture adjustments:
 * sharpening, contrast, brightness, saturation, warmth and gamma, all on the GPU. [values] returns them in that order.
 */
fun phoneCamDrawer(values: () -> FloatArray): RendererCommon.GlDrawer = PhoneCamDrawer(values)

// Kotlin won't let a public class extend the package-private GlGenericDrawer, hence the factory above.
private class PhoneCamDrawer(values: () -> FloatArray) : GlGenericDrawer(FRAGMENT, Callbacks(values)) {
    private class Callbacks(val values: () -> FloatArray) : GlGenericDrawer.ShaderCallbacks {
        private var loc = IntArray(0)
        private var texel = 0
        override fun onNewShader(shader: GlShader) {
            loc = NAMES.map { shader.getUniformLocation(it) }.toIntArray()
            texel = shader.getUniformLocation("texel")
        }
        override fun onPrepareShader(shader: GlShader, texMatrix: FloatArray, frameWidth: Int, frameHeight: Int, viewportWidth: Int, viewportHeight: Int) {
            val v = values()
            for (i in loc.indices) GLES20.glUniform1f(loc[i], v[i])
            GLES20.glUniform2f(texel, 1f / frameWidth, 1f / frameHeight)
        }
    }

    companion object {
        val NAMES = listOf("sharpen", "contrast", "brightness", "saturation", "warmth", "gamma")
        private const val FRAGMENT = """
uniform float sharpen;
uniform float contrast;
uniform float brightness;
uniform float saturation;
uniform float warmth;
uniform float gamma;
uniform vec2 texel;
void main() {
  vec3 c = sample(tc).rgb;
  vec3 blur = (sample(tc + vec2(texel.x, 0.0)).rgb + sample(tc - vec2(texel.x, 0.0)).rgb
             + sample(tc + vec2(0.0, texel.y)).rgb + sample(tc - vec2(0.0, texel.y)).rgb) * 0.25;
  c += (c - blur) * sharpen;
  c = (c - 0.5) * contrast + 0.5 + brightness;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, saturation);
  c *= vec3(1.0 + 0.15 * warmth, 1.0, 1.0 - 0.15 * warmth);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / gamma));
  gl_FragColor = vec4(c, 1.0);
}
"""
    }
}
