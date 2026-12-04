# UL-160 GitHub OAuth — состояние исполнения (для продолжения агентом)

Ветка: `feat/UL-160-vkhod-cherez-github`. План — в сводке сессии (MESSAGE 90 оригинального треда) и тикете UL-160.

## Сделано и закоммичено (Tasks 1–6, API полностью готов)
1. Контракты `packages/contracts/src/auth/github.ts` (+ ошибки в errors.ts).
2. Миграция `external_accounts` + `20261204123000_external_accounts_login_required` (provider_login NOT NULL).
3. `github.secrets.ts` (state/nonce/PKCE/tickets, nonce-cookie SameSite=Lax Path=/api/auth), `github.store.ts` (Redis, GETDEL single-use), `github.connection.ts` (lazy redis, fail-closed 503).
4. `github.client.ts` (authorizeUrl с S256, exchangeCode, fetchUser, fetchEmails; User-Agent обязателен для api.github.com) + env `GITHUB_OAUTH_CLIENT_ID/SECRET` (пара optional, refine в env.ts).
5. `github.service.ts` — ядро: матрица идентичности, link-mode с confirm-ticket, rate limits `GITHUB_OAUTH_LIMITS` (start 20/15мин, complete 30/15мин per IP). 55 unit-тестов.
6. `github.controller.ts` + `linked-accounts.controller.ts` wired в AuthModule; e2e `test/auth/github.e2e-spec.ts` — 8/8 зелёные (state substitution, unverified email, full circle).

Роуты: GET /api/auth/github?next= (302→github), GET /api/auth/github/callback (302→`{appUrl}/login/github#ticket=…` или `#error=…`), POST /api/auth/github/complete {ticket}→{accessToken,next?}+refresh-cookie, POST /api/auth/github/link (authed)→{authorizeUrl}+nonce-cookie, POST /api/auth/github/link/complete, GET /api/auth/linked-accounts, DELETE /api/auth/linked-accounts/github. Link-mode errors редиректят на `/settings/linked-accounts#error=…`.

## Сделано дополнительно (вторая сессия)
7. Кнопка GitHub на login+register (plain `<a href>`, routes.githubSignIn); orval-клиент сгенерирован.
8. Страница /login/github — 10 тестов; destinationAfterSignIn переехал в shared/lib.
9. Настройки /settings/linked-accounts — 5 тестов; github-mark как inline SVG (lucide v1 убрал brand-иконки); login едет во фрагменте link-редиректа для диалога «привязать @login?»; пункт в user-menu.
10. e2e/tests/github-oauth.spec.ts — smoke (4 теста); check:all запущен.

Осталось только: дождаться check:all, push, PR (текст ниже), ревью с BE-саблидом.

## PR: черновик ответов на вопросы тикета
1. state+nonce-cookie — от login CSRF (поток атакующего в браузере жертвы не завершится: cookie не совпадёт с записью state); PKCE — от перехвата/переиспользования кода (украденный code без verifier не обменять). Server-side PKCE не закрывает подмену потока, cookie не защищает обмен кода — нужны оба.
2. Неподтверждённый локальный email = pre-hijacking: авто-связывание отдало бы аккаунт владельцу чужого GitHub. Владелец сначала доказывает почту через email-link (UL-458), потом связывает.
3. Отвязка без пароля не запирает: привязка возможна только с verified email, а с ним всегда работает вход по email-link. UI-копия в confirm-диалоге это объясняет.

## Коммиты ветки (10)
contracts / migration+NOT NULL / secrets+store / client+env / service / routes+e2e / buttons / landing page / settings screen / playwright smoke

## Готchas (дополнение)
- lucide-react v1 НЕТ иконки Github — inline SVG github-mark.tsx.
- `pnpm typegen` (next typegen) нужен вебу перед tsc, иначе PageProps ошибки.
- window.location нельзя подменять целиком в тестах — jsdom location.assign только логирует.
- pre-commit prettier: правки python-скриптами после — перепроверять prettier --check.

## Статус на конец сессии 2 (check:all в прогоне)
- Все 10 задач реализованы и закоммичены (13 коммитов в ветке).
- api: 765/765 тестов зелёные; исправлены openapi-цензус (7 роутов), @RequireAccess на 4 authed-роутах,
  override GithubOAuthRepository в 4 e2e-харнессах + 3 openapi-спеках, TS strict в github.e2e.
- web: добавлены errors.api тексты для 9 github-кодов (en+ru), stories для linked-accounts,
  size="body" вместо body-m, тесты логина обновлены (stub→link).
- ФЛАКИ: channel-view.test.tsx «shows the channel name…» падает под нагрузкой полного сьюта,
  в изоляции 42/42 зелёные. НЕ связано с UL-160 — пре-existing flake, сообщить команде.
- Финальный check:all запущен в фоне (/tmp/checkfinal3.log). Если зелёный: push + PR.
- PR: ответы на 3 вопроса выше + отметка «ИИ — агент» + ревью prisma/security с BE-саблидом.
- Dead-Redis callback проверен: takeState ловит ошибку → null → 302 #error (не 500). ✔

## Ревью-фиксы (2026-12-04, вторая итерация)

Все 19 тредов ревью закрыты коммитом `463ae2b` (запушен):
login CSRF через browser-bound tickets, per-state nonce cookies, rollback
транзакции upsertLink (+integration test), tombstone при отвязке, redirect-стиль
ошибок start/finish, canonical host, APP_PUBLIC_URL обязателен в prod,
redaction invite в логах, копии без гарантий, accepted:false уводит на логин,
microcopy про terms на регистрации. Ответы на все треды оставлены в PR #136.
Открыто: интерстишл согласия с условиями в OAuth-ветке — продуктовое решение,
кандидат на отдельный тикет. Полный check:all после ревью-фиксов не прогонялся —
изменённые области проверены точечно (217 unit api, 9/9 e2e, 4/4 integration,
typecheck обоих приложений чистый).
