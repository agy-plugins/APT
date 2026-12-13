import XCTest
@testable import APTRemote

final class KeychainAndOriginPolicyTests: XCTestCase {
    func testInMemoryVaultValidatesFormatAndIsolatesHosts() throws {
        let vault = InMemoryTokenVault()
        let host1 = UUID()
        let host2 = UUID()

        XCTAssertThrowsError(try vault.saveToken("invalid_prefix_token_12345678901234567890", for: host1)) { err in
            XCTAssertEqual(err as? APTRemoteError, .invalidTokenFormat)
        }
        XCTAssertThrowsError(try vault.saveToken("aptr_tooshort", for: host1)) { err in
            XCTAssertEqual(err as? APTRemoteError, .invalidTokenFormat)
        }

        let token1 = "aptr_host1_token_1234567890123456789012"
        let token2 = "aptr_host2_token_abcdefghijklmnopqrstuvwxyz"
        try vault.saveToken(token1, for: host1)
        try vault.saveToken(token2, for: host2)

        XCTAssertEqual(try vault.loadToken(for: host1), token1)
        XCTAssertEqual(try vault.loadToken(for: host2), token2)

        try vault.deleteToken(for: host1)
        XCTAssertNil(try vault.loadToken(for: host1))
        XCTAssertEqual(try vault.loadToken(for: host2), token2)
    }

    func testOriginPolicyReleaseRejectsAllHTTPAndMalformedOrigins() throws {
        // 模拟 Release 编译期策略（compileAllowsLoopback = false）
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("http://127.0.0.1:47821", allowLoopbackHTTP: true, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("http://localhost:47821", allowLoopbackHTTP: true, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("http://192.168.1.50:47821", allowLoopbackHTTP: true, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("https://user:pass@home.ts.net", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("https://home.ts.net/api/state", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("https://home.ts.net?foo=bar", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        )
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("https://home.ts.net#frag", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        )

        let clean = try OriginSecurityPolicy.validateOrigin("https://HOME.ts.net:8443/", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        XCTAssertEqual(OriginSecurityPolicy.canonicalOriginString(clean), "https://home.ts.net:8443")
        XCTAssertEqual(OriginSecurityPolicy.cookieSecurityParameters(for: clean).cookieName, "__Host-apt_remote_sid")
        XCTAssertEqual(OriginSecurityPolicy.cookieSecurityParameters(for: clean).isSecure, true)
    }

    func testOriginPolicyDebugPermitsOnlyExplicitLoopbackHTTP() throws {
        let loopbackIP = try OriginSecurityPolicy.validateOrigin("http://127.0.0.1:47821", allowLoopbackHTTP: true, compileAllowsLoopback: true)
        XCTAssertEqual(OriginSecurityPolicy.canonicalOriginString(loopbackIP), "http://127.0.0.1:47821")
        XCTAssertEqual(OriginSecurityPolicy.cookieSecurityParameters(for: loopbackIP).cookieName, "apt_remote_sid")
        XCTAssertEqual(OriginSecurityPolicy.cookieSecurityParameters(for: loopbackIP).isSecure, false)

        let loopbackV6 = try OriginSecurityPolicy.validateOrigin("http://[::1]:47821", allowLoopbackHTTP: true, compileAllowsLoopback: true)
        XCTAssertEqual(OriginSecurityPolicy.canonicalOriginString(loopbackV6), "http://[::1]:47821")

        // 即便在 Debug 也严禁局域网非回环 HTTP
        XCTAssertThrowsError(
            try OriginSecurityPolicy.validateOrigin("http://192.168.1.99:47821", allowLoopbackHTTP: true, compileAllowsLoopback: true)
        )
    }
}
