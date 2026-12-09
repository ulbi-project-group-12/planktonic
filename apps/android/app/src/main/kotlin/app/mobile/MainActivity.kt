package app.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.ui.res.stringResource

/** Entry point. The screens arrive with UL-510 (app skeleton); this module only proves the toolchain builds. */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            MaterialTheme {
                // The label comes from the build (packages/config/product.ts), never a literal.
                Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineLarge)
            }
        }
    }
}
