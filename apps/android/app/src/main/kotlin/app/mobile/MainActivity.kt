package app.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.mobile.ui.AppRoot
import app.mobile.ui.AppViewModel
import app.mobile.ui.theme.AppTheme
import dagger.hilt.android.AndroidEntryPoint

/** The single activity: theme, then the root gate (configuration, minimum version, home). */
@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    private val viewModel: AppViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // targetSdk 36 always draws edge to edge; the default bar styles follow the system's dark
        // mode, as AppTheme does, so the bar icons stay readable in both themes.
        enableEdgeToEdge()
        setContent {
            AppTheme {
                val state = viewModel.state.collectAsStateWithLifecycle()
                AppRoot(state.value)
            }
        }
    }
}
