import Foundation

public enum RemoteRole: String, Codable, Sendable, Equatable {
    case control
    case readonly

    public var displayName: String {
        switch self {
        case .control: return "完全控制"
        case .readonly: return "只读观战"
        }
    }
}

/// 对应 auth.mjs qrPayload: { v: 1, hostName, origin, pairToken, apiRev }
public struct QRPairingPayload: Codable, Sendable, Equatable {
    public let v: Int
    public let hostName: String
    public let origin: String
    public let pairToken: String
    public let apiRev: Int

    public init(v: Int, hostName: String, origin: String, pairToken: String, apiRev: Int) {
        self.v = v
        self.hostName = hostName
        self.origin = origin
        self.pairToken = pairToken
        self.apiRev = apiRev
    }
}

public struct RedeemPairingRequest: Encodable, Sendable, Equatable {
    public let pairToken: String?
    public let shortCode: String?
    public let pairId: String?
    public let deviceName: String
    public let platform: String
    public let clientMode: String

    public init(
        pairToken: String? = nil,
        shortCode: String? = nil,
        pairId: String? = nil,
        deviceName: String,
        platform: String = "ios",
        clientMode: String = "bearer"
    ) {
        self.pairToken = pairToken
        self.shortCode = shortCode
        self.pairId = pairId
        self.deviceName = deviceName
        self.platform = platform
        self.clientMode = clientMode
    }
}

public struct RemoteDeviceDTO: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let platform: String
    public let role: RemoteRole
    public let createdAt: String
    public let expiresAt: String?
    public let expiresAtMs: Int64
    public let isExpired: Bool
    public let lastSeenAt: String
    public let lastIp: String
    public let revokedAt: String?
    public let isRevoked: Bool
    public let userAgent: String

    enum CodingKeys: String, CodingKey {
        case id, name, platform, role, createdAt, expiresAt, expiresAtMs
        case isExpired, lastSeenAt, lastIp, revokedAt, isRevoked, userAgent
    }

    public init(
        id: String,
        name: String,
        platform: String = "ios",
        role: RemoteRole,
        createdAt: String = "",
        expiresAt: String? = nil,
        expiresAtMs: Int64 = 0,
        isExpired: Bool = false,
        lastSeenAt: String = "",
        lastIp: String = "",
        revokedAt: String? = nil,
        isRevoked: Bool = false,
        userAgent: String = ""
    ) {
        self.id = id
        self.name = name
        self.platform = platform
        self.role = role
        self.createdAt = createdAt
        self.expiresAt = expiresAt
        self.expiresAtMs = expiresAtMs
        self.isExpired = isExpired
        self.lastSeenAt = lastSeenAt
        self.lastIp = lastIp
        self.revokedAt = revokedAt
        self.isRevoked = isRevoked
        self.userAgent = userAgent
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.name = try c.decodeIfPresent(String.self, forKey: .name) ?? "Remote Device"
        self.platform = try c.decodeIfPresent(String.self, forKey: .platform) ?? ""
        self.role = try c.decodeIfPresent(RemoteRole.self, forKey: .role) ?? .readonly
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        self.expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.expiresAtMs = try c.decodeIfPresent(Int64.self, forKey: .expiresAtMs) ?? 0
        self.isExpired = try c.decodeIfPresent(Bool.self, forKey: .isExpired) ?? false
        self.lastSeenAt = try c.decodeIfPresent(String.self, forKey: .lastSeenAt) ?? ""
        self.lastIp = try c.decodeIfPresent(String.self, forKey: .lastIp) ?? ""
        let decodedRevokedAt = try c.decodeIfPresent(String.self, forKey: .revokedAt)
        self.revokedAt = decodedRevokedAt
        self.isRevoked = try c.decodeIfPresent(Bool.self, forKey: .isRevoked) ?? (decodedRevokedAt != nil)
        self.userAgent = try c.decodeIfPresent(String.self, forKey: .userAgent) ?? ""
    }
}

public struct RedeemPairingResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let token: String
    public let device: RemoteDeviceDTO
    public let hostName: String
    public let apiRev: Int
    public let role: RemoteRole
}

public struct HealthResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let apiVersion: String
    public let authRequired: Bool
    public let lsOnline: Bool?
    public let apiRevision: Int?
    public let hostName: String?
    public let capabilities: [String]?
    public let role: RemoteRole?
    public let deviceId: String?

    enum CodingKeys: String, CodingKey {
        case ok, apiVersion, authRequired, lsOnline, apiRevision, hostName, capabilities, role, deviceId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        self.apiVersion = try c.decodeIfPresent(String.self, forKey: .apiVersion) ?? "v1"
        self.authRequired = try c.decodeIfPresent(Bool.self, forKey: .authRequired) ?? true
        self.lsOnline = try c.decodeIfPresent(Bool.self, forKey: .lsOnline)
        self.apiRevision = try c.decodeIfPresent(Int.self, forKey: .apiRevision)
        self.hostName = try c.decodeIfPresent(String.self, forKey: .hostName)
        self.capabilities = try c.decodeIfPresent([String].self, forKey: .capabilities)
        self.role = try c.decodeIfPresent(RemoteRole.self, forKey: .role)
        self.deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId)
    }
}

public struct SessionResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let device: RemoteDeviceDTO
    public let role: RemoteRole
    public let authMode: String
    public let hostName: String
    public let apiRev: Int
}

public struct DevicesResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let devices: [RemoteDeviceDTO]
}

public struct RevokeDeviceRequest: Encodable, Sendable, Equatable {
    public let deviceId: String?
    public let selfRevoke: Bool?
    public let all: Bool?
    public let exceptCurrent: Bool?

    enum CodingKeys: String, CodingKey {
        case deviceId
        case selfRevoke = "self"
        case all
        case exceptCurrent
    }

    public init(
        deviceId: String? = nil,
        selfRevoke: Bool? = nil,
        all: Bool? = nil,
        exceptCurrent: Bool? = nil
    ) {
        self.deviceId = deviceId
        self.selfRevoke = selfRevoke
        self.all = all
        self.exceptCurrent = exceptCurrent
    }
}

public struct RevokeDeviceResponse: Decodable, Sendable, Equatable {
    public let ok: Bool
    public let revoked: Bool?
    public let deviceId: String?
    public let alreadyRevoked: Bool?
    public let selfRevoked: Bool?
    public let revokedCount: Int?
    public let device: RemoteDeviceDTO?
}
