import Foundation
import SkydiveCore

/// Runs the bundled Node service: installs Playwright's Chromium on first launch, starts the
/// service, restarts it after a crash (a few times a minute at most), and logs its output.
@MainActor
final class ServiceSupervisor {
    let config: ServiceConfig
    let logURL: URL
    private let resources: URL
    var onStateChange: ((ServiceState) -> Void)?
    private(set) var state: ServiceState = .starting {
        didSet { onStateChange?(state) }
    }
    private var process: Process?
    private var policy = RestartPolicy()
    private var stopping = false
    private var log: FileHandle?
    private lazy var loginPath: String? = Self.readLoginPath()

    init(config: ServiceConfig, resources: URL, logURL: URL) {
        self.config = config
        self.resources = resources
        self.logURL = logURL
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        log = try? FileHandle(forWritingTo: logURL)
        _ = try? log?.seekToEnd()
    }

    func start() {
        stopping = false
        if browserInstalled() {
            launch()
        } else {
            installBrowser()
        }
    }

    func stop() {
        stopping = true
        process?.terminate()
        process = nil
    }

    func restart() {
        policy.reset()
        stop()
        start()
    }

    /// Ask the service to stop whatever is running (the console's Stop, from the menu).
    func stopAllRuns() {
        var request = URLRequest(url: config.serviceURL.appendingPathComponent("stop"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(config.token, forHTTPHeaderField: "x-skydive-token")
        request.httpBody = Data("{}".utf8)
        URLSession.shared.dataTask(with: request).resume()
    }

    // MARK: Browser

    private func browserInstalled() -> Bool {
        let entries = (try? FileManager.default.contentsOfDirectory(atPath: config.browsersPath)) ?? []
        return entries.contains { $0.hasPrefix("chromium") }
    }

    private func installBrowser() {
        state = .preparingBrowser
        let p = Process()
        p.executableURL = URL(fileURLWithPath: config.nodePath)
        p.arguments = [resources.appendingPathComponent("skydive/node_modules/playwright/cli.js").path, "install", "chromium"]
        p.environment = config.environment(base: ProcessInfo.processInfo.environment, loginPath: loginPath)
        attachLog(to: p)
        p.terminationHandler = { [weak self] proc in
            let ok = proc.terminationStatus == 0
            Task { @MainActor in
                guard let self else { return }
                if ok { self.launch() } else { self.state = .stopped("couldn't download the browser; see the log") }
            }
        }
        do {
            try p.run()
        } catch {
            state = .stopped("couldn't start Node: \(error.localizedDescription)")
        }
    }

    // MARK: Service

    private func launch() {
        state = .starting
        let p = Process()
        p.executableURL = URL(fileURLWithPath: config.nodePath)
        p.arguments = config.arguments
        p.environment = config.environment(base: ProcessInfo.processInfo.environment, loginPath: loginPath)
        let out = Pipe()
        p.standardOutput = out
        p.standardError = out
        let log = self.log
        out.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty else { return }
            try? log?.write(contentsOf: data)
            let text = String(decoding: data, as: UTF8.self)
            if text.split(separator: "\n").contains(where: { ServiceOutput.isListeningLine(String($0)) }) {
                Task { @MainActor in self?.state = .ready }
            }
        }
        p.terminationHandler = { [weak self] proc in
            out.fileHandleForReading.readabilityHandler = nil
            let status = proc.terminationStatus
            Task { @MainActor in self?.exited(status: status) }
        }
        do {
            try p.run()
            process = p
        } catch {
            state = .stopped("couldn't start Node: \(error.localizedDescription)")
        }
    }

    private func exited(status: Int32) {
        process = nil
        if stopping { return }
        if policy.shouldRestart(at: Date()) {
            launch()
        } else {
            state = .stopped("it exited \(status) several times; see the log")
        }
    }

    private func attachLog(to p: Process) {
        let out = Pipe()
        p.standardOutput = out
        p.standardError = out
        let log = self.log
        out.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if !data.isEmpty { try? log?.write(contentsOf: data) }
        }
    }

    /// Apps don't inherit the login shell's PATH, where `claude` and `codex` usually live.
    private static func readLoginPath() -> String? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/zsh")
        p.arguments = ["-lc", "printf %s \"$PATH\""]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let path = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return path.isEmpty ? nil : path
    }
}
