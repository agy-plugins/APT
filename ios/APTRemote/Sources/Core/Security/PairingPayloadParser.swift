import Foundation

public enum PairingInputKind: Equatable, Sendable {
    case qrPayload(QRPairingPayload, originURL: URL)
    case pairURL(originURL: URL, pairToken: String)
    case shortCode(String)
}

public enum PairingPayloadParser {
    private static let pairTokenPattern = "^[A-Za-z0-9_-]{24,128}$"
    private static let shortCodePattern = "^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$"

    public static func isValidPairToken(_ token: String) -> Bool {
        let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.range(of: pairTokenPattern, options: .regularExpression) != nil
    }

    public static func normalizeShortCode(_ raw: String) -> String {
        let stripped = raw
            .replacingOccurrences(of: "-", with: "")
            .components(separatedBy: .whitespacesAndNewlines)
            .joined()
        return stripped.uppercased()
    }

    public static func isValidShortCode(_ raw: String) -> Bool {
        let normalized = normalizeShortCode(raw)
        return normalized.range(of: shortCodePattern, options: .regularExpression) != nil
    }

    public static func parse(
        _ rawInput: String,
        allowLoopbackHTTP: Bool = OriginSecurityPolicy.isLoopbackHTTPEnabled,
        compileAllowsLoopback: Bool = OriginSecurityPolicy.compileAllowsLoopbackHTTP
    ) throws -> PairingInputKind {
        let trimmed = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw APTRemoteError.invalidPairingInput("输入为空")
        }

        // 1. JSON QR: { "v": 1, "hostName": "...", "origin": "https://...", "pairToken": "...", "apiRev": 41 }
        if trimmed.hasPrefix("{") {
            guard let data = trimmed.data(using: .utf8) else {
                throw APTRemoteError.invalidPairingInput("JSON 编码无效")
            }
            let payload: QRPairingPayload
            do {
                payload = try JSONDecoder().decode(QRPairingPayload.self, from: data)
            } catch {
                throw APTRemoteError.invalidPairingInput("配对二维码 JSON 格式无效：\(error.localizedDescription)")
            }
            guard payload.v == 1 else {
                throw APTRemoteError.invalidPairingInput("不支持的配对协议版本 v=\(payload.v)")
            }
            guard isValidPairToken(payload.pairToken) else {
                throw APTRemoteError.invalidPairingInput("pairToken 格式无效")
            }
            let originURL = try OriginSecurityPolicy.validateOrigin(
                payload.origin,
                allowLoopbackHTTP: allowLoopbackHTTP,
                compileAllowsLoopback: compileAllowsLoopback
            )
            let canonicalOrigin = OriginSecurityPolicy.canonicalOriginString(originURL)
            let cleanPayload = QRPairingPayload(
                v: payload.v,
                hostName: payload.hostName.trimmingCharacters(in: .whitespacesAndNewlines),
                origin: canonicalOrigin,
                pairToken: payload.pairToken.trimmingCharacters(in: .whitespacesAndNewlines),
                apiRev: payload.apiRev
            )
            return .qrPayload(cleanPayload, originURL: originURL)
        }

        // 2. Browser pairing URL: https://host/_r/pair#p=<pairToken>
        if trimmed.lowercased().hasPrefix("https://") || trimmed.lowercased().hasPrefix("http://") {
            guard let comps = URLComponents(string: trimmed),
                  let scheme = comps.scheme?.lowercased(),
                  let host = comps.host,
                  !host.isEmpty else {
                throw APTRemoteError.invalidPairingInput("配对链接 URL 无效")
            }
            let cleanPath = comps.path
            guard cleanPath == "/_r/pair" || cleanPath == "/_r/pair.html" else {
                throw APTRemoteError.invalidPairingInput("配对链接路径必须为 /_r/pair")
            }

            var bareOriginComps = URLComponents()
            bareOriginComps.scheme = scheme
            bareOriginComps.host = host
            bareOriginComps.port = comps.port
            guard let bareOriginString = bareOriginComps.url?.absoluteString else {
                throw APTRemoteError.invalidPairingInput("无法还原配对链接 Origin")
            }
            let originURL = try OriginSecurityPolicy.validateOrigin(
                bareOriginString,
                allowLoopbackHTTP: allowLoopbackHTTP,
                compileAllowsLoopback: compileAllowsLoopback
            )

            var extractedToken = ""
            if let rawFragment = comps.percentEncodedFragment, !rawFragment.isEmpty {
                for pair in rawFragment.split(separator: "&", omittingEmptySubsequences: true) {
                    let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                    let rawKey = String(parts[0]).removingPercentEncoding ?? String(parts[0])
                    if rawKey == "p", parts.count == 2 {
                        let rawVal = String(parts[1])
                        extractedToken = rawVal.removingPercentEncoding ?? rawVal
                        break
                    }
                }
            }
            if extractedToken.isEmpty, let qItem = comps.queryItems?.first(where: { $0.name == "p" }), let val = qItem.value {
                extractedToken = val
            }

            guard isValidPairToken(extractedToken) else {
                throw APTRemoteError.invalidPairingInput("配对链接缺少合法的 #p= 令牌")
            }
            return .pairURL(originURL: originURL, pairToken: extractedToken.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        // 3. 8-char unambiguous short code
        let normalizedCode = normalizeShortCode(trimmed)
        if isValidShortCode(normalizedCode) {
            return .shortCode(normalizedCode)
        }

        throw APTRemoteError.invalidPairingInput("无法识别的配对格式（需为配对二维码 JSON、/_r/pair#p=... 链接或 8 位无歧义短码）")
    }
}
