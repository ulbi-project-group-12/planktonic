package app.mobile.ui.feed

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import app.mobile.R
import app.mobile.chats.MESSAGE_BODY_MAX_LENGTH
import app.mobile.data.local.MessageStatus
import app.mobile.realtime.ConnectionState
import app.mobile.ui.realtime.ConnectionBanner
import app.mobile.ui.markdown.Markdown
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** What the feed shows; [items] is oldest first, null while loading for the first time. */
data class FeedUi(
    val items: List<FeedItem>?,
    val hasMoreBefore: Boolean = false,
    val loadingOlder: Boolean = false,
    val refreshing: Boolean = false,
    val syncFailed: Boolean = false,
    val connection: ConnectionState = ConnectionState.CONNECTED,
)

/** The feed of [channelId] wired to its [FeedViewModel]. */
@Composable
fun ChannelFeedRoute(channelId: String) {
    val viewModel: FeedViewModel = viewModel(key = "feed:$channelId")
    LaunchedEffect(channelId) { viewModel.open(channelId) }
    // Back in the foreground: read what arrived meanwhile. The first start is the open above.
    var started by remember { mutableStateOf(false) }
    LifecycleStartEffect(viewModel) {
        if (started) viewModel.refresh() else started = true
        onStopOrDispose { }
    }
    val items by viewModel.items.collectAsStateWithLifecycle()
    val hasMore by viewModel.hasMoreBefore.collectAsStateWithLifecycle()
    val loadingOlder by viewModel.loadingOlder.collectAsStateWithLifecycle()
    val refreshing by viewModel.refreshing.collectAsStateWithLifecycle()
    val syncFailed by viewModel.syncFailed.collectAsStateWithLifecycle()
    val connection by viewModel.connection.collectAsStateWithLifecycle()
    ChannelFeed(
        FeedUi(items, hasMore, loadingOlder, refreshing, syncFailed, connection),
        onLoadOlder = viewModel::loadOlder,
        onRefresh = viewModel::refresh,
        onSend = viewModel::send,
        onRetry = viewModel::retry,
    )
}

@Composable
fun ChannelFeed(
    state: FeedUi,
    onLoadOlder: () -> Unit,
    onRefresh: () -> Unit,
    onSend: (String) -> Boolean,
    onRetry: (FeedItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize()) {
        ConnectionBanner(state.connection)
        if (state.syncFailed) {
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    stringResource(R.string.feed_sync_failed),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = onRefresh, enabled = !state.refreshing) { Text(stringResource(R.string.action_retry)) }
            }
        }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            val items = state.items
            when {
                items == null -> CircularProgressIndicator(Modifier.align(Alignment.Center))
                items.isEmpty() && !state.hasMoreBefore -> Text(
                    stringResource(R.string.feed_empty),
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                )
                else -> MessageList(items, state, onLoadOlder, onRetry)
            }
        }
        Composer(onSend)
    }
}

@Composable
private fun MessageList(items: List<FeedItem>, state: FeedUi, onLoadOlder: () -> Unit, onRetry: (FeedItem) -> Unit) {
    // Newest at the bottom: the list is reversed, so it opens at the end and grows upward.
    val newestFirst = remember(items) { items.asReversed() }
    LazyColumn(
        state = rememberLazyListState(),
        reverseLayout = true,
        contentPadding = PaddingValues(vertical = 8.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        items(newestFirst, key = { it.key }) { item -> MessageView(item, onRetry) }
        if (state.hasMoreBefore || state.loadingOlder) {
            item(key = "older") {
                // Reaching the top asks for the page above; again after each page while it shows.
                LaunchedEffect(items.size) { onLoadOlder() }
                Box(Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
            }
        }
    }
}

@Composable
private fun MessageView(item: FeedItem, onRetry: (FeedItem) -> Unit) {
    val failed = item.status == MessageStatus.FAILED
    Column(
        Modifier
            .fillMaxWidth()
            .then(if (failed) Modifier.clickable(role = Role.Button) { onRetry(item) } else Modifier)
            .padding(horizontal = 16.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                item.authorName ?: stringResource(R.string.feed_unknown_author),
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text(time(item.createdAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (item.edited && !item.deleted) {
                Text(stringResource(R.string.feed_edited), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (item.deleted) {
            Text(
                stringResource(if (item.deletedByModerator) R.string.feed_deleted_by_moderator else R.string.feed_deleted),
                style = MaterialTheme.typography.bodyMedium,
                fontStyle = FontStyle.Italic,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            Markdown(item.body)
        }
        when (item.status) {
            MessageStatus.PENDING -> Text(
                stringResource(R.string.feed_sending),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            MessageStatus.FAILED -> Text(
                stringResource(R.string.feed_failed),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.error,
            )
            MessageStatus.SENT -> Unit
        }
    }
}

@Composable
private fun Composer(onSend: (String) -> Boolean) {
    var text by rememberSaveable { mutableStateOf("") }
    val canSend = FeedViewModel.canSend(text)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it },
            placeholder = { Text(stringResource(R.string.feed_composer_hint)) },
            supportingText = if (text.length > MESSAGE_BODY_MAX_LENGTH - COUNTER_FROM) {
                { Text("${text.length} / $MESSAGE_BODY_MAX_LENGTH") }
            } else {
                null
            },
            isError = text.length > MESSAGE_BODY_MAX_LENGTH,
            maxLines = 6,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            modifier = Modifier.weight(1f),
        )
        IconButton(onClick = { if (onSend(text)) text = "" }, enabled = canSend) {
            Icon(painterResource(R.drawable.ic_send), contentDescription = stringResource(R.string.feed_send))
        }
    }
}

/** The counter shows in the last 200 characters before the limit. */
private const val COUNTER_FROM = 200

private fun time(epochMillis: Long): String {
    val zone = ZoneId.systemDefault()
    val instant = Instant.ofEpochMilli(epochMillis)
    val today = LocalDate.now(zone) == instant.atZone(zone).toLocalDate()
    val formatter = if (today) DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT) else DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT)
    return formatter.withZone(zone).format(instant)
}
