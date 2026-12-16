// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "SonixSkydive",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "SonixSkydive", targets: ["SonixSkydive"])],
    targets: [
        // Plain Foundation logic: how the service is launched, restarted and reached. Unit tested.
        .target(name: "SkydiveCore"),
        // The menu-bar app: AppKit menu, the console window (WebKit) and the service process.
        .executableTarget(name: "SonixSkydive", dependencies: ["SkydiveCore"]),
        .testTarget(name: "SkydiveCoreTests", dependencies: ["SkydiveCore"]),
    ]
)
