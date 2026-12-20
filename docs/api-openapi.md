# API: OpenAPI из zod-контрактов

Схемы API живут в `packages/contracts` (zod 4). OpenAPI строится из них, отдельных DTO-классов нет (UL-137).

## Как описать эндпоинт

- **Тело, query, path-параметры** валидирует глобальный `StandardSchemaValidationPipe` (`apps/api/src/app.setup.ts`), если схема передана в декоратор: `@Body({ schema })`, `@Query({ schema })`, `@Param(name, { schema })`. `@nestjs/swagger` 12 описывает их по той же схеме сам, отдельный декоратор не нужен.
- **Ответы** описываются через `@ApiZodResponse(status, description, Schema)` из `core/openapi/zod-decorators.ts`. Это обёртка над `@ApiResponse({ standardSchema })`: Nest сам вызывает `~standard.jsonSchema` у zod с target `openapi-3.0` (для ответов `output`).
- **Ошибка валидации** — `ValidationErrorResponse` из контрактов: `400` с `statusCode`, `code: 'validation.failed'`, `message` и `issues: [{ path, code, params?, message }]`; код каждой проблемы выводится из zod-проверки (`toValidationIssue` в контрактах), свой код у `refine` задаётся через `params: { code }`. Документируйте её у каждого роута со схемами: `@ApiZodResponse(400, '…', ValidationErrorResponse)`. Path-параметры тоже проверяйте схемой (`@Param({ schema: z.object({ channelId: z.uuid() }) })`), а не встроенными пайпами вроде `ParseUUIDPipe`: те отвечают другим телом, без `issues`.
- **Прочие ошибки** — `HttpErrorResponse`: тело Nest `{ statusCode, code, params?, message, error }`. Бросайте `apiError(404, 'workspace.not_found')` (`apps/api/src/core/errors/api-error.ts`): код берётся из каталога `ERROR_MESSAGES` в `packages/contracts/src/errors.ts`, новый код добавляется туда же. Ошибка без кода (голый `UnauthorizedException`, битый JSON, падение) получает общий код своего статуса в `ApiExceptionFilter`.
- **Язык (UL-452).** api пишет логи, исключения и `message` только по-английски; `message` — запасной текст. Пользователь видит текст по `code` из словаря `errors` в web на своём языке.
- **Имя схемы**: `.meta({ id: 'Name' })` выносит схему в `components.schemas` под этим именем, остальные схемы встраиваются в операцию. `id` должен быть уникальным во всём `z.globalRegistry`.
- **Пара токенов** — `TokenPairSchema` (`packages/contracts/src/auth/refresh.ts`), у роутов только для нативных приложений `NativeTokenPairSchema`. Новый вход отвечает одной из них, а не своим `z.object`: безымянную общую схему генераторы называют по первой по алфавиту операции, и модель в приложениях переименовывается (UL-586). Проверяет `src/openapi.spec.ts`. То же верно для ответов одинаковой формы, например `{ status }` у подтверждения email и сброса пароля: у каждого своё имя (UL-811).
- **Служебные роуты** скрываются через `@ApiExcludeController()` или `@ApiExcludeEndpoint()` (пример — `debug/realtime`).
- `operationId` — `<Контроллер без Controller>_<метод>`, например `Messages_list`. Из него Orval называет хуки (UL-138).

## Swagger UI и экспорт

- Swagger UI: `/api/docs`, JSON: `/api/docs-json`. Только при `NODE_ENV=development`, в test и production оба адреса отвечают 404.
- `pnpm openapi:export` из корня репозитория записывает `apps/api/dist/openapi.json`. Другой путь передаётся первым аргументом, относительно корня: `pnpm openapi:export ./openapi.json`.
- Экспорт строит документ из всего `AppModule`, тем же кодом, что и Swagger UI (`createOpenApiDocument`). Новый модуль попадает в файл сам, без списков.
- Окружение экспорта фиксировано (`apps/api/src/openapi-export.ts`): `NODE_ENV=production` и адреса базы и Redis, к которым ничего не подключается. PostgreSQL, Redis и `.env` не нужны, результат одинаковый на любой машине и в CI. Тест `src/openapi.spec.ts` проверяет, что два экспорта подряд дают одинаковый файл.

## Ограничения преобразования

Проверено на zod 4.6.7 с target `openapi-3.0`.

| Схема                               | Что получается                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `z.date()`                          | Ошибка `Date cannot be represented in JSON Schema`. В контрактах используем `z.iso.date()` / `z.iso.datetime()`: `type: string`, `format: date` / `date-time` и `pattern`. В `Date` строку превращает код, не контракт.             |
| `z.bigint()`                        | Ошибка `BigInt cannot be represented`. Большие целые передаются строкой (`MessageSeq`).                                                                                                                                             |
| `.transform()`                      | В запросе описывается вход (`io: input`), это нормально (`GetMessagesQuery.limit`). В ответе transform не представим: схемы ответов пишем без него.                                                                                 |
| `z.union([z.string(), z.number()])` | `anyOf`. Порядок веток и transform внутри веток OpenAPI не описывает.                                                                                                                                                               |
| `z.discriminatedUnion`              | `oneOf` без `discriminator`.                                                                                                                                                                                                        |
| `z.literal(400)`                    | `{ type: number, enum: [400] }` (`const` в OpenAPI 3.0 нет).                                                                                                                                                                        |
| `.optional()`                       | Поле есть в `properties`, но не в `required`. `null` отдельно разрешает `.nullable()` (`nullable: true`).                                                                                                                           |
| `z.object` в ответе                 | `additionalProperties: false`. Новое поле в ответе становится ломающим изменением для строгих клиентов и моков.                                                                                                                     |
| `.meta({ id })`, рекурсия           | Сам `z.toJSONSchema` даёт `$ref` на `#/definitions/...` или `#`, в OpenAPI такие ссылки никуда не ведут. Поэтому сами его не вызываем: конвертер Nest переносит такие схемы в `components.schemas` (тест `zod-decorators.spec.ts`). |

