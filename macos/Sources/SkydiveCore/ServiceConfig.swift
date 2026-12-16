import Foundation

/// Everything needed to start the bundled Skydive service and reach its console.
public struct ServiceConfig: Equatable {
    public var nodePath: String
    public var cliPath: String
    public var consoleDir: String
    public var port: Int
    public var consolePort: Int
    public var token: String
    public var browsersPath: String

    public init(nodePath: String, cliPath: String, consoleDir: String, port: Int = 8787, consolePort: Int = 3000,
                token: String, browsersPath: String) {
        self.nodePath = nodePath
        self.cliPath = cliPath
        self.consoleDir = consoleDir
        self.port = port
        self.consolePort = consolePort
        self.token = token
        self.browsersPath = browsersPath
    }

    /// The bundle layout build-app.sh produces, under Contents/Resources.
    public static func bundled(resources: URL, token: String, supportDir: URL) -> ServiceConfig {
        ServiceConfig(
            nodePath: resources.appendingPathComponent("node/bin/node").path,
            cliPath: resources.appendingPathComponent("skydive/src/cli.js").path,
            consoleDir: resources.appendingPathComponent("web").path,
            token: token,
            browsersPath: supportDir.appendingPathComponent("browsers").path
        )
    }

    /// The service runs browser-only (never the user's screen), serving the console itself.
    public var arguments: [String] {
        [cliPath, "--browser-only", "--port", String(port), "--serve-console", consoleDir, "--console-port", String(consolePort)]
    }

    /// The service's environment: the access token, where Playwright's Chromium lives, and a PATH
    /// that finds the user's own `claude` and `codex` (apps don't get the shell's PATH).
    public func environment(base: [String: String], loginPath: String?) -> [String: String] {
        var env = base
        env["SKYDIVE_TOKEN"] = token
        env["PLAYWRIGHT_BROWSERS_PATH"] = browsersPath
        let home = base["HOME"] ?? NSHomeDirectory()
        env["PATH"] = SearchPath.merge([
            loginPath ?? "",
            base["PATH"] ?? "",
            "\(home)/.local/bin", "\(home)/.npm-global/bin", "\(home)/.bun/bin",
            "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
        ])
        return env
    }

    public var serviceURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    /// A console page with the token in the fragment, so it never reaches a server log.
    public func consoleURL(page: String = "") -> URL {
        URL(string: "http://127.0.0.1:\(consolePort)/\(page)#token=\(token)")!
    }
}

public enum SearchPath {
    /// Join PATH fragments, keeping the first occurrence of each directory.
    public static func merge(_ parts: [String]) -> String {
        var seen = Set<String>()
        var out: [String] = []
        for part in parts {
            for dir in part.split(separator: ":").map(String.init) where !dir.isEmpty && !seen.contains(dir) {
                seen.insert(dir)
                out.append(dir)
            }
        }
        return out.joined(separator: ":")
    }
}

public enum AccessToken {
    /// 32 random bytes, base64url without padding.
    public static func generate() -> String {
        var rng = SystemRandomNumberGenerator()
        let bytes = (0..<32).map { _ in UInt8.random(in: 0...255, using: &rng) }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
