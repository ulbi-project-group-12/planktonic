import Foundation

/// A message body as blocks to draw (UL-505), with the web's rules for chat messages
/// (apps/web/src/shared/ui/markdown/markdown.tsx):
/// - GitHub-flavoured Markdown (Foundation's full CommonMark parser, with strikethrough and tables).
/// - A plain newline inside a paragraph is a line break (`softBreaks`), outside code.
/// - Links only for `http`, `https` and `mailto`; any other scheme stays plain text.
/// - Images are never loaded: an image becomes a link to its address, labelled by its alt text.
public struct MessageMarkdown: Equatable, Sendable {
    public struct Block: Equatable, Sendable, Identifiable {
        public enum Kind: Equatable, Sendable {
            case paragraph
            case heading(level: Int)
            /// [ordinal] is nil for a bullet; [depth] counts from 1.
            case listItem(ordinal: Int?, depth: Int)
            case code(language: String?)
            case table
            case thematicBreak
        }

        public let id: Int
        public let kind: Kind
        /// Inside a quote (at any depth).
        public let quoted: Bool
        public let text: AttributedString
    }

    public let blocks: [Block]

    public static let allowedSchemes: Set<String> = ["http", "https", "mailto"]

    public init(_ body: String) {
        let source = Self.hardBreaks(body)
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false, interpretedSyntax: .full,
            failurePolicy: .returnPartiallyParsedIfPossible)
        guard var parsed = try? AttributedString(markdown: source, options: options) else {
            blocks = [Block(id: 0, kind: .paragraph, quoted: false, text: AttributedString(body))]
            return
        }
        Self.sanitize(&parsed)
        blocks = Self.split(parsed)
    }

    /// Plain newlines inside paragraphs become CommonMark hard breaks (two trailing spaces), the
    /// way the web's remark-soft-breaks shows Shift+Enter. Fenced code keeps its lines as they are.
    static func hardBreaks(_ body: String) -> String {
        let lines = body.components(separatedBy: "\n")
        var fence: String?
        var output: [String] = []
        for (index, line) in lines.enumerated() {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let open = fence {
                output.append(line)
                if trimmed.hasPrefix(open) { fence = nil }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
                output.append(line)
                continue
            }
            let next = index + 1 < lines.count ? lines[index + 1].trimmingCharacters(in: .whitespaces) : ""
            let breaks = !trimmed.isEmpty && !next.isEmpty && !line.hasPrefix("    ") && !line.hasPrefix("\t")
            output.append(breaks && !line.hasSuffix("  ") ? line + "  " : line)
        }
        return output.joined(separator: "\n")
    }

    /// Unsafe links lose their link; images become links to their address, labelled by the alt
    /// text (an image without alt text shows its address).
    private static func sanitize(_ text: inout AttributedString) {
        for run in text.runs {
            if let url = run.imageURL {
                text[run.range].imageURL = nil
                text[run.range].link = isAllowed(url) ? url : nil
            } else if let url = run.link, !isAllowed(url) {
                text[run.range].link = nil
            }
        }
    }

    static func isAllowed(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return allowedSchemes.contains(scheme)
    }

    /// One block per innermost block intent, in order. A table becomes one block: its cells
    /// joined by " | ", its rows by line breaks.
    private static func split(_ text: AttributedString) -> [Block] {
        var blocks: [Block] = []
        var currentIdentity: Int?
        var tableIdentity: Int?
        var rowIdentity: Int?
        for (intent, range) in text.runs[\.presentationIntent] {
            let piece = AttributedString(text[range])
            guard let intent else {
                blocks.append(Block(id: blocks.count, kind: .paragraph, quoted: false, text: piece))
                currentIdentity = nil
                tableIdentity = nil
                continue
            }
            if let table = intent.components.first(where: { Self.isTable($0.kind) })?.identity {
                let row = intent.components.first(where: { Self.isTableRow($0.kind) })?.identity
                let cell = intent.components.first?.identity
                if table == tableIdentity, var last = blocks.popLast() {
                    var joined = last.text
                    if row != rowIdentity {
                        joined.append(AttributedString("\n"))
                    } else if cell != currentIdentity {
                        joined.append(AttributedString(" | "))
                    }
                    joined.append(piece)
                    last = Block(id: last.id, kind: .table, quoted: last.quoted, text: joined)
                    blocks.append(last)
                } else {
                    blocks.append(Block(id: blocks.count, kind: .table, quoted: isQuoted(intent), text: piece))
                }
                tableIdentity = table
                rowIdentity = row
                currentIdentity = cell
                continue
            }
            tableIdentity = nil
            let identity = intent.components.first?.identity
            if identity != nil, identity == currentIdentity, var last = blocks.popLast() {
                var joined = last.text
                joined.append(piece)
                last = Block(id: last.id, kind: last.kind, quoted: last.quoted, text: joined)
                blocks.append(last)
                continue
            }
            currentIdentity = identity
            blocks.append(Block(id: blocks.count, kind: kind(of: intent), quoted: isQuoted(intent), text: piece))
        }
        return blocks
    }

    private static func kind(of intent: PresentationIntent) -> Block.Kind {
        for component in intent.components {
            switch component.kind {
            case .header(let level): return .heading(level: level)
            case .codeBlock(let languageHint): return .code(language: languageHint)
            case .thematicBreak: return .thematicBreak
            default: continue
            }
        }
        // Components run innermost first: the first list item is this block's own.
        var ordinal: Int?
        var ordered: Bool?
        var depth = 0
        for component in intent.components {
            switch component.kind {
            case .listItem(let number): if ordinal == nil { ordinal = number }
            case .orderedList:
                depth += 1
                if ordered == nil { ordered = true }
            case .unorderedList:
                depth += 1
                if ordered == nil { ordered = false }
            default: break
            }
        }
        guard let ordinal else { return .paragraph }
        return .listItem(ordinal: ordered == true ? ordinal : nil, depth: max(depth, 1))
    }

    private static func isTable(_ kind: PresentationIntent.Kind) -> Bool {
        if case .table = kind { return true }
        return false
    }

    private static func isTableRow(_ kind: PresentationIntent.Kind) -> Bool {
        switch kind {
        case .tableRow, .tableHeaderRow: return true
        default: return false
        }
    }

    private static func isQuoted(_ intent: PresentationIntent) -> Bool {
        intent.components.contains { $0.kind == .blockQuote }
    }
}
