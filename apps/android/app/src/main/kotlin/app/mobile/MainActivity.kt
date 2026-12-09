package app.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource

/** Entry point. The screens arrive with UL-510 (app skeleton); this module only proves the toolchain builds. */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // targetSdk 36: Android 16 always draws the app edge to edge, so the content keeps clear of
        // the system bars and the display cutout itself.
        enableEdgeToEdge()
        setContent {
            MaterialTheme {
                Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                    // The label comes from the build (packages/config/product.ts), never a literal.
                    Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineLarge)
                }
            }
        }
    }
}