## Установка зависимостей

`@nestjs/swagger` подтягивает `swagger-ui-dist`, а тот — `@scarf/scarf` с install-скриптом (телеметрия). pnpm в этом репозитории прерывает установку при незадекларированном скрипте (`ERR_PNPM_IGNORED_BUILDS`), поэтому `'@scarf/scarf': false` в `allowBuilds` явно его отключает. Для Swagger UI и экспорта скрипт не нужен.

## Минимальная версия нативных приложений (UL-493)

- Приложение шлёт с каждым запросом `X-Client: ios|android` и `X-App-Version: 1.4.0` (`major.minor.patch`, без ведущих нулей). Без `X-Client` запрос считается веб-запросом и не проверяется. Заголовок читает одна функция, `clientPlatform` в `apps/api/src/core/client/client-platform.ts`; её же использует выдача refresh-токена в теле (UL-492, раздел ниже). Другое значение `X-Client` или кривая версия — `400` с кодом `app.client_invalid` / `app.version_invalid`, а не «это веб».
- Минимум задают `MOBILE_MIN_VERSION_IOS` / `MOBILE_MIN_VERSION_ANDROID` (пусто — `0.0.0`, без минимума), страницы в сторах — `MOBILE_STORE_URL_IOS` / `MOBILE_STORE_URL_ANDROID`. Версии сравниваются по числам: `1.10.0` выше `1.9.0`.
- Глобальный `AppVersionGuard` (`apps/api/src/modules/mobile`) отвечает старому приложению `426` с телом `AppUpdateRequiredResponse`: `code: 'app.update_required'`, `platform`, `minVersion`, `storeUrl`. Guard стоит раньше auth-guard'а (`MobileModule` подключён до `AuthModule`), поэтому старое приложение без токена получает `426`, а не `401`; порядок проверяет `test/app-version.e2e-spec.ts`.
- Без проверки отвечают `@AnyAppVersion()`-роуты: `/api/health*` и `GET /api/config/mobile`, из которого приложение и узнаёт минимум.
- **Заголовка `Upgrade` нет, это решение.** RFC 9110 §15.5.22 требует от ответа `426` заголовок `Upgrade` с протоколом, на который надо перейти. Здесь переходить не на что, нужно обновить само приложение, поэтому `426` используется не по прямому назначению и `Upgrade` не отправляется: выдуманное значение могло бы сбить прокси или HTTP-клиент, который понимает `Upgrade` буквально. Клиенты обязаны опираться на `code`, а не на статус или заголовки.
- В OpenAPI `426` не перечислен у каждой операции: иначе каждый хук веба получил бы тип ошибки, которую веб никогда не видит. Схема `AppUpdateRequiredResponse` добавлена в `components.schemas` (`SHARED_SCHEMAS` в `core/openapi/swagger.setup.ts`), так что у Swift- и Kotlin-клиентов есть её тип. Разбирают её в одном месте, в middleware клиента, по `code`.

## Refresh-токен нативных приложений (UL-492)

Подробности и отвергнутые варианты — в [ADR-0008](adr/0008-native-refresh-tokens.md).

- С `X-Client: ios|android` входы по паролю, второму фактору и ссылке из письма возвращают `refreshToken` в теле и не ставят cookie. Веб без изменений: токен только в httpOnly cookie, в теле лишь `accessToken`.
- `POST /api/auth/refresh` и `POST /api/auth/logout` нативный клиент вызывает с телом `{ "refreshToken": "…" }`. Тело в OpenAPI обязательное (поля опциональны), чтобы нативные клиенты не слали `null`; сервер принимает запрос и без тела, так делает веб. Ответ refresh нативному клиенту — `{ accessToken, refreshToken }`. Каждый refresh заменяет токен; хранить нужно только последний.
- Канал (cookie или тело) записан в сессии (`sessions.client`). Это правило только для refresh: токен веб-сессии в теле и нативный токен в cookie дают `401`, сессия при этом не отзывается. Logout завершает сессию любым её токеном по любому каналу (нового токена он не выдаёт), так что веб-токен в нативном logout даёт `200` и отзывает веб-сессию.
- Повторное использование заменённого токена отзывает сессию. Исключение — нативная сессия: токен, заменённый последней ротацией, принимается ещё один раз в течение `REFRESH_RETRY_GRACE_SECONDS` (30 с) от ротации, если ответ на refresh потерялся; второй повтор с ним — повторное использование.
