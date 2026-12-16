import AppKit
import SkydiveCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private let stateItem = NSMenuItem(title: ServiceState.starting.menuTitle, action: nil, keyEquivalent: "")
    private var openItems: [NSMenuItem] = []
    private var supervisor: ServiceSupervisor!
    private var console: ConsoleWindowController?
    private var openedOnce = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let fm = FileManager.default
        let support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Sonix Skydive", isDirectory: true)
        let logs = fm.urls(for: .libraryDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Logs/Sonix Skydive", isDirectory: true)
        try? fm.createDirectory(at: support, withIntermediateDirectories: true)
        try? fm.createDirectory(at: logs, withIntermediateDirectories: true)
        guard let resources = Bundle.main.resourceURL else { return }

        let config = ServiceConfig.bundled(resources: resources, token: AccessToken.generate(), supportDir: support)
        supervisor = ServiceSupervisor(config: config, resources: resources, logURL: logs.appendingPathComponent("service.log"))
        supervisor.onStateChange = { [weak self] state in self?.show(state) }
        buildMenu()
        supervisor.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        supervisor?.stop()
    }

    // MARK: Menu

    private func buildMenu() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.image = NSImage(systemSymbolName: "parachute", accessibilityDescription: "Sonix Skydive")
                ?? NSImage(systemSymbolName: "cursorarrow.click.2", accessibilityDescription: "Sonix Skydive")
            button.toolTip = "Sonix Skydive"
        }
        let menu = NSMenu()
        stateItem.isEnabled = false
        menu.addItem(stateItem)
        menu.addItem(.separator())
        let open = item("Open Sonix Skydive", #selector(openConsole), "o")
        let settings = item("Settings…", #selector(openSettings), ",")
        let stopRuns = item("Stop all runs", #selector(stopAllRuns), ".")
        openItems = [open, settings, stopRuns]
        menu.addItem(open)
        menu.addItem(settings)
        menu.addItem(.separator())
        menu.addItem(stopRuns)
        menu.addItem(item("Restart the service", #selector(restartService), ""))
        menu.addItem(item("Show the service log", #selector(showLog), ""))
        menu.addItem(.separator())
        menu.addItem(item("Quit Sonix Skydive", #selector(quit), "q"))
        statusItem.menu = menu
        show(supervisor.state)
    }

    private func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.target = self
        return i
    }

    private func show(_ state: ServiceState) {
        stateItem.title = state.menuTitle
        for i in openItems { i.isEnabled = state == .ready }
        if state == .ready && !openedOnce {
            openedOnce = true
            openConsole()
        }
    }

    // MARK: Actions

    @objc private func openConsole() { showConsole(page: "") }
    @objc private func openSettings() { showConsole(page: "settings.html") }

    private func showConsole(page: String) {
        let controller = console ?? ConsoleWindowController()
        console = controller
        controller.load(supervisor.config.consoleURL(page: page))
        controller.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func stopAllRuns() { supervisor.stopAllRuns() }
    @objc private func restartService() { supervisor.restart() }
    @objc private func showLog() { NSWorkspace.shared.open(supervisor.logURL) }
    @objc private func quit() { NSApp.terminate(nil) }
}
