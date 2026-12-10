package app.mobile.data.local

import androidx.room.Database
import androidx.room.RoomDatabase

/**
 * The local store and the screens' source of truth (offline-first, UL-510): screens observe Room,
 * repositories write the network's answers into it. Each schema version is exported to
 * app/schemas; a change to an entity needs a new version and a migration.
 */
@Database(entities = [MobileConfigEntity::class], version = 1, exportSchema = true)
abstract class AppDatabase : RoomDatabase() {
    abstract fun mobileConfigDao(): MobileConfigDao
}
