package app.mobile.chats

import app.mobile.api.apis.MessagesApi
import app.mobile.api.apis.WorkspaceApi
import app.mobile.api.models.MessagesCreateRequest
import app.mobile.api.models.MessagesList200ResponseMessagesInner
import app.mobile.auth.SignOutHook
import app.mobile.data.Clock
import app.mobile.data.local.ChannelHistoryEntity
import app.mobile.data.local.CurrentUserDao
import app.mobile.data.local.MemberEntity
import app.mobile.data.local.MessageDao
import app.mobile.data.local.MessageEntity
import app.mobile.data.local.MessageStatus
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import retrofit2.HttpException
import java.io.IOException
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

/** What one pass over a channel's send queue ended with. */
enum class DrainResult {
    /** Nothing is left pending: every message was sent or refused for good. */
    Done,

    /** The network or the server failed: try again later, same clientMsgIds. */
    Retry,
}

sealed interface SendResult {
    data object Queued : SendResult

    /** Empty, or longer than [MESSAGE_BODY_MAX_LENGTH]. */
    data object Invalid : SendResult

    /** No signed-in user is stored, so there is no author to send as. */
    data object SignedOut : SendResult
}

/** MESSAGE_BODY_MAX_LENGTH in packages/contracts/src/message.ts. */
const val MESSAGE_BODY_MAX_LENGTH = 4000

/**
 * A channel's feed offline-first (UL-517): Room holds the messages and the screen observes them.
 *
 * - [refreshLatest] reads the newest page. It overlaps what is stored, or, when it does not reach
 *   it, replaces it, so the feed never has a gap. Older pages come with [loadOlder], upward.
 * - [send] writes the message to Room as PENDING with a fresh UUIDv7 clientMsgId and hands the
 *   channel to the send queue ([SendScheduler]). Only the server's answer marks it SENT: the
 *   server's copy, keyed by (author, clientMsgId) like the server's idempotency, replaces the local
 *   one in place. A failed message is sent again with the same clientMsgId ([retry]), so the server
 *   returns the stored message instead of creating a duplicate.
 */
