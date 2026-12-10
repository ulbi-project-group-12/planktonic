package app.mobile

import android.app.Application
import androidx.hilt.work.HiltWorkerFactory
import androidx.work.Configuration
import app.mobile.realtime.RealtimeService
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

/**
 * WorkManager is set up here rather than by its startup initializer (removed in the manifest), so
 * that workers get their dependencies from Hilt (the send queue, UL-517). The realtime connection
 * (UL-518) starts with the process and follows it to the foreground and back.
 */
@HiltAndroidApp
class MobileApplication : Application(), Configuration.Provider {
    @Inject
    lateinit var workerFactory: HiltWorkerFactory

    @Inject
    lateinit var realtime: RealtimeService

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder().setWorkerFactory(workerFactory).build()

    override fun onCreate() {
        super.onCreate()
        realtime.start()
    }
}
