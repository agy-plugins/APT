import XCTest
@testable import APTRemote

final class PairingPayloadParserTests: XCTestCase {
    func testParsesValidV1JSONQRPayload() throws {
        let json = """
        {"v":1,"hostName":"Home-PC","origin":"https://home.tailnet.ts.net/","pairToken":"PairToken_12345678901234567890abcd","apiRev":42}
        """
        let parsed = try PairingPayloadParser.parse(json, allowLoopbackHTTP: false, compileAllowsLoopback: false)
        guard case .qrPayload(let payload, let originURL) = parsed else {
            return XCTFail("Expected qrPayload")
        }
        XCTAssertEqual(payload.v, 1)
        XCTAssertEqual(payload.hostName, "Home-PC")
        XCTAssertEqual(payload.origin, "https://home.tailnet.ts.net")
        XCTAssertEqual(originURL.absoluteString, "https://home.tailnet.ts.net")
        XCTAssertEqual(payload.apiRev, 42)
    }

    func testParsesBrowserPairURLAndStripsFragmentToken() throws {
        let urlStr = "https://workstation.example.com:8443/_r/pair#p=TokenValue_12345678901234567890xyz"
        let parsed = try PairingPayloadParser.parse(urlStr, allowLoopbackHTTP: false, compileAllowsLoopback: false)
        guard case .pairURL(let originURL, let pairToken) = parsed else {
            return XCTFail("Expected pairURL")
        }
        XCTAssertEqual(OriginSecurityPolicy.canonicalOriginString(originURL), "https://workstation.example.com:8443")
        XCTAssertEqual(pairToken, "TokenValue_12345678901234567890xyz")
    }

    func testParsesAndNormalizes8CharShortCode() throws {
        let parsed = try PairingPayloadParser.parse(" abcd - 2345 ", allowLoopbackHTTP: false, compileAllowsLoopback: false)
        XCTAssertEqual(parsed, .shortCode("ABCD2345"))
    }

    func testRejectsAmbiguousCharactersInvalidVersionsAndInsecureOrigins() {
        // 含易混淆字符 0/1/I/L/O
        for badCode in ["ABCD0234", "ABCD1234", "ABCDI234", "ABCDL234", "ABCDO234", "SHORT"] {
            XCTAssertThrowsError(try PairingPayloadParser.parse(badCode)) { err in
                XCTAssertTrue(err is APTRemoteError)
            }
        }

        // 不支持的 v=2
        let v2Json = #"{"v":2,"hostName":"PC","origin":"https://a.ts.net","pairToken":"PairToken_12345678901234567890abcd","apiRev":42}"#
        XCTAssertThrowsError(try PairingPayloadParser.parse(v2Json))

        // 明文非回环局域网 HTTP
        let lanHttp = #"{"v":1,"hostName":"PC","origin":"http://192.168.1.25:47821","pairToken":"PairToken_12345678901234567890abcd","apiRev":42}"#
        XCTAssertThrowsError(try PairingPayloadParser.parse(lanHttp, allowLoopbackHTTP: true, compileAllowsLoopback: true))

        // 错误路径
        XCTAssertThrowsError(try PairingPayloadParser.parse("https://a.ts.net/evil#p=PairToken_12345678901234567890abcd"))
    }
}
