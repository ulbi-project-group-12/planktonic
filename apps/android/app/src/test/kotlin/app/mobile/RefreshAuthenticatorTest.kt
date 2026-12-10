package app.mobile

import app.mobile.api.models.AuthRefresh200Response
import app.mobile.auth.BearerTokenInterceptor
import app.mobile.auth.RefreshAuthenticator
import app.mobile.auth.TokenRefresher
import app.mobile.auth.Tokens
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The bearer interceptor and the authenticator in a real OkHttp client. A network interceptor
 * answers instead of the server (it runs inside the retry loop, so the authenticator sees its 401s):
 * 401 unless the request carries the currently valid token. OkHttp opens a connection before any
 * network interceptor runs, so a loopback socket accepts it; nothing is ever read from or written to it.
 */
class RefreshAuthenticatorTest {
    private val listener = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    private val accepted: MutableList<Socket> = Collections.synchronizedList(mutableListOf())

    init {
        Thread {
            while (!listener.isClosed) {
                try {
                    accepted += listener.accept()
                } catch (_: IOException) {
                    // Closed after the test.
                }
            }
        }.apply { isDaemon = true }.start()
    }

    @After
    fun closeListener() {
        listener.close()
        accepted.toList().forEach(Socket::close)
    }

    private val url get() = "http://127.0.0.1:${listener.localPort}/api/auth/me"

    private val sentTokens: MutableList<String?> = Collections.synchronizedList(mutableListOf())

    @Volatile
    private var validToken = "a2"

    private val server = Interceptor { chain ->
        val token = chain.request().header("Authorization")?.removePrefix("Bearer ")
        sentTokens += token
        val ok = token == validToken
        Response.Builder()
            .request(chain.request())
            .protocol(Protocol.HTTP_1_1)
            .code(if (ok) 200 else 401)
            .message("")
            .body("{}".toResponseBody("application/json".toMediaType()))
            .build()
    }

    private fun client(store: MemoryTokenStore, api: FakeRefreshApi) =
        OkHttpClient.Builder()
            .addInterceptor(BearerTokenInterceptor(store))
            .authenticator(RefreshAuthenticator(TokenRefresher(store, api)))
            .addNetworkInterceptor(server)
            .build()

    private fun get(client: OkHttpClient, request: Request = Request.Builder().url(url).build()) =
        client.newCall(request).execute().use { it.code }

    @Test
    fun anExpiredTokenIsRefreshedOnceAndTheRequestRetried() {
        val store = MemoryTokenStore(Tokens("a1", "r1"))
        val api = FakeRefreshApi { AuthRefresh200Response("a2", "r2") }

        assertEquals(200, get(client(store, api)))
        assertEquals(listOf<String?>("a1", "a2"), sentTokens.toList())
        assertEquals(listOf<String?>("r1"), api.sent)
    }

    @Test
    fun concurrentRequestsWithTheExpiredTokenTriggerASingleRefresh() {
        val store = MemoryTokenStore(Tokens("a1", "r1"))
        val api = FakeRefreshApi {
            Thread.sleep(100) // keep the refresh in flight while the others get their 401
            AuthRefresh200Response("a2", "r2")
        }
        val client = client(store, api)
        val pool = Executors.newFixedThreadPool(4)
        val start = CountDownLatch(1)
        val codes = (1..4).map { pool.submit<Int> { start.await(); get(client) } }
        start.countDown()

        assertEquals(List(4) { 200 }, codes.map { it.get(10, TimeUnit.SECONDS) })
        assertEquals(listOf<String?>("r1"), api.sent)
        pool.shutdown()
    }

    @Test
    fun aRequestWithoutASessionIsNeverRefreshed() {
        val api = FakeRefreshApi { error("must not refresh") }

        assertEquals(401, get(client(MemoryTokenStore(), api)))
        assertEquals(emptyList<String?>(), api.sent)
    }

    @Test
    fun aRefreshThatDoesNotHelpIsNotRetriedAgain() {
        validToken = "never"
        val store = MemoryTokenStore(Tokens("a1", "r1"))
        val api = FakeRefreshApi { AuthRefresh200Response("a2", "r2") }

        assertEquals(401, get(client(store, api)))
        assertEquals(listOf<String?>("a1", "a2"), sentTokens.toList())
    }
}
