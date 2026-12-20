plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "dev.hearth.server"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.hearth.server"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = false
            // Sideload-friendly: signed with the debug key so `assembleRelease` gives an
            // installable APK. Replace with your own keystore before sharing publicly.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
    // Real org.json for JVM unit tests (the android.jar stub throws on every call).
    testImplementation("org.json:json:20240303")
}

// Prints the runtime classpath of the JVM unit-test sources. Used by
// scripts/android-cross-impl.mjs to launch TestServerMain so the JS SDK can be
// tested against the Kotlin server core without an emulator.
tasks.register("printTestClasspath") {
    dependsOn("compileDebugUnitTestKotlin", "processDebugUnitTestJavaRes")
    doLast {
        val cp = files(
            layout.buildDirectory.dir("tmp/kotlin-classes/debugUnitTest"),
            layout.buildDirectory.dir("tmp/kotlin-classes/debug"),
        ) + configurations.getByName("debugUnitTestRuntimeClasspath")
        println("TEST_CLASSPATH=" + cp.asPath)
    }
}
