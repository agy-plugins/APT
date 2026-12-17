import CryptoKit
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

public struct DraftAttachment: Identifiable, Sendable, Equatable {
    public let id: UUID
    public let name: String
    public let mimeType: String
    public let rawData: Data
    public let category: HostFileCategory
    public let previewImageData: Data?
    public let sha256Digest: String

    public init(
        id: UUID = UUID(),
        name: String,
        mimeType: String,
        rawData: Data,
        category: HostFileCategory? = nil,
        previewImageData: Data? = nil
    ) {
        self.id = id
        self.name = name
        self.mimeType = mimeType
        self.rawData = rawData
        self.category = category ?? HostFileCategory.infer(uri: name, mimeType: mimeType, name: name)
        self.previewImageData = previewImageData
        let digest = SHA256.hash(data: rawData)
        self.sha256Digest = digest.map { String(format: "%02x", $0) }.joined()
    }

    public var formattedSize: String {
        ByteCountFormatter.string(fromByteCount: Int64(rawData.count), countStyle: .file)
    }

    public var dataUrl: String {
        "data:\(mimeType);base64,\(rawData.base64EncodedString())"
    }
}

public enum AttachmentValidationError: Error, LocalizedError, Equatable, Sendable {
    case tooManyAttachments(limit: Int)
    case singleFileTooLarge(name: String, maxBytes: Int)
    case totalSizeTooLarge(maxBytes: Int)
    case unreadableFile(name: String)

    public var errorDescription: String? {
        switch self {
        case .tooManyAttachments(let limit):
            return "单次最多附加 \(limit) 个文件，请先移除部分附件后再添加。"
        case .singleFileTooLarge(let name, let maxBytes):
            let mb = maxBytes / (1024 * 1024)
            return "「\(name)」超过单文件 \(mb) MB 限制，请压缩或裁剪后重试。"
        case .totalSizeTooLarge(let maxBytes):
            let mb = maxBytes / (1024 * 1024)
            return "已选附件总大小超过 \(mb) MB 限制，请移除部分附件后再添加。"
        case .unreadableFile(let name):
            return "无法读取或编码文件「\(name)」。"
        }
    }
}

public enum AttachmentPayloadBuilder {
    public static let maxAttachmentCount = 5
    public static let maxSingleFileBytes = 4 * 1024 * 1024
    public static let maxTotalBytes = 8 * 1024 * 1024
    public static let maxRequestBodyBytes = 12 * 1024 * 1024
    public static let imageCompressionTargetBytes = 3_500_000
    public static let thumbnailMaxPixelSize: CGFloat = 720

    public static func validateDrafts(_ drafts: [DraftAttachment]) throws {
        guard drafts.count <= maxAttachmentCount else {
            throw AttachmentValidationError.tooManyAttachments(limit: maxAttachmentCount)
        }
        var total = 0
        for item in drafts {
            guard item.rawData.count <= maxSingleFileBytes else {
                throw AttachmentValidationError.singleFileTooLarge(name: item.name, maxBytes: maxSingleFileBytes)
            }
            total += item.rawData.count
            guard total <= maxTotalBytes else {
                throw AttachmentValidationError.totalSizeTooLarge(maxBytes: maxTotalBytes)
            }
        }
    }

    public static func buildUploadDTOs(from drafts: [DraftAttachment]) throws -> [RemoteAttachmentUploadDTO] {
        try validateDrafts(drafts)
        return drafts.map { draft in
            RemoteAttachmentUploadDTO(
                name: draft.name,
                mimeType: draft.mimeType,
                dataUrl: draft.dataUrl
            )
        }
    }

