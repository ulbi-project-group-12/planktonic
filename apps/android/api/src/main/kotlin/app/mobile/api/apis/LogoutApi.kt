package app.mobile.api.apis

import app.mobile.api.infrastructure.CollectionFormats.*
import retrofit2.http.*
import retrofit2.Response
import okhttp3.RequestBody
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

import app.mobile.api.models.AuthLogoutRequest
import app.mobile.api.models.AuthRequestEmailLink400Response
import app.mobile.api.models.AuthRequestEmailLink503Response

interface LogoutApi {
    /**
     * POST api/auth/logout
     * End the current device session
     * 
     * Responses:
     *  - 200: Signed out
     *  - 400: Invalid logout body
     *  - 503: Logout is unavailable
     *
     * @param authLogoutRequest Native apps only (&#x60;X-Client: ios|android&#x60;): the refresh token of the session to end. The web sends no body. (optional)
     * @return [kotlin.Any]
     */
    @POST("api/auth/logout")
    suspend fun authLogout(@Body authLogoutRequest: AuthLogoutRequest? = null): kotlin.Any

}
