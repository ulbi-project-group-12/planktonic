import Foundation
import Testing

@testable import AppCore

private let listBody = #"[{"id":"0190f5c4-0000-7000-8000-000000000001","name":"Team","slug":"team"},{"id":"0190f5c4-0000-7000-8000-000000000002","name":"Side","slug":"side"}]"#
private let inviteToken = "invite-secret-token"

private func freshDefaults() -> UserDefaults {
    UserDefaults(suiteName: "workspace-tests-\(UUID().uuidString)")!
}

private func signedIn() -> InMemoryTokenStore {
    InMemoryTokenStore(SessionTokens(accessToken: "a1", refreshToken: "r1"))
}

@MainActor
struct WorkspaceStoreTests {
    @Test func theFirstWorkspaceIsCurrentAndTheChoiceIsKept() async {
        let transport = ScriptedTransport { _, _, _ in (200, listBody) }
        let tokens = signedIn()
        let defaults = freshDefaults()
        let store = WorkspaceStore(client: client(transport, tokens), defaults: defaults)

        await store.load()
        #expect(store.loaded)
        #expect(store.workspaces.map(\.slug) == ["team", "side"])
        #expect(store.current?.slug == "team")

        await store.select("side")
        #expect(store.current?.slug == "side")

        // Relaunch: the choice comes back.
        let again = WorkspaceStore(client: client(transport, tokens), defaults: defaults)
        await again.load()
        #expect(again.current?.slug == "side")
    }

