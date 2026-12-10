package app.mobile

import app.mobile.chats.MESSAGE_BODY_MAX_LENGTH
import app.mobile.chats.MessageRepository
import app.mobile.data.Clock
import app.mobile.data.local.CurrentUserEntity
import app.mobile.data.local.MessageStatus
import app.mobile.ui.feed.FeedViewModel
import app.mobile.workspace.PendingInvite
import app.mobile.workspace.WorkspaceRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class FeedViewModelTest {
    private val workspaceApi = FakeWorkspaceApi().apply {
        list = { listOf(workspace("team")) }
        members = { listOf(member("Ada"), member("Me")) }
    }
    private val workspaces = WorkspaceRepository(FakeWorkspaceDao(), MemoryCurrentWorkspaceStore(), PendingInvite(), workspaceApi, FakeInviteApi())
    private val api = FakeMessagesApi(pageSize = 3)
    private val scheduler = FakeSendScheduler()
    private val users = FakeCurrentUserDao().apply {
        user.value = CurrentUserEntity(ME.toString(), "me@example.com", "Me", true, null, "UTC")
    }
    private val messages = MessageRepository(FakeMessageDao(), api, workspaceApi, users, scheduler, Clock { 1_765_000_000_000L })
    private val channel = CHANNEL.toString()

    @Before
    fun mainDispatcher() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @After
    fun resetMainDispatcher() = Dispatchers.resetMain()

    private suspend fun opened(): FeedViewModel {
        workspaces.refresh()
        return FeedViewModel(messages, workspaces, FakeRealtime()).also { it.open(channel) }
    }

    @Test
    fun openingShowsTheNewestPageWithAuthorNames() = runTest {
        api.seed(5)
        val viewModel = opened()
        backgroundScope.launch { viewModel.items.collect {} }
        advanceUntilIdle()

        val items = viewModel.items.value.orEmpty()
        assertEquals(listOf("m3", "m4", "m5"), items.map { it.body })
        assertEquals("Ada", items.first().authorName)
        assertTrue(viewModel.hasMoreBefore.value)
        assertFalse(viewModel.refreshing.value)
    }

    @Test
    fun scrollingUpLoadsTheOlderPage() = runTest {
        api.seed(5)
        val viewModel = opened()
        backgroundScope.launch { viewModel.items.collect {} }
        advanceUntilIdle()

        viewModel.loadOlder()
        advanceUntilIdle()

        assertEquals(listOf("m1", "m2", "m3", "m4", "m5"), viewModel.items.value?.map { it.body })
        assertFalse(viewModel.hasMoreBefore.value)
    }

    @Test
    fun aSentMessageShowsAtOnceAsSending() = runTest {
        val viewModel = opened()
        backgroundScope.launch { viewModel.items.collect {} }
        advanceUntilIdle()

        assertTrue(viewModel.send("hello **team**"))
        advanceUntilIdle()

        val item = viewModel.items.value.orEmpty().single()
        assertEquals("hello **team**", item.body)
        assertEquals(MessageStatus.PENDING, item.status)
        assertEquals("Me", item.authorName)
        assertEquals(listOf(channel), scheduler.scheduled)
    }

    @Test
    fun aMessageThatCannotBeSentStaysInTheComposer() = runTest {
        val viewModel = opened()

        assertFalse(viewModel.send("   "))
        assertFalse(viewModel.send("x".repeat(MESSAGE_BODY_MAX_LENGTH + 1)))
        assertTrue(scheduler.scheduled.isEmpty())
    }

    @Test
    fun aFailedReadSaysSoAndKeepsWhatIsStored() = runTest {
        api.seed(2)
        val viewModel = opened()
        backgroundScope.launch { viewModel.items.collect {} }
        advanceUntilIdle()

        api.listFailure = { IOException("offline") }
        viewModel.refresh()
        advanceUntilIdle()

        assertTrue(viewModel.syncFailed.value)
        assertEquals(listOf("m1", "m2"), viewModel.items.value?.map { it.body })
    }

    @Test
    fun aFailedMessageCanBeSentAgain() = runTest {
        val viewModel = opened()
        backgroundScope.launch { viewModel.items.collect {} }
        viewModel.send("hello")
        advanceUntilIdle()
        api.createFailure = { httpError(403) }
        messages.drain(channel)
        advanceUntilIdle()
        val failed = viewModel.items.value.orEmpty().single()
        assertEquals(MessageStatus.FAILED, failed.status)

        viewModel.retry(failed)
        advanceUntilIdle()

        assertEquals(MessageStatus.PENDING, viewModel.items.value.orEmpty().single().status)
    }
}
