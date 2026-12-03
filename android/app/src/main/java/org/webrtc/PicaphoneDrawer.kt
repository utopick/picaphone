package org.webrtc

import android.opengl.GLES20

/**
 * WebRTC's GlGenericDrawer (package-private, so this file lives in org.webrtc) with Picaphone's picture adjustments:
 * sharpening, contrast, brightness, saturation, warmth, gamma, tint, hue and vignette, all on the GPU. [values] returns them in that order.
 */
fun picaphoneDrawer(values: () -> FloatArray): RendererCommon.GlDrawer = PicaphoneDrawer(values)

// Kotlin won't let a public class extend the package-private GlGenericDrawer, hence the factory above.
private class PicaphoneDrawer(values: () -> FloatArray) : GlGenericDrawer(FRAGMENT, Callbacks(values)) {
    private class Callbacks(val values: () -> FloatArray) : GlGenericDrawer.ShaderCallbacks {
        private var loc = IntArray(0)
        private var texel = 0
        private var viewport = 0
        override fun onNewShader(shader: GlShader) {
            loc = NAMES.map { shader.getUniformLocation(it) }.toIntArray()
            texel = shader.getUniformLocation("texel")
            viewport = shader.getUniformLocation("viewport")
        }
        override fun onPrepareShader(shader: GlShader, texMatrix: FloatArray, frameWidth: Int, frameHeight: Int, viewportWidth: Int, viewportHeight: Int) {
            val v = values()
            for (i in loc.indices) GLES20.glUniform1f(loc[i], v[i])
            GLES20.glUniform2f(texel, 1f / frameWidth, 1f / frameHeight)
            GLES20.glUniform2f(viewport, viewportWidth.toFloat(), viewportHeight.toFloat())
        }
    }

    companion object {
        val NAMES = listOf("sharpen", "contrast", "brightness", "saturation", "warmth", "gamma", "tint", "hue", "vignette")
        private const val FRAGMENT = """
uniform float sharpen;
uniform float contrast;
uniform float brightness;
uniform float saturation;
uniform float warmth;
uniform float gamma;
uniform float tint;
uniform float hue;
uniform float vignette;
uniform vec2 texel;
uniform vec2 viewport;
void main() {
  vec3 c = sample(tc).rgb;
  vec3 blur = (sample(tc + vec2(texel.x, 0.0)).rgb + sample(tc - vec2(texel.x, 0.0)).rgb
             + sample(tc + vec2(0.0, texel.y)).rgb + sample(tc - vec2(0.0, texel.y)).rgb) * 0.25;
  c += (c - blur) * sharpen;
  c = (c - 0.5) * contrast + 0.5 + brightness;
  float l = dot(c, vec3(0.299, 0.587, 0.114));
  c = mix(vec3(l), c, saturation);
  c *= vec3(1.0 + 0.15 * warmth, 1.0, 1.0 - 0.15 * warmth);
  c *= vec3(1.0 + 0.1 * tint, 1.0 - 0.15 * tint, 1.0 + 0.1 * tint);
  if (hue != 0.0) { // turn the colour around the YIQ hue circle
    vec3 yiq = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312) * c;
    float a = radians(hue);
    yiq.yz = vec2(yiq.y * cos(a) - yiq.z * sin(a), yiq.y * sin(a) + yiq.z * cos(a));
    c = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703) * yiq;
  }
  c *= 1.0 - vignette * smoothstep(0.35, 0.8, distance(gl_FragCoord.xy / viewport, vec2(0.5)));
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / gamma));
  gl_FragColor = vec4(c, 1.0);
}
"""
    }
}
