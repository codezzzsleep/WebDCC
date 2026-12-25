import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}
// This is a generic build. Never read private-build files or embed connection credentials.
android {
    namespace = "com.webdcc.android"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.webdcc.android"
        minSdk = 26
        targetSdk = 35
        versionCode = 17
        versionName = "3.13.0"
        manifestPlaceholders["appLabel"] = "WebDCC"
        buildConfigField("boolean", "DEFAULT_DARK", "true")
        buildConfigField("String", "DEFAULT_LAUNCH_URL", "\"\"")
        buildConfigField("String", "DEFAULT_SESSION_ID", "\"\"")
        buildConfigField("String", "DEFAULT_PRESET_ID", "\"\"")
    }
    signingConfigs {
        getByName("debug") {
            providers.gradleProperty("webdcc.previewKeystore").orNull?.let { storeFile = file(it) }
        }
        create("localDevelopment") {
            providers.gradleProperty("webdcc.releaseKeystore").orNull?.let { storeFile = file(it) }
            storePassword = providers.gradleProperty("webdcc.releaseStorePassword").orNull
            keyAlias = providers.gradleProperty("webdcc.releaseKeyAlias").orNull
            keyPassword = providers.gradleProperty("webdcc.releaseKeyPassword").orNull
        }
    }
    buildTypes {
        debug {
            applicationIdSuffix = ".preview"
            versionNameSuffix = "-preview"
            manifestPlaceholders["appLabel"] = "WebDCC 预览"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName("localDevelopment").takeIf { it.storeFile?.isFile == true }
        }
        create("preview") {
            initWith(getByName("release"))
            applicationIdSuffix = ".preview"
            versionNameSuffix = "-preview"
            manifestPlaceholders["appLabel"] = "WebDCC 预览"
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += listOf("release")
        }
    }
    testOptions.unitTests.isIncludeAndroidResources = true
    sourceSets.getByName("test").resources.srcDir("../../shared/fixtures")
    buildFeatures { compose = true; buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
}
dependencies {
    implementation(project(":todo-android"))
    implementation(platform("androidx.compose:compose-bom:2025.04.01"))
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("io.coil-kt:coil-compose:2.7.0")
    implementation("org.commonmark:commonmark:0.24.0")
    implementation("org.commonmark:commonmark-ext-gfm-tables:0.24.0")
    implementation("org.commonmark:commonmark-ext-gfm-strikethrough:0.24.0")
    implementation("org.commonmark:commonmark-ext-task-list-items:0.24.0")
    implementation("ru.noties:jlatexmath-android:0.2.0")
    implementation("ru.noties:jlatexmath-android-font-greek:0.2.0")
    implementation("ru.noties:jlatexmath-android-font-cyrillic:0.2.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.16.1")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.json:json:20240303")
}

tasks.withType<org.gradle.api.tasks.testing.Test>().configureEach {
    systemProperty("robolectric.dependency.repo.url", "https://repo.maven.apache.org/maven2")
    System.getenv("ROBOLECTRIC_DEPENDENCY_DIR")?.let {
        systemProperty("robolectric.offline", "true")
        systemProperty("robolectric.dependency.dir", it)
    }
    val proxy = System.getenv("HTTPS_PROXY")?.let { runCatching { URI(it) }.getOrNull() }
    if (proxy?.host != null) {
        systemProperty("https.proxyHost", proxy.host)
        systemProperty("https.proxyPort", if (proxy.port > 0) proxy.port.toString() else "80")
        systemProperty("http.proxyHost", proxy.host)
        systemProperty("http.proxyPort", if (proxy.port > 0) proxy.port.toString() else "80")
    }
}
