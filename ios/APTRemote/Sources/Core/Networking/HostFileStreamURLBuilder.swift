import AVFoundation
import Foundation

public enum HostFileStreamURLBuilder {
    public static func buildStreamURL(
        host: HostProfile,
        scopeKey: String,
        uri: String
    ) throws -> URL {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = "/_r/api/v1/files/stream"
        comps.queryItems = [
            URLQueryItem(name: "scopeKey", value: scopeKey),
            URLQueryItem(name: "uri", value: uri),
        ]
        guard let finalURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造文件串流 URL")
        }
        assertNoTokenLeak(in: finalURL)
        return finalURL
    }

    public static func buildListURL(
        host: HostProfile,
        scopeKey: String,
        uri: String? = nil
    ) throws -> URL {
        let originURL = try OriginSecurityPolicy.validateOrigin(host.origin)
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)!
        comps.path = "/_r/api/v1/files/list"
        var items = [URLQueryItem(name: "scopeKey", value: scopeKey)]
        if let uri, !uri.isEmpty {
            items.append(URLQueryItem(name: "uri", value: uri))
        }
        comps.queryItems = items
        guard let finalURL = comps.url else {
            throw APTRemoteError.invalidOrigin("无法构造文件列表 URL")
        }
        assertNoTokenLeak(in: finalURL)
        return finalURL
    }

    public static func buildAuthHeaders(token: String) -> [String: String] {
        [
            "Authorization": "Bearer \(token)",
            "X-APT-Remote-Client": "ios",
        ]
    }

    public static func makeAVURLAsset(
        streamURL: URL,
        token: String
    ) -> AVURLAsset {
        assertNoTokenLeak(in: streamURL)
        let headers = buildAuthHeaders(token: token)
        return AVURLAsset(
            url: streamURL,
            options: [AVURLAssetHTTPHeaderFieldsKey: headers]
        )
    }

    public static func makeAVURLAsset(
        host: HostProfile,
        scopeKey: String,
        uri: String,
        tokenVault: TokenVaultProtocol
    ) throws -> AVURLAsset {
        guard let token = try tokenVault.loadToken(for: host.id), !token.isEmpty else {
            throw APTRemoteError.missingToken(host.id)
        }
        let streamURL = try buildStreamURL(host: host, scopeKey: scopeKey, uri: uri)
        return makeAVURLAsset(streamURL: streamURL, token: token)
    }

    private static func assertNoTokenLeak(in url: URL) {
        let abs = url.absoluteString
        assert(!abs.contains("aptr_"), "Stream URLs must never include plaintext tokens")
    }
}
