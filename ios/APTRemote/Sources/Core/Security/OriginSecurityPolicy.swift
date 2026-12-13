import Foundation

public enum OriginSecurityPolicy {
    public static let allowLoopbackUserDefaultsKey = "apt.remote.debug.allowLoopbackHttp"

    public static var compileAllowsLoopbackHTTP: Bool {
        #if DEBUG && APT_ALLOW_LOOPBACK_HTTP
        return true
        #else
        return false
        #endif
    }

    public static var isLoopbackHTTPEnabled: Bool {
        guard compileAllowsLoopbackHTTP else { return false }
        return UserDefaults.standard.bool(forKey: allowLoopbackUserDefaultsKey)
    }

    public static func isLoopbackHost(_ host: String) -> Bool {
        let clean = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return clean == "127.0.0.1" || clean == "localhost" || clean == "::1" || clean == "[::1]"
    }

    public static func validateOrigin(
        _ rawOrigin: String,
        allowLoopbackHTTP: Bool = isLoopbackHTTPEnabled,
        compileAllowsLoopback: Bool = compileAllowsLoopbackHTTP
    ) throws -> URL {
        let trimmed = rawOrigin.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw APTRemoteError.invalidOrigin("Origin 不能为空")
        }
        if trimmed.rangeOfCharacter(from: .controlCharacters) != nil {
            throw APTRemoteError.invalidOrigin("Origin 包含非法控制字符")
        }

        // 剥离尾部斜杠前先校验是否有路径/查询/片段
        let withoutTrailingSlash = trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        guard let components = URLComponents(string: withoutTrailingSlash),
              let scheme = components.scheme?.lowercased(),
              let rawHost = components.host,
              !rawHost.isEmpty else {
            throw APTRemoteError.invalidOrigin("无法解析为有效 URL Origin")
        }

        if components.user != nil || components.password != nil {
            throw APTRemoteError.invalidOrigin("严禁在 Origin 中携带用户名或密码凭据")
        }
        if !components.path.isEmpty && components.path != "/" {
            throw APTRemoteError.invalidOrigin("必须是裸 Origin（禁止附带路径 \(components.path)）")
        }
        if components.percentEncodedQuery != nil || components.percentEncodedFragment != nil {
            throw APTRemoteError.invalidOrigin("必须是裸 Origin（禁止附带查询参数或 Fragment）")
        }

        switch scheme {
        case "https":
            break
        case "http":
            let effectiveLoopback = compileAllowsLoopback && allowLoopbackHTTP
            guard effectiveLoopback && isLoopbackHost(rawHost) else {
                throw APTRemoteError.invalidOrigin("Release 与非回环网络严禁明文 HTTP，请使用 https:// Origin")
            }
        default:
            throw APTRemoteError.invalidOrigin("不支持的协议 \(scheme)://，仅允许 https://")
        }

        var normalized = URLComponents()
        normalized.scheme = scheme
        normalized.host = rawHost.lowercased()
        normalized.port = components.port

        guard let finalURL = normalized.url else {
            throw APTRemoteError.invalidOrigin("规范化 Origin URL 失败")
        }
        return finalURL
    }

    public static func canonicalOriginString(
        _ url: URL
    ) -> String {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased() else {
            return url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
        let formattedHost = (host.contains(":") && !host.hasPrefix("[")) ? "[\(host)]" : host
        if let port = components.port {
            return "\(scheme)://\(formattedHost):\(port)"
        }
        return "\(scheme)://\(formattedHost)"
    }

    public static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
        canonicalOriginString(lhs) == canonicalOriginString(rhs)
    }

    public static func cookieSecurityParameters(for originURL: URL) -> (cookieName: String, isSecure: Bool) {
        let isHttps = originURL.scheme?.lowercased() == "https"
        return isHttps ? ("__Host-apt_remote_sid", true) : ("apt_remote_sid", false)
    }
}
