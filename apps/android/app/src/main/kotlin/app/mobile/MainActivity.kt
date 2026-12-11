package app.mobile

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.mobile.ui.AppRoot
import app.mobile.ui.AppViewModel
import app.mobile.ui.theme.AppTheme
import app.mobile.push.PendingPushOpen
import app.mobile.push.PushExtras
import app.mobile.workspace.InviteLink
import app.mobile.workspace.PendingInvite
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

/** The single activity: theme, then the root gate (configuration, minimum version, home). */
@AndroidEntryPoint
class MainActivity : ComponentActivity() {
    private val viewModel: AppViewModel by viewModels()

    @Inject
    lateinit var pendingInvite: PendingInvite

    @Inject
    lateinit var pendingPushOpen: PendingPushOpen

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A recreated activity (rotation) gets the same intent again: the invitation was taken then.
        if (savedInstanceState == null) {
            takeInvite(intent)
            takePushOpen(intent)
        }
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

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeInvite(intent)
        takePushOpen(intent)
    }

    /** A tapped message notification (UL-520): its conversation opens once the chats are shown. */
    private fun takePushOpen(intent: Intent?) {
        // Reopened from Recents, the task's first intent comes again: that tap was handled.
        if (intent == null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val extras = intent.extras ?: return
        PushExtras.target { key -> extras.getString(key) }?.let(pendingPushOpen::set)
        PushExtras.KEYS.forEach(intent::removeExtra)
    }

    /**
     * An invitation link (`/invite/<token>`, UL-515). The verified App Link filter for the product
     * domain is UL-494's; whichever link reaches the app, the token waits in [PendingInvite] until the
     * user is signed in, and is never logged.
     */
    private fun takeInvite(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        InviteLink.token(intent.dataString ?: return)?.let(pendingInvite::set)
    }
}
