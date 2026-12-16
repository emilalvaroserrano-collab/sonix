import XCTest
@testable import SkydiveCore

final class SkydiveCoreTests: XCTestCase {
    private func config() -> ServiceConfig {
        ServiceConfig.bundled(resources: URL(fileURLWithPath: "/App/Contents/Resources"), token: "tok",
                              supportDir: URL(fileURLWithPath: "/Users/me/Library/Application Support/Sonix Skydive"))
    }

    func testBundledPathsAndArguments() {
        let c = config()
        XCTAssertEqual(c.nodePath, "/App/Contents/Resources/node/bin/node")
        XCTAssertEqual(c.arguments, ["/App/Contents/Resources/skydive/src/cli.js", "--browser-only", "--port", "8787",
                                     "--serve-console", "/App/Contents/Resources/web", "--console-port", "3000"])
        XCTAssertEqual(c.browsersPath, "/Users/me/Library/Application Support/Sonix Skydive/browsers")
    }

    func testEnvironmentCarriesTokenBrowsersAndAPathThatFindsUserCLIs() {
        let env = config().environment(base: ["HOME": "/Users/me", "PATH": "/usr/bin:/bin", "KEEP": "1"],
                                       loginPath: "/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin")
        XCTAssertEqual(env["SKYDIVE_TOKEN"], "tok")
        XCTAssertEqual(env["KEEP"], "1")
        XCTAssertEqual(env["PLAYWRIGHT_BROWSERS_PATH"], "/Users/me/Library/Application Support/Sonix Skydive/browsers")
        let path = env["PATH"]!.split(separator: ":").map(String.init)
        XCTAssertEqual(Array(path.prefix(3)), ["/Users/me/.local/bin", "/opt/homebrew/bin", "/usr/bin"])
        XCTAssertEqual(Set(path).count, path.count, "no duplicates")
        XCTAssertTrue(path.contains("/usr/local/bin"))
    }

    func testConsoleURLKeepsTheTokenInTheFragment() {
        XCTAssertEqual(config().consoleURL().absoluteString, "http://127.0.0.1:3000/#token=tok")
        XCTAssertEqual(config().consoleURL(page: "settings.html").absoluteString, "http://127.0.0.1:3000/settings.html#token=tok")
    }

    func testTokensAreLongAndURLSafe() {
        let a = AccessToken.generate(), b = AccessToken.generate()
        XCTAssertNotEqual(a, b)
        XCTAssertGreaterThanOrEqual(a.count, 40)
        XCTAssertNil(a.rangeOfCharacter(from: CharacterSet(charactersIn: "+/=")))
    }

    func testRestartPolicyAllowsThreeCrashesAMinuteThenStops() {
        var p = RestartPolicy(maxRestarts: 3, window: 60)
        let t0 = Date(timeIntervalSince1970: 0)
        XCTAssertTrue(p.shouldRestart(at: t0))
        XCTAssertTrue(p.shouldRestart(at: t0.addingTimeInterval(1)))
        XCTAssertTrue(p.shouldRestart(at: t0.addingTimeInterval(2)))
        XCTAssertFalse(p.shouldRestart(at: t0.addingTimeInterval(3)))
        XCTAssertTrue(p.shouldRestart(at: t0.addingTimeInterval(200)), "old crashes age out")
        p.reset()
        XCTAssertTrue(p.shouldRestart(at: t0.addingTimeInterval(201)))
    }

    func testStateTitlesAndListeningLine() {
        XCTAssertEqual(ServiceState.ready.menuTitle, "Ready, no-touch mode")
        XCTAssertEqual(ServiceState.stopped("exited 1").menuTitle, "Service stopped: exited 1")
        XCTAssertTrue(ServiceOutput.isListeningLine("Sonix Skydive listening on http://127.0.0.1:8787 (headless browser)"))
        XCTAssertFalse(ServiceOutput.isListeningLine("[skydive] warning"))
    }
}
