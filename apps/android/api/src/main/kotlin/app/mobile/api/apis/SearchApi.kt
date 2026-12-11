package app.mobile.api.apis

import app.mobile.api.infrastructure.CollectionFormats.*
import retrofit2.http.*
import retrofit2.Response
import okhttp3.RequestBody
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

import app.mobile.api.models.AuthRequestEmailLink400Response
import app.mobile.api.models.AuthRequestEmailLink503Response
import app.mobile.api.models.SearchMessages200Response

interface SearchApi {
    /**
     * GET api/workspaces/{slug}/search/messages
     * Search messages
     * 
     * Responses:
     *  - 200: Messages of the channels the caller may read, best match first
     *  - 400: The workspace slug or the query failed its contract
     *  - 401: Authentication required
     *  - 404: Workspace not found
     *
     * @param slug 
     * @param q 
     * @param cursor  (optional)
     * @param limit  (optional)
     * @return [SearchMessages200Response]
     */
    @GET("api/workspaces/{slug}/search/messages")
    suspend fun searchMessages(@Path("slug") slug: kotlin.String, @Query("q") q: kotlin.String, @Query("cursor") cursor: kotlin.String? = null, @Query("limit") limit: kotlin.String? = null): SearchMessages200Response

}