    public static func prepareImageDraft(
        from imageData: Data,
        preferredName: String,
        targetMaxBytes: Int = imageCompressionTargetBytes
    ) throws -> DraftAttachment {
        let baseName = normalizedImageFileName(preferredName)
        if let uiImage = UIImage(data: imageData) {
            if isPNGData(imageData), imageData.count <= targetMaxBytes {
                let thumbData = makeThumbnailData(from: imageData) ?? imageData
                return DraftAttachment(
                    name: baseName.hasSuffix(".png") ? baseName : replaceExtension(baseName, with: "png"),
                    mimeType: "image/png",
                    rawData: imageData,
                    category: .image,
                    previewImageData: thumbData
                )
            }
            if let compressed = compressUIImageToJPEG(uiImage, maxBytes: targetMaxBytes) {
                let jpegName = replaceExtension(baseName, with: "jpg")
                let thumbData = makeThumbnailData(from: compressed) ?? compressed
                return DraftAttachment(
                    name: jpegName,
                    mimeType: "image/jpeg",
                    rawData: compressed,
                    category: .image,
                    previewImageData: thumbData
                )
            }
        }

        // Fallback if already JPEG/PNG under limit
        guard imageData.count <= maxSingleFileBytes else {
            throw AttachmentValidationError.singleFileTooLarge(name: baseName, maxBytes: maxSingleFileBytes)
        }
        let mime = isPNGData(imageData) ? "image/png" : "image/jpeg"
        let thumbData = makeThumbnailData(from: imageData) ?? imageData
        return DraftAttachment(
            name: baseName,
            mimeType: mime,
            rawData: imageData,
            category: .image,
            previewImageData: thumbData
        )
    }

    public static func decodeThumbnailImage(
        from imageData: Data,
        maxPixelSize: CGFloat = thumbnailMaxPixelSize
    ) -> UIImage? {
        guard !imageData.isEmpty else { return nil }
        let requestedMax = max(1, Int(maxPixelSize.rounded()))
        if let source = CGImageSourceCreateWithData(imageData as CFData, nil) {
            var effectiveMax = requestedMax
            if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
               let pixelW = (props[kCGImagePropertyPixelWidth as String] as? NSNumber)?.intValue,
               let pixelH = (props[kCGImagePropertyPixelHeight as String] as? NSNumber)?.intValue,
               pixelW > 0, pixelH > 0 {
                effectiveMax = min(max(pixelW, pixelH), requestedMax)
            }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: max(1, effectiveMax)
            ]
            if let cgThumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                return UIImage(cgImage: cgThumb)
            }
        }
        guard let fallback = UIImage(data: imageData) else { return nil }
        return resizeIfNeeded(fallback, maxDimension: maxPixelSize)
    }

    public static func makeThumbnailData(
        from imageData: Data,
        maxPixelSize: CGFloat = thumbnailMaxPixelSize
    ) -> Data? {
        guard let thumb = decodeThumbnailImage(from: imageData, maxPixelSize: maxPixelSize) else {
            return nil
        }
        if isPNGData(imageData),
           let cgImage = thumb.cgImage,
           cgImage.alphaInfo != .none,
           cgImage.alphaInfo != .noneSkipFirst,
           cgImage.alphaInfo != .noneSkipLast,
           let png = thumb.pngData(),
           png.count <= 160 * 1024 {
            return png
        }
        return thumb.jpegData(compressionQuality: 0.82) ?? thumb.pngData()
    }

    public static func prepareFileDraft(from fileURL: URL) throws -> DraftAttachment {
        let fileName = fileURL.lastPathComponent.isEmpty ? "attachment" : fileURL.lastPathComponent
        let needsStop = fileURL.startAccessingSecurityScopedResource()
        defer {
            if needsStop { fileURL.stopAccessingSecurityScopedResource() }
        }
        let mime = inferMimeType(for: fileURL)
        let category = HostFileCategory.infer(uri: fileURL.absoluteString, mimeType: mime, name: fileName)
        if let resourceValues = try? fileURL.resourceValues(forKeys: [.fileSizeKey]),
           let fileSize = resourceValues.fileSize {
            if category == .image {
                // 防止超巨型原图（> 50 MB）一次性读入导致主线程/内存峰值异常
                guard fileSize <= 50 * 1024 * 1024 else {
                    throw AttachmentValidationError.singleFileTooLarge(name: fileName, maxBytes: maxSingleFileBytes)
                }
            } else {
                guard fileSize <= maxSingleFileBytes else {
                    throw AttachmentValidationError.singleFileTooLarge(name: fileName, maxBytes: maxSingleFileBytes)
                }
            }
        }
        guard let data = try? Data(contentsOf: fileURL) else {
            throw AttachmentValidationError.unreadableFile(name: fileName)
        }
        if category == .image {
            return try prepareImageDraft(from: data, preferredName: fileName)
        }
        guard data.count <= maxSingleFileBytes else {
            throw AttachmentValidationError.singleFileTooLarge(name: fileName, maxBytes: maxSingleFileBytes)
        }
        return DraftAttachment(
            name: fileName,
            mimeType: mime,
            rawData: data,
            category: category,
            previewImageData: nil
        )
    }

    public static func appendValidatedDraft(
        _ draft: DraftAttachment,
        to existing: [DraftAttachment]
    ) throws -> [DraftAttachment] {
        let candidate = existing + [draft]
        try validateDrafts(candidate)
        return candidate
    }

    public static func inferMimeType(for url: URL) -> String {
        let ext = url.pathExtension.lowercased()
        if !ext.isEmpty, let utType = UTType(filenameExtension: ext), let preferred = utType.preferredMIMEType {
            return preferred
        }
        switch ext {
        case "md", "markdown": return "text/markdown"
        case "sql": return "application/sql"
        case "swift", "mjs", "js", "ts", "py", "rs", "go", "sh": return "text/plain"
        case "json": return "application/json"
        case "pdf": return "application/pdf"
        default: return "application/octet-stream"
        }
    }

    private static func compressUIImageToJPEG(_ image: UIImage, maxBytes: Int) -> Data? {
        var working = resizeIfNeeded(image, maxDimension: 2560)
        let qualities: [CGFloat] = [0.88, 0.76, 0.64, 0.50, 0.38]
        for q in qualities {
            if let data = working.jpegData(compressionQuality: q), data.count <= maxBytes {
                return data
            }
        }
        working = resizeIfNeeded(working, maxDimension: 1600)
        for q in [0.72, 0.55, 0.40, 0.28] as [CGFloat] {
            if let data = working.jpegData(compressionQuality: q), data.count <= maxBytes {
                return data
            }
        }
        return nil
    }

    private static func resizeIfNeeded(_ image: UIImage, maxDimension: CGFloat) -> UIImage {
        let size = image.size
        let maxSide = max(size.width, size.height)
        guard maxSide > maxDimension, maxSide > 0 else { return image }
        let ratio = maxDimension / maxSide
        let targetSize = CGSize(width: floor(size.width * ratio), height: floor(size.height * ratio))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }

    private static func isPNGData(_ data: Data) -> Bool {
        let pngSig: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
        guard data.count >= pngSig.count else { return false }
        return Array(data.prefix(pngSig.count)) == pngSig
    }

    private static func normalizedImageFileName(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "photo.jpg" : trimmed
    }

    private static func replaceExtension(_ name: String, with ext: String) -> String {
        let ns = name as NSString
        let stem = ns.deletingPathExtension
        let cleanStem = stem.isEmpty ? "photo" : stem
        return "\(cleanStem).\(ext)"
    }
}

