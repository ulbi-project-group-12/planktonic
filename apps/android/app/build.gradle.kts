// :app module. AGP 9 has built-in Kotlin: do not apply org.jetbrains.kotlin.android.
plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// The product name and slug come from packages/config/product.ts (name-guard, D-35), so this file
// never spells the name and a rename stays a one-file change. Read through a provider so the
// configuration cache is invalidated when the file changes.
val productSource: String =
    providers.fileContents(rootProject.layout.projectDirectory.file("../../packages/config/product.ts"))
        .asText.get()

fun productConst(name: String): String =
    Regex("""^export const $name = '([^']+)';$""", RegexOption.MULTILINE)
        .find(productSource)?.groupValues?.get(1)
        ?: error("cannot read $name from packages/config/product.ts")

val productDisplayName = productConst("PRODUCT_DISPLAY_NAME")
// An application id segment may not contain a hyphen.
val productIdSegment = productConst("PRODUCT_SLUG").replace('-', '_')

android {
    namespace = "app.mobile"
    // Compose UI 1.13 requires compileSdk 37.1.
    compileSdk { version = release(37) { minorApiLevel = 1 } }

    defaultConfig {
        applicationId = "app.$productIdSegment"
        minSdk { version = release(26) }
        targetSdk { version = release(36) }
        versionCode = 1
        versionName = "0.1.0"
        resValue("string", "app_name", productDisplayName)
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        resValues = true
    }

    lint {
        // NewApi keeps minSdk honest; other issues stay warnings.
        error += "NewApi"
        abortOnError = true
    }
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.activity.compose)
}
