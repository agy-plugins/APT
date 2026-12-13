import Foundation
import Security

public protocol TokenVaultProtocol: Sendable {
    func validateTokenFormat(_ token: String) -> Bool
    func saveToken(_ token: String, for hostId: UUID) throws
    func loadToken(for hostId: UUID) throws -> String?
    func deleteToken(for hostId: UUID) throws
}

public extension TokenVaultProtocol {
    func validateTokenFormat(_ token: String) -> Bool {
        KeychainTokenVault.isValidDeviceToken(token)
    }
}

public final class KeychainTokenVault: TokenVaultProtocol, Sendable {
    public static let defaultServiceName = "dev.apt.remote.device-token"
    private static let tokenPattern = "^aptr_[A-Za-z0-9_-]{24,128}$"

    private let serviceName: String

    public init(serviceName: String = KeychainTokenVault.defaultServiceName) {
        self.serviceName = serviceName
    }

    public static func isValidDeviceToken(_ token: String) -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.range(of: tokenPattern, options: .regularExpression) != nil
    }

    public func saveToken(_ token: String, for hostId: UUID) throws {
        let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isValidDeviceToken(clean) else {
            throw APTRemoteError.invalidTokenFormat
        }
        guard let data = clean.data(using: .utf8) else {
            throw APTRemoteError.invalidTokenFormat
        }

        let account = hostId.uuidString
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: account,
        ]

        var addQuery = baseQuery
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return
        }
        if addStatus == errSecDuplicateItem {
            let attrsToUpdate: [String: Any] = [
                kSecValueData as String: data,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ]
            let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attrsToUpdate as CFDictionary)
            guard updateStatus == errSecSuccess else {
                throw APTRemoteError.transport("Keychain 更新令牌失败（OSStatus \(updateStatus)）")
            }
            return
        }
        throw APTRemoteError.transport("Keychain 写入令牌失败（OSStatus \(addStatus)）")
    }

    public func loadToken(for hostId: UUID) throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: hostId.uuidString,
            kSecReturnData as String: kCFBooleanTrue as Any,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess,
              let data = result as? Data,
              let token = String(data: data, encoding: .utf8) else {
            throw APTRemoteError.transport("Keychain 读取令牌失败（OSStatus \(status)）")
        }
        guard Self.isValidDeviceToken(token) else {
            throw APTRemoteError.invalidTokenFormat
        }
        return token
    }

    public func deleteToken(for hostId: UUID) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: serviceName,
            kSecAttrAccount as String: hostId.uuidString,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status == errSecSuccess || status == errSecItemNotFound {
            return
        }
        throw APTRemoteError.transport("Keychain 删除令牌失败（OSStatus \(status)）")
    }
}

public final class InMemoryTokenVault: TokenVaultProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [UUID: String] = [:]

    public init(initialTokens: [UUID: String] = [:]) {
        self.storage = initialTokens
    }

    public func saveToken(_ token: String, for hostId: UUID) throws {
        let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard KeychainTokenVault.isValidDeviceToken(clean) else {
            throw APTRemoteError.invalidTokenFormat
        }
        lock.withLock {
            storage[hostId] = clean
        }
    }

    public func loadToken(for hostId: UUID) throws -> String? {
        lock.withLock {
            storage[hostId]
        }
    }

    public func deleteToken(for hostId: UUID) throws {
        _ = lock.withLock {
            storage.removeValue(forKey: hostId)
        }
    }

    public var count: Int {
        lock.withLock { storage.count }
    }
}