@MainActor
public final class LocalThumbnailCache {
    public static let shared = LocalThumbnailCache()

    private let cache = NSCache<NSString, UIImage>()
    public private(set) var decodeCount: Int = 0

    public init(countLimit: Int = 32, totalCostLimit: Int = 32 * 1024 * 1024) {
        cache.countLimit = countLimit
        cache.totalCostLimit = totalCostLimit
    }

    public func cachedImage(forKey key: String) -> UIImage? {
        guard !key.isEmpty else { return nil }
        return cache.object(forKey: key as NSString)
    }

    public func store(_ image: UIImage, forKey key: String) {
        guard !key.isEmpty else { return }
        let pixelW = image.cgImage.map { CGFloat($0.width) } ?? (image.size.width * image.scale)
        let pixelH = image.cgImage.map { CGFloat($0.height) } ?? (image.size.height * image.scale)
        let cost = max(1, Int(pixelW * pixelH * 4))
        cache.setObject(image, forKey: key as NSString, cost: cost)
    }

    public func warm(
        forKey key: String,
        thumbnailData data: Data?,
        maxPixelSize: CGFloat = AttachmentPayloadBuilder.thumbnailMaxPixelSize
    ) {
        let _ = image(forKey: key, fallbackData: data, maxPixelSize: maxPixelSize)
    }

    @discardableResult
    public func image(
        forKey key: String,
        fallbackData data: Data?,
        maxPixelSize: CGFloat = AttachmentPayloadBuilder.thumbnailMaxPixelSize
    ) -> UIImage? {
        let resolvedKey = key.isEmpty ? "data:\(data?.count ?? 0)" : key
        if let cached = cache.object(forKey: resolvedKey as NSString) {
            return cached
        }
        guard let data, !data.isEmpty,
              let decoded = AttachmentPayloadBuilder.decodeThumbnailImage(from: data, maxPixelSize: maxPixelSize) else {
            return nil
        }
        decodeCount += 1
        store(decoded, forKey: resolvedKey)
        return decoded
    }

    public func removeAll() {
        cache.removeAllObjects()
    }
}