@Singleton
class MessageRepository @Inject constructor(
    private val dao: MessageDao,
    private val messagesApi: MessagesApi,
    private val workspaceApi: WorkspaceApi,
    private val currentUserDao: CurrentUserDao,
    private val scheduler: SendScheduler,
    private val clock: Clock,
) : SignOutHook {
    fun observe(channelId: String): Flow<List<MessageEntity>> = dao.observe(channelId).distinctUntilChanged()

    fun observeHasMoreBefore(channelId: String): Flow<Boolean> =
        dao.observeHistory(channelId).map { it?.hasMoreBefore ?: false }.distinctUntilChanged()

    /** Member names by user id, for the authors of a workspace's feeds. */
    fun observeMemberNames(slug: String): Flow<Map<String, String>> =
        dao.observeMembers(slug).map { rows -> rows.associate { it.userId to it.name } }.distinctUntilChanged()

    suspend fun refreshMembers(slug: String) {
        val members = workspaceApi.workspaceListMembers(slug)
        dao.replaceMembers(slug, members.map { MemberEntity(slug, it.userId.toString(), it.name) })
    }

    /** Reads the newest page; throws when the request fails. */
    suspend fun refreshLatest(channelId: String) {
        val newestStored = dao.maxSeq(channelId)
        val page = messagesApi.messagesList(UUID.fromString(channelId))
        val rows = page.messages.map { it.toEntity() }
        val oldestOnPage = rows.firstOrNull()?.seq
        val reaches = newestStored == null || oldestOnPage == null || oldestOnPage <= newestStored + 1
        if (reaches && newestStored != null) {
            store(rows)
        } else {
            // First load, or a page that does not reach the stored messages: start from it.
            dao.replaceSent(channelId, rows)
            dao.upsertHistory(ChannelHistoryEntity(channelId, page.hasMore))
        }
    }

    /** Reads the page before the oldest stored message; throws when the request fails. */
    suspend fun loadOlder(channelId: String) {
        val oldest = dao.minSeq(channelId) ?: return refreshLatest(channelId)
        val page = messagesApi.messagesList(UUID.fromString(channelId), beforeSeq = oldest.toString())
        store(page.messages.map { it.toEntity() })
        dao.upsertHistory(ChannelHistoryEntity(channelId, page.hasMore))
    }

    suspend fun send(channelId: String, body: String): SendResult {
        if (body.isBlank() || body.length > MESSAGE_BODY_MAX_LENGTH) return SendResult.Invalid
        val author = currentUserDao.observe().first()?.id ?: return SendResult.SignedOut
        val now = clock.now()
        dao.upsert(
            listOf(
                MessageEntity(
                    authorId = author,
                    clientMsgId = Uuid7.generate(now).toString(),
                    channelId = channelId,
                    id = null,
                    seq = null,
                    body = body,
                    createdAt = now,
                    editedAt = null,
                    deleted = false,
                    deletedByModerator = false,
                    version = 1,
                    status = MessageStatus.PENDING,
                ),
            ),
        )
        scheduler.schedule(channelId)
        return SendResult.Queued
    }

    /** Sends a failed message again, with the clientMsgId it was first sent with. */
    suspend fun retry(authorId: String, clientMsgId: String) {
        val message = dao.find(authorId, clientMsgId) ?: return
        if (message.status != MessageStatus.FAILED) return
        dao.setStatus(authorId, clientMsgId, MessageStatus.PENDING)
        scheduler.schedule(message.channelId)
    }

    /**
     * One pass over the channel's queue, oldest first. A refusal (400/403/404/409) fails that message
     * for good and the pass goes on; a network error, a 401 the refresh did not cure, a 429 or a 5xx
     * stops the pass for a later retry, so the order of what is left stays.
     */
    suspend fun drain(channelId: String): DrainResult {
        for (message in dao.pending(channelId)) {
            try {
                val saved = messagesApi.messagesCreate(
                    UUID.fromString(channelId),
                    MessagesCreateRequest(message.body, UUID.fromString(message.clientMsgId)),
                )
                store(listOf(saved.toEntity()))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: HttpException) {
                if (error.code() in PERMANENT_FAILURES) {
                    dao.setStatus(message.authorId, message.clientMsgId, MessageStatus.FAILED)
                } else {
                    return DrainResult.Retry
                }
            } catch (_: IOException) {
                return DrainResult.Retry
            }
        }
        return DrainResult.Done
    }

    /**
     * A live `message:new`, `message:updated` or `message:deleted` (UL-518). Only a feed loaded here
     * takes it (another one reads fresh when opened). A message above a hole in the feed means
     * something was lost on the way: the feed catches up from below the hole.
     */
    suspend fun applyLive(message: MessagesList200ResponseMessagesInner) {
        val channelId = message.channelId.toString()
        if (dao.history(channelId) == null) return
        val synced = syncedSeq(dao.seqs(channelId))
        store(listOf(message.toEntity()))
        if (synced != null && message.seq.toLong() > synced + 1) catchUp(channelId)
    }

    /**
     * The catch-up after a reconnect or a seq gap (`catchUp` in packages/contracts/src/feed-sync.ts):
     * the page after the end of the feed's gapless run; when more than a page was missed, the newest
     * page instead, and the confirmed messages below it go (a reset forgets the gap). Throws when a
     * request fails.
     */
    suspend fun catchUp(channelId: String) {
        val synced = syncedSeq(dao.seqs(channelId)) ?: return refreshLatest(channelId)
        val id = UUID.fromString(channelId)
        val page = messagesApi.messagesList(id, afterSeq = synced.toString())
        if (!page.hasMore) {
            store(page.messages.map { it.toEntity() })
            return
        }
        val latest = messagesApi.messagesList(id)
        val rows = latest.messages.map { it.toEntity() }
        // Live messages newer than the page stay: they arrived while the request ran.
        rows.mapNotNull { it.seq }.maxOrNull()?.let { top -> dao.clearSentUpTo(channelId, top) }
        store(rows)
        dao.upsertHistory(ChannelHistoryEntity(channelId, latest.hasMore))
    }

    /** Every feed loaded here catches up; one that fails does not stop the others. */
    suspend fun catchUpAll() {
        var failure: Exception? = null
        for (channelId in dao.loadedChannels()) {
            try {
                catchUp(channelId)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = failure ?: error
            }
        }
        failure?.let { throw it }
    }

    /** `channel:removed`: the user can no longer read these channels; their messages go. */
    suspend fun removeChannels(ids: List<String>) {
        ids.forEach { dao.deleteChannel(it) }
    }

    /**
     * Server copies into Room. The later copy wins unless it is older than the stored one
     * (`isStaleCopy` in feed-sync.ts): a lower version, or a delete undone.
     */
    private suspend fun store(rows: List<MessageEntity>) {
        val fresh = rows.filter { row ->
            val known = row.id?.let { dao.findById(it) } ?: dao.find(row.authorId, row.clientMsgId)
            known == null || known.status != MessageStatus.SENT || !isStaleCopy(known, row)
        }
        if (fresh.isNotEmpty()) dao.upsert(fresh)
    }

    suspend fun failPending(channelId: String) {
        dao.failPending(channelId)
    }

    /** Unsent messages go with the account: they were written as the user who signed out. */
    override suspend fun onSignOut() {
        scheduler.cancelAll()
        dao.clear()
    }

    companion object {
        /** `syncedSeq` in feed-sync.ts: the end of the gapless run from the lowest stored seq. */
        fun syncedSeq(seqs: List<Long>): Long? {
            val sorted = seqs.distinct().sorted()
            var end = sorted.firstOrNull() ?: return null
            for (seq in sorted.drop(1)) {
                if (seq != end + 1) break
                end = seq
            }
            return end
        }

        /** `isStaleCopy` in feed-sync.ts. */
        fun isStaleCopy(known: MessageEntity, incoming: MessageEntity): Boolean =
            (known.deleted && !incoming.deleted) || incoming.version < known.version

        private val PERMANENT_FAILURES = setOf(400, 403, 404, 409, 413, 422)

        private fun MessagesList200ResponseMessagesInner.toEntity() = MessageEntity(
            authorId = authorId.toString(),
            clientMsgId = clientMsgId.toString(),
            channelId = channelId.toString(),
            id = id.toString(),
            seq = seq.toLong(),
            body = body,
            createdAt = createdAt.toInstant().toEpochMilli(),
            editedAt = editedAt?.toInstant()?.toEpochMilli(),
            deleted = deletedAt != null,
            deletedByModerator = deletedByModerator,
            version = version,
            status = MessageStatus.SENT,
        )
    }
}
