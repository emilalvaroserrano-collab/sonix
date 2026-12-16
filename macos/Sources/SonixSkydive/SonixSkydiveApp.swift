import AppKit

/// A menu-bar app: no Dock icon, one status item, and a console window on demand.
@main
enum SonixSkydiveApp {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}
