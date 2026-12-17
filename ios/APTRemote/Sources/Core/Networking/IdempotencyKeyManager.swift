import CryptoKit
import Foundation

public actor IdempotencyKeyManager {
    public struct PendingSendRecord: Codable, Sendable, Equatable {
        public let hostId: UUID
        public let coordinatorId: String
        public let messageSha256: String
        public let clientRequestId: String
        public let createdAt: Date

        public init(
            hostId: UUID,
            coordinatorId: String,
            messageSha256: String,
            clientRequestId: String,
            createdAt: Date
        ) {
            self.hostId = hostId
            self.coordinatorId = coordinatorId
            self.messageSha256 = messageSha256
            self.clientRequestId = clientRequestId
            self.createdAt = createdAt
        }
    }

    private let storageURL: URL
    private let ttlSeconds: TimeInterval
    private var records: [String: PendingSendRecord]

    public init(storageURL: URL? = nil, ttlSeconds: TimeInterval = 60) {
        let resolvedURL: URL
        if let storageURL {
            resolvedURL = storageURL
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            let dir = appSupport.appendingPathComponent("APTRemote", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            resolvedURL = dir.appendingPathComponent("pending-idempotency.json", isDirectory: false)
        }
        self.storageURL = resolvedURL
        self.ttlSeconds = ttlSeconds
        self.records = Self.loadRecords(from: resolvedURL)
    }

    public static func normalizeMessage(_ message: String) -> String {
        message
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func computeMessageSha256(
        coordinatorId: String,
        message: String,
        attachmentDigests: [String] = []
    ) -> String {
        let normalized = normalizeMessage(message)
        let input: String
        if attachmentDigests.isEmpty {
            input = "\(coordinatorId)\u{0}\(normalized)"
        } else {
            let attJoined = attachmentDigests.joined(separator: ",")
            input = "\(coordinatorId)\u{0}\(normalized)\u{0}att:\(attJoined)"
        }
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// 相同 (hostId, coordinatorId, normalizedMessage, attachmentDigests) 在 TTL 内复用同一 clientRequestId；
    /// 正文或附件变更、或过期时立即生成全新 UUID v4，避免 409 IDEMPOTENCY_KEY_CONFLICT。
    public func resolveClientRequestId(
        hostId: UUID,
        coordinatorId: String,
        message: String,
        attachmentDigests: [String] = [],
        now: Date = Date()
    ) -> String {
        pruneExpired(now: now)
        let key = Self.storageKey(hostId: hostId, coordinatorId: coordinatorId)
        let msgHash = Self.computeMessageSha256(
            coordinatorId: coordinatorId,
            message: message,
            attachmentDigests: attachmentDigests
        )

        if let existing = records[key],
           existing.messageSha256 == msgHash,
           now.timeIntervalSince(existing.createdAt) < ttlSeconds {
            return existing.clientRequestId
        }

        let newId = UUID().uuidString.lowercased()
        let nextRecord = PendingSendRecord(
            hostId: hostId,
            coordinatorId: coordinatorId,
            messageSha256: msgHash,
            clientRequestId: newId,
            createdAt: now
        )
        records[key] = nextRecord
        persistRecords()
        return newId
    }

    public func currentRecord(hostId: UUID, coordinatorId: String) -> PendingSendRecord? {
        records[Self.storageKey(hostId: hostId, coordinatorId: coordinatorId)]
    }

    public func markDelivered(hostId: UUID, coordinatorId: String) {
        let key = Self.storageKey(hostId: hostId, coordinatorId: coordinatorId)
        if records.removeValue(forKey: key) != nil {
            persistRecords()
        }
    }

    /// 收到 409 IDEMPOTENCY_KEY_CONFLICT 时失效旧键，下次提交自动签发新 UUID
    public func invalidateOnConflict(hostId: UUID, coordinatorId: String) {
        let key = Self.storageKey(hostId: hostId, coordinatorId: coordinatorId)
        if records.removeValue(forKey: key) != nil {
            persistRecords()
        }
    }

    public func discardDraft(hostId: UUID, coordinatorId: String) {
        markDelivered(hostId: hostId, coordinatorId: coordinatorId)
    }

    private static func storageKey(hostId: UUID, coordinatorId: String) -> String {
        "\(hostId.uuidString)::\(coordinatorId)"
    }

    private func pruneExpired(now: Date) {
        let before = records.count
        records = records.filter { now.timeIntervalSince($0.value.createdAt) < ttlSeconds }
        if records.count != before {
            persistRecords()
        }
    }

    private static func loadRecords(from url: URL) -> [String: PendingSendRecord] {
        guard let data = try? Data(contentsOf: url) else { return [:] }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode([String: PendingSendRecord].self, from: data)) ?? [:]
    }

    private func persistRecords() {
        let parent = storageURL.deletingLastPathComponent()
        if !FileManager.default.fileExists(atPath: parent.path) {
            try? FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(records) else { return }
        try? data.write(to: storageURL, options: [.atomic, .completeFileProtection])
    }
}
