package app.mobile.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.mobile.R
import app.mobile.config.AppConfiguration
import app.mobile.config.AppEnvironment
import app.mobile.ui.theme.AppTheme
import app.mobile.version.AppVersion
import app.mobile.version.UpdateRequirement

/** The root: one screen per [AppState]. Feature screens hang off [HomeScreen] in later tickets. */
@Composable
fun AppRoot(state: AppState) {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        when (state) {
            AppState.Loading -> Unit
            is AppState.ConfigurationError -> ConfigurationErrorScreen(state.environment)
            is AppState.UpdateRequired -> UpdateRequiredScreen(state.requirement)
            is AppState.Ready -> HomeScreen(state.configuration, state.version)
        }
    }
}

@Composable
private fun CenteredColumn(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Image(painterResource(R.drawable.brand_mark), contentDescription = null, modifier = Modifier.size(96.dp))
        content()
    }
}

@Composable
fun HomeScreen(configuration: AppConfiguration.Ready, version: AppVersion) {
    CenteredColumn {
        // The label comes from the build (packages/config/product.ts), never a literal.
        Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineLarge)
        Text(
            stringResource(R.string.home_placeholder),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        // Dev and staging builds say so, so they are never mistaken for the store app.
        if (configuration.environment != AppEnvironment.PROD) {
            Surface(shape = CircleShape, color = MaterialTheme.colorScheme.primaryContainer) {
                Text(
                    environmentName(configuration.environment),
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                )
            }
            Text(
                stringResource(R.string.home_server, configuration.apiBaseUrl, version.toString()),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
fun UpdateRequiredScreen(requirement: UpdateRequirement) {
    val uriHandler = LocalUriHandler.current
    CenteredColumn {
        Text(stringResource(R.string.update_title), style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
        Text(
            stringResource(R.string.update_body, requirement.minVersion.toString()),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        val storeUrl = requirement.storeUrl
        if (storeUrl != null) {
            Button(onClick = { uriHandler.openUri(storeUrl) }) { Text(stringResource(R.string.update_action)) }
        } else {
            Text(
                stringResource(R.string.update_no_store),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
fun ConfigurationErrorScreen(environment: AppEnvironment) {
    CenteredColumn {
        Text(stringResource(R.string.config_error_title), style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
        Text(
            stringResource(R.string.config_error_body, environmentName(environment)),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun environmentName(environment: AppEnvironment): String = stringResource(
    when (environment) {
        AppEnvironment.DEV -> R.string.environment_dev
        AppEnvironment.STAGING -> R.string.environment_staging
        AppEnvironment.PROD -> R.string.environment_prod
    },
)
