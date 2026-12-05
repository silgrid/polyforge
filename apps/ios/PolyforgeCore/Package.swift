// swift-tools-version: 6.0
// PolyforgeCore: the iPhone app's pure logic (plan-ios §2.2). Foundation only — no UIKit, WebKit, SwiftUI, Security —
// so `swift test` runs on Linux (swift.org toolchain) as well as on the Mac. The app target (../App, Mac only) links it.
import PackageDescription

let package = Package(
    name: "PolyforgeCore",
    platforms: [.iOS(.v18), .macOS(.v14)],
    products: [.library(name: "PolyforgeCore", targets: ["PolyforgeCore"])],
    targets: [
        .target(name: "PolyforgeCore"),
        .testTarget(name: "PolyforgeCoreTests", dependencies: ["PolyforgeCore"]),
    ]
)
