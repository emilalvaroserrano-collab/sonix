import Foundation

/// Decides whether a service that exited on its own should be started again: at most
/// `maxRestarts` within `window`, so a service that keeps crashing stops and says so.
public struct RestartPolicy {
    public let maxRestarts: Int
    public let window: TimeInterval
    private var exits: [Date] = []

    public init(maxRestarts: Int = 3, window: TimeInterval = 60) {
        self.maxRestarts = maxRestarts
        self.window = window
    }

    /// Record an unexpected exit at `now`; true when another start is allowed.
    public mutating func shouldRestart(at now: Date) -> Bool {
        exits = exits.filter { now.timeIntervalSince($0) < window }
        exits.append(now)
        return exits.count <= maxRestarts
    }

    /// A manual restart starts the count afresh.
    public mutating func reset() { exits.removeAll() }
}

/// What the menu shows about the service.
public enum ServiceState: Equatable {
    case preparingBrowser
    case starting
    case ready
    case stopped(String)

    public var menuTitle: String {
        switch self {
        case .preparingBrowser: return "Preparing the browser (first run)…"
        case .starting: return "Starting…"
        case .ready: return "Ready, no-touch mode"
        case .stopped(let why): return "Service stopped: \(why)"
        }
    }
}

/// Reads the service's stdout for the line that says it is listening.
public enum ServiceOutput {
    public static func isListeningLine(_ line: String) -> Bool {
        line.contains("Sonix Skydive listening on http://127.0.0.1:")
    }
}
