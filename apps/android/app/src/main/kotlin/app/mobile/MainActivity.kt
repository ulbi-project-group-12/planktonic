package app.mobile

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.mobile.auth.AppLinks
import app.mobile.ui.AppRoot
import app.mobile.ui.AppViewModel
import app.mobile.ui.theme.AppTheme
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

/** The single activity: theme, then the root gate (configuration, minimum version, home). */
@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    private val viewModel: AppViewModel by viewModels()

    @Inject
    lateinit var appLinks: AppLinks

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A recreated activity (rotation, process restore) gets the same intent again: its link was
        // already handled, and its token may be spent.
        if (savedInstanceState == null) offerLink(intent)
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

    /** singleTask: a link opened while the app runs arrives here (UL-513). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        offerLink(intent)
    }

    private fun offerLink(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        // Reopened from Recents, the system hands back the original link, whose token is spent.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        appLinks.offer(intent.dataString)
    }
}
