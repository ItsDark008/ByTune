import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.bytune.auth"
    compileSdk = 36

    defaultConfig {
        minSdk = 26
        // The return address of the Google sign-in: the Android client id, reversed. Without one (a build
        // that has no Google keys) nothing can call it, and the activity stays unreachable.
        val clientId = System.getenv("BYTUNE_GOOGLE_ANDROID_CLIENT_ID").orEmpty().trim()
        manifestPlaceholders["bytuneOauthScheme"] =
            if (clientId.isEmpty()) "bytune-oauth-unset" else clientId.split(".").reversed().joinToString(".")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.browser:browser:1.8.0")
    implementation(project(":tauri-android"))
}
