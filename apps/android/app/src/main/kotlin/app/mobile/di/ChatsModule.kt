package app.mobile.di

import app.mobile.api.apis.ChannelsApi
import app.mobile.auth.SignOutHook
import app.mobile.chats.ConversationRepository
import app.mobile.data.local.AppDatabase
import app.mobile.data.local.ConversationDao
import dagger.Binds
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent
import dagger.multibindings.IntoSet
import retrofit2.Retrofit

@Module
@InstallIn(SingletonComponent::class)
object ChatsProvidersModule {
    @Provides
    fun conversationDao(database: AppDatabase): ConversationDao = database.conversationDao()

    @Provides
    fun channelsApi(retrofit: Retrofit): ChannelsApi = retrofit.create(ChannelsApi::class.java)
}

@Module
@InstallIn(SingletonComponent::class)
interface ChatsBindingsModule {
    @Binds
    @IntoSet
    fun conversationSignOut(repository: ConversationRepository): SignOutHook
}
