package app.mobile.auth

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import app.mobile.MainActivity
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

/**
 * Receives GitHub's redirect (`<scheme>:/oauth/github?…`, UL-514), hands it to [GitHubRedirects]
 * and brings the app's activity back over the Custom Tab, which closes it. Nothing is checked here:
 * GitHubSignIn accepts only the redirect of the flow it started.
 */
@AndroidEntryPoint
class GitHubRedirectActivity : ComponentActivity() {
    @Inject
    lateinit var redirects: GitHubRedirects

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Any other `<scheme>:` link must not bring the app forward and end a sign-in in progress.
        if (intent?.data?.path != REDIRECT_PATH) {
            finish()
            return
        }
        intent?.dataString?.let(redirects::deliver)
        startActivity(
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        )
        finish()
    }

    private companion object {
        const val REDIRECT_PATH = "/oauth/github"
    }
}
