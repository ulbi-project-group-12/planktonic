import APIClient
import Foundation
import Observation
import OpenAPIRuntime

public struct Workspace: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let slug: String

    public init(id: String, name: String, slug: String) {
        self.id = id
        self.name = name
        self.slug = slug
    }
}

/// An invitation as its link shows it, before it is accepted.
public struct InvitePreview: Equatable, Sendable {
    public let workspaceName: String
    public let workspaceSlug: String
    /// `MEMBER` or `ADMIN`.
    public let role: String
}

/// A secret invitation token waiting to be shown (never logged: it lets anyone join).
public struct PendingInvite: Equatable, Identifiable, Sendable {
    public let token: String
    public var id: String { token }
}

/// Why a workspace action failed, by status and `code` (packages/contracts/src/workspace.ts, invite.ts).
public enum WorkspaceFailure: Error, Equatable, Sendable {
    case slugTaken
    /// The server rejected a field: [code] is its error code, e.g. `workspace.slug_reserved`.
    case invalid(code: String?)
    case workspaceNotFound
    case inviteNotFound
    /// Expired, already used or revoked: [code] tells which (`invite.expired`, …).
    case inviteGone(code: String?)
    case inviteForbidden
    case offline
    case unavailable

    public init(_ error: any Error) {
        guard let api = error.apiError else {
            self = error.isOffline ? .offline : .unavailable
            return
        }
        switch (api.status, api.code) {
        case (409, "workspace.slug_taken"?): self = .slugTaken
        case (400, _): self = .invalid(code: api.issueCode ?? api.code)
        case (404, "invite.not_found"?): self = .inviteNotFound
        case (404, _): self = .workspaceNotFound
        case (410, _): self = .inviteGone(code: api.code)
        case (403, "invite.accept_forbidden"?): self = .inviteForbidden
        default: self = .unavailable
        }
    }
}

/// The rules of a workspace slug (WORKSPACE_SLUG_PATTERN and RESERVED_WORKSPACE_SLUGS).
public enum WorkspaceSlugRule {
    public static let maxLength = 40
    public static let reserved: Set<String> = ["create"]
    /// Longest name (WORKSPACE_NAME_MAX_LENGTH).
    public static let nameMaxLength = 80

    public static func isValid(_ slug: String) -> Bool {
        guard !slug.isEmpty, slug.count <= maxLength, !reserved.contains(slug),
            slug.allSatisfy(isSlugCharacter), slug.first != "-", slug.last != "-"
        else { return false }
        return true
    }

    /// A slug proposed from a name: Latin letters (other scripts transliterated), digits and single
    /// inner hyphens, at most 40 characters. Empty when nothing usable is left.
    public static func suggest(from name: String) -> String {
        let latin = name.applyingTransform(.toLatin, reverse: false) ?? name
        let plain = latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin
        var slug = ""
        for character in plain.lowercased() {
            if isSlugCharacter(character), character != "-" {
                slug.append(character)
            } else if !slug.isEmpty, slug.last != "-" {
                slug.append("-")
            }
        }
        slug = String(slug.prefix(maxLength))
        while slug.last == "-" { slug.removeLast() }
        return reserved.contains(slug) ? "" : slug
    }

    private static func isSlugCharacter(_ character: Character) -> Bool {
        character.isASCII && (character.isLowercase || character.isNumber || character == "-")
    }
}

/// The user's workspaces and the current one (UL-503). The current slug is kept on the device and
/// restored at launch; when it is no longer in the list (left, removed: the api answers 403/404)
/// the first one is current.
@MainActor
@Observable
public final class WorkspaceStore {
    public private(set) var workspaces: [Workspace] = []
    public private(set) var currentSlug: String?
    /// False until the list has loaded once.
    public private(set) var loaded = false
    /// The last load failed and nothing is shown yet.
    public private(set) var loadFailure: WorkspaceFailure?
    /// An invitation link opened (or returned by a sign-in) and not answered yet.
    public var pendingInvite: PendingInvite?

    private let client: Client
    private let defaults: UserDefaults
    private let storageKey: String

    public init(client: Client, defaults: UserDefaults = .standard, storageKey: String = "workspace.current") {
        self.client = client
        self.defaults = defaults
        self.storageKey = storageKey
        currentSlug = defaults.string(forKey: storageKey)
    }

    public var current: Workspace? {
        workspaces.first { $0.slug == currentSlug }
    }

    /// Loads the list and settles the current workspace.
    public func load() async {
        do {
            let list = try await client.workspaceList().ok.body.json
            workspaces = list.map { Workspace(id: $0.id, name: $0.name, slug: $0.slug) }
            loaded = true
            loadFailure = nil
            settleCurrent()
        } catch {
            loadFailure = WorkspaceFailure(error)
        }
    }

    /// Opens [slug] if it is one of the user's; otherwise reloads the list once (just joined).
    public func select(_ slug: String) async {
        if !workspaces.contains(where: { $0.slug == slug }) { await load() }
        guard workspaces.contains(where: { $0.slug == slug }) else { return }
        setCurrent(slug)
    }

    public func create(name: String, slug: String) async -> WorkspaceFailure? {
        do {
            let created = try await client.workspaceCreate(
                body: .json(.init(name: name.trimmingCharacters(in: .whitespacesAndNewlines), slug: slug))
            ).created.body.json
            let workspace = Workspace(id: created.id, name: created.name, slug: created.slug)
            workspaces.append(workspace)
            setCurrent(workspace.slug)
            return nil
        } catch {
            return WorkspaceFailure(error)
        }
    }

    public func preview(_ invite: PendingInvite) async -> Result<InvitePreview, WorkspaceFailure> {
        do {
            let answer = try await client.inviteGet(path: .init(token: invite.token)).ok.body.json
            return .success(
                InvitePreview(
                    workspaceName: answer.workspaceName, workspaceSlug: answer.workspaceSlug,
                    role: answer.role.rawValue))
        } catch {
            return .failure(WorkspaceFailure(error))
        }
    }

    /// Joins (or finds the user already in) the invitation's workspace and makes it current.
    public func accept(_ invite: PendingInvite) async -> WorkspaceFailure? {
        do {
            let answer = try await client.inviteAccept(path: .init(token: invite.token)).ok.body.json
            if pendingInvite == invite { pendingInvite = nil }
            await load()
            if workspaces.contains(where: { $0.slug == answer.workspaceSlug }) {
                setCurrent(answer.workspaceSlug)
            }
            return nil
        } catch {
            return WorkspaceFailure(error)
        }
    }

    /// Signed out: forget the list and the current workspace. A pending invitation stays, to be
    /// answered after the next sign-in.
    public func reset() {
        workspaces = []
        loaded = false
        loadFailure = nil
        currentSlug = nil
        defaults.removeObject(forKey: storageKey)
    }

    private func settleCurrent() {
        if let currentSlug, workspaces.contains(where: { $0.slug == currentSlug }) { return }
        if let first = workspaces.first {
            setCurrent(first.slug)
        } else {
            currentSlug = nil
            defaults.removeObject(forKey: storageKey)
        }
    }

    private func setCurrent(_ slug: String) {
        currentSlug = slug
        defaults.set(slug, forKey: storageKey)
    }
}
