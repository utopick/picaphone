plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.utopick.phonecam"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.utopick.phonecam"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    // The control panel script is shared with the desktop app.
    sourceSets["main"].assets.srcDirs("src/main/assets", "../../shared")
}

dependencies {
    implementation("io.getstream:stream-webrtc-android:1.3.10")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Play services' QR scanner: its own camera screen, no camera code or permission of ours.
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
}