    @Test func aSavedWorkspaceTheUserLeftFallsBackToTheFirst() async {
        let defaults = freshDefaults()
        defaults.set("gone", forKey: "workspace.current")
        let transport = ScriptedTransport { _, _, _ in (200, listBody) }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: defaults)
        await store.load()
        #expect(store.current?.slug == "team")
        #expect(defaults.string(forKey: "workspace.current") == "team")
    }

    @Test func noWorkspacesMeansNoCurrent() async {
        let transport = ScriptedTransport { _, _, _ in (200, "[]") }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: freshDefaults())
        await store.load()
        #expect(store.loaded)
        #expect(store.current == nil)
    }

    @Test func aFailedLoadIsKeptForTheScreen() async {
        let store = WorkspaceStore(client: client(OfflineTransport(), signedIn()), defaults: freshDefaults())
        await store.load()
        #expect(!store.loaded)
        #expect(store.loadFailure == .offline)
    }

    @Test func creatingMakesTheNewWorkspaceCurrent() async {
        let transport = ScriptedTransport { path, _, body in
            #expect(path == "/api/workspaces")
            if body.isEmpty { return (200, "[]") }
            #expect(body.contains(#""name":"NewTeam""#))
            #expect(body.contains(#""slug":"new-team""#))
            return (201, #"{"id":"0190f5c4-0000-7000-8000-000000000003","name":"New Team","slug":"new-team"}"#)
        }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: freshDefaults())
        await store.load()
        #expect(await store.create(name: " New Team ", slug: "new-team") == nil)
        #expect(store.current == Workspace(id: "0190f5c4-0000-7000-8000-000000000003", name: "New Team", slug: "new-team"))
    }

    @Test func aTakenSlugIsExplained() async {
        let transport = ScriptedTransport { _, _, _ in
            (409, #"{"statusCode":409,"code":"workspace.slug_taken","message":"Slug taken","error":"Conflict","issues":[{"path":"slug","code":"workspace.slug_taken","message":"taken"}]}"#)
        }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: freshDefaults())
        #expect(await store.create(name: "Team", slug: "team") == .slugTaken)
        #expect(store.workspaces.isEmpty)
    }

    @Test func acceptingAnInvitationJoinsAndOpensTheWorkspace() async {
        let transport = ScriptedTransport { path, _, _ in
            switch path {
            case "/api/invites/\(inviteToken)":
                return (200, #"{"workspaceName":"Side","workspaceSlug":"side","role":"MEMBER"}"#)
            case "/api/invites/\(inviteToken)/accept":
                return (200, #"{"workspaceSlug":"side","outcome":"joined"}"#)
            default:
                return (200, listBody)
            }
        }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: freshDefaults())
        let invite = PendingInvite(token: inviteToken)
        store.pendingInvite = invite

        #expect(await store.preview(invite) == .success(InvitePreview(workspaceName: "Side", workspaceSlug: "side", role: "MEMBER")))
        #expect(await store.accept(invite) == nil)
        #expect(store.pendingInvite == nil)
        #expect(store.current?.slug == "side")
    }

    @Test func invitationFailuresAreExplained() async {
        let answers: [(Int, String, WorkspaceFailure)] = [
            (404, #"{"statusCode":404,"code":"invite.not_found","message":"Invite not found"}"#, .inviteNotFound),
            (410, #"{"statusCode":410,"code":"invite.expired","message":"Invite has expired"}"#, .inviteGone(code: "invite.expired")),
            (403, #"{"statusCode":403,"code":"invite.accept_forbidden","message":"Forbidden"}"#, .inviteForbidden),
        ]
        for (status, body, expected) in answers {
            let transport = ScriptedTransport { _, _, _ in (status, body) }
            let store = WorkspaceStore(client: client(transport, signedIn()), defaults: freshDefaults())
            let invite = PendingInvite(token: inviteToken)
            store.pendingInvite = invite
            #expect(await store.accept(invite) == expected)
            #expect(store.pendingInvite == invite)
        }
    }

    @Test func signingOutForgetsTheListButNotAPendingInvitation() async {
        let defaults = freshDefaults()
        let transport = ScriptedTransport { _, _, _ in (200, listBody) }
        let store = WorkspaceStore(client: client(transport, signedIn()), defaults: defaults)
        await store.load()
        store.pendingInvite = PendingInvite(token: inviteToken)
        store.reset()
        #expect(store.workspaces.isEmpty)
        #expect(store.current == nil)
        #expect(!store.loaded)
        #expect(defaults.string(forKey: "workspace.current") == nil)
        #expect(store.pendingInvite == PendingInvite(token: inviteToken))
    }
}

struct WorkspaceSlugRuleTests {
    @Test func validatesTheContractsPattern() {
        for slug in ["a", "team", "my-team", "t3am", String(repeating: "a", count: 40)] {
            #expect(WorkspaceSlugRule.isValid(slug), "\(slug)")
        }
        for slug in ["", "-team", "team-", "Team", "my_team", "my team", "create", "тим", String(repeating: "a", count: 41)] {
            #expect(!WorkspaceSlugRule.isValid(slug), "\(slug)")
        }
    }

    @Test func suggestsASlugFromTheName() {
        #expect(WorkspaceSlugRule.suggest(from: "My Team") == "my-team")
        #expect(WorkspaceSlugRule.suggest(from: "  Café — Ops!! ") == "cafe-ops")
        #expect(WorkspaceSlugRule.suggest(from: "Команда") == "komanda")
        #expect(WorkspaceSlugRule.suggest(from: "Create") == "")
        #expect(WorkspaceSlugRule.suggest(from: "!!!") == "")
        #expect(WorkspaceSlugRule.isValid(WorkspaceSlugRule.suggest(from: String(repeating: "ab ", count: 30))))
    }
}

struct InviteLinkTests {
    @Test func anInvitationLinkOfTheSiteIsAnInvite() {
        #expect(AppDestination(url: URL(string: "https://app.example.com/invite/abc")!, host: "app.example.com") == .invite(token: "abc"))
        #expect(AppDestination(url: URL(string: "https://app.example.com/invite/a%2Bb")!, host: "app.example.com") == .invite(token: "a+b"))
        #expect(AppDestination(url: URL(string: "https://evil.example.com/invite/abc")!, host: "app.example.com") == .home)
        #expect(AppDestination(url: URL(string: "http://app.example.com/invite/abc")!, host: "app.example.com") == .home)
        #expect(AppDestination(url: URL(string: "https://app.example.com:8443/invite/abc")!, host: "app.example.com") == .home)
    }
}
