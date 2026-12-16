import AppKit
import WebKit

/// One window holding the Skydive console (or its Settings page) in a WebKit view.
@MainActor
final class ConsoleWindowController: NSWindowController {
    private let webView: WKWebView

    init() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 860), configuration: configuration)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        window.title = "Sonix Skydive"
        window.contentView = webView
        window.setFrameAutosaveName("SonixSkydiveConsole")
        window.center()
        window.isReleasedWhenClosed = false
        super.init(window: window)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func load(_ url: URL) {
        webView.load(URLRequest(url: url))
    }
}
