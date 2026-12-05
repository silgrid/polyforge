import Foundation

/// File names for what the share sheet saves (M-BRIDGE, dev.30), as the Android app cleans them (SavePolicy.kt
/// SaveNames): the last path part only, control and reserved characters as "_", runs of blanks as one space, no
/// leading or trailing dot or blank, at most `max` characters with the extension kept; a name without an extension gets
/// its type's; nothing left is "download". Each file goes into a directory of its own, so no two names meet.
public enum SaveNames {
    public static let max = 120
    static let extensions: [String: String] = [
        "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "text/html": "html", "application/json": "json",
        "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg",
        "application/pdf": "pdf", "application/zip": "zip", "application/gzip": "gz", "application/x-gzip": "gz",
        "application/x-tar": "tar",
    ]
    static let compound = ["tar.gz", "tar.xz", "tar.bz2", "tar.zst"]

    /// The extension a type's file gets when its name has none.
    public static func extensionFor(_ mime: String) -> String? {
        extensions[mime.split(separator: ";").first.map { $0.trimmingCharacters(in: .whitespaces).lowercased() } ?? ""]
    }

    /// Name and extension: "a.tar.gz" → ("a", ".tar.gz"), "a.txt" → ("a", ".txt"), "Makefile" → ("Makefile", "").
    public static func split(_ name: String) -> (String, String) {
        let lower = name.lowercased()
        for c in compound where lower.hasSuffix("." + c) && name.count > c.count + 1 {
            let cut = name.index(name.endIndex, offsetBy: -(c.count + 1))
            return (String(name[..<cut]), String(name[cut...]))
        }
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return (name, "") }
        return (String(name[..<dot]), String(name[dot...]))
    }

    public static func clean(_ raw: String, mime: String) -> String {
        let last = raw.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        let reserved = CharacterSet(charactersIn: "<>:\"|?*\\").union(.controlCharacters)
        var s = String(String.UnicodeScalarView(last.unicodeScalars.map { reserved.contains($0) ? "_" : $0 }))
        s = s.split(whereSeparator: { $0 == " " || $0 == "\u{00A0}" }).joined(separator: " ")
        s = s.trimmingCharacters(in: CharacterSet(charactersIn: " ."))
        if s.isEmpty { s = "download" }
        var (base, ext) = split(s)
        if ext.count > 16 { base += ext; ext = "" }
        if ext.isEmpty, let e = extensionFor(mime) { ext = "." + e }
        base = String(base.prefix(Swift.max(0, max - ext.count))).trimmingCharacters(in: CharacterSet(charactersIn: " ."))
        return (base.isEmpty ? "download" : base) + ext
    }
}
