import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@MainActor
public struct LiquidGlassComposerView: View {
    @Environment(\.aptTheme) private var theme

    @Binding public var text: String
    @Binding public var selectedSlash: LeadingSlashCommand
    @Binding public var attachments: [DraftAttachment]
    public let sideThreads: [RemoteSideThreadDTO]
    public let placeholder: String
    public let isControlRole: Bool
    public let inputDisabled: Bool
    public let sendDisabledReason: String?
    public let isSending: Bool
    public let showSlashCommands: Bool
    public let onSend: () -> Void
    public let onSelectSideThread: (RemoteSideThreadDTO) -> Void
    public let onDispatchThread: (() -> Void)?
    public let onAttachmentError: (String) -> Void

    @State private var isPhotosPickerPresented = false
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var isCameraPresented = false
    @State private var isCameraUnavailableAlert = false
    @State private var isFileImporterPresented = false

    public init(
        text: Binding<String>,
        selectedSlash: Binding<LeadingSlashCommand>,
        attachments: Binding<[DraftAttachment]>,
        sideThreads: [RemoteSideThreadDTO] = [],
        placeholder: String = "Ask anything...",
        isControlRole: Bool,
        inputDisabled: Bool,
        sendDisabledReason: String? = nil,
        isSending: Bool,
        showSlashCommands: Bool = true,
        onSend: @escaping () -> Void,
        onSelectSideThread: @escaping (RemoteSideThreadDTO) -> Void = { _ in },
        onDispatchThread: (() -> Void)? = nil,
        onAttachmentError: @escaping (String) -> Void = { _ in }
    ) {
        self._text = text
        self._selectedSlash = selectedSlash
        self._attachments = attachments
        self.sideThreads = sideThreads
        self.placeholder = placeholder
        self.isControlRole = isControlRole
        self.inputDisabled = inputDisabled
        self.sendDisabledReason = sendDisabledReason
        self.isSending = isSending
        self.showSlashCommands = showSlashCommands
        self.onSend = onSend
        self.onSelectSideThread = onSelectSideThread
        self.onDispatchThread = onDispatchThread
        self.onAttachmentError = onAttachmentError
    }

    private var remainingAttachmentSlots: Int {
        max(0, AttachmentPayloadBuilder.maxAttachmentCount - attachments.count)
    }

    private var hasDraftContent: Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    private var sendDisabled: Bool {
        !isControlRole || inputDisabled || isSending || !hasDraftContent
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !sideThreads.isEmpty || (isControlRole && showSlashCommands) {
                sideChatsAndSlashStrip
            }

            if !attachments.isEmpty {
                ComposerAttachmentsPreviewStrip(attachments: attachments) { removedId in
                    withAnimation(.easeInOut(duration: 0.16)) {
                        attachments.removeAll { $0.id == removedId }
                    }
                }
                .equatable()
            }

            composerCapsule
        }
        .photosPicker(
            isPresented: $isPhotosPickerPresented,
            selection: $selectedPhotoItems,
            maxSelectionCount: max(1, remainingAttachmentSlots),
            matching: .images
        )
        .onChange(of: selectedPhotoItems) { _, newItems in
            guard !newItems.isEmpty else { return }
            let itemsToLoad = newItems
            selectedPhotoItems = []
            Task { await loadPickedPhotos(itemsToLoad) }
        }
        .sheet(isPresented: $isCameraPresented) {
            CameraCapturePicker(
                onImageCaptured: { data in
                    isCameraPresented = false
                    let filename = "camera_\(Int(Date().timeIntervalSince1970)).jpg"
                    Task {
                        await prepareAndAppendImage(data: data, name: filename)
                    }
                },
                onCancel: {
                    isCameraPresented = false
                }
            )
            .ignoresSafeArea()
        }
        .fileImporter(
            isPresented: $isFileImporterPresented,
            allowedContentTypes: [.pdf, .plainText, .sourceCode, .json, .data, .image, .movie],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .failure(let err):
                onAttachmentError("选取文件失败：\(err.localizedDescription)")
            case .success(let urls):
                Task { await importFiles(urls) }
            }
        }
        .alert("当前设备不支持相机拍照", isPresented: $isCameraUnavailableAlert) {
            Button("从相册选择") { isPhotosPickerPresented = true }
            Button("取消", role: .cancel) {}
        } message: {
            Text("模拟器或当前设备无可用摄像头，您可以直接从相册或本地文件中选取附件。")
        }
    }

    private var sideChatsAndSlashStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 12) {
                if !sideThreads.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "bubble.left.and.bubble.right")
                            .font(.system(size: 11.5))
                        Text("Side chats")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .foregroundStyle(theme.textMuted)

                    ForEach(sideThreads) { th in
                        Button {
                            onSelectSideThread(th)
                        } label: {
                            HStack(spacing: 5) {
                                if th.status.lowercased() == "running" {
                                    LivePulseDot(color: theme.ok, isAnimating: true, size: 5)
                                }
                                Text(th.localId)
                                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(theme.accent)
                                if !th.title.isEmpty && th.title != th.localId {
                                    Text(th.title)
                                        .font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(theme.textPrimary)
                                        .lineLimit(1)
                                        .frame(maxWidth: 140, alignment: .leading)
                                }
                            }
                            .frame(minHeight: 44)
                            .padding(.horizontal, 4)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }

                if isControlRole && showSlashCommands && selectedSlash != .none {
                    Button {
                        selectedSlash = .none
                    } label: {
                        HStack(spacing: 4) {
                            Text(selectedSlash.badgeLabel)
                                .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                            Image(systemName: "xmark")
                                .font(.system(size: 9.5, weight: .bold))
                        }
                        .foregroundStyle(theme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(theme.accentSoft))
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(inputDisabled)
                }
            }
            .padding(.horizontal, 4)
        }
    }

    private var composerCapsule: some View {
        HStack(alignment: .bottom, spacing: 4) {
            if isControlRole {
                Menu {
                    Button {
                        if remainingAttachmentSlots <= 0 {
                            onAttachmentError(AttachmentValidationError.tooManyAttachments(limit: AttachmentPayloadBuilder.maxAttachmentCount).localizedDescription)
                        } else {
                            isPhotosPickerPresented = true
                        }
                    } label: {
                        Label("从相册选图（自动压缩）", systemImage: "photo.on.rectangle.angled")
                    }

                    Button {
                        if remainingAttachmentSlots <= 0 {
                            onAttachmentError(AttachmentValidationError.tooManyAttachments(limit: AttachmentPayloadBuilder.maxAttachmentCount).localizedDescription)
                        } else if UIImagePickerController.isSourceTypeAvailable(.camera) {
                            isCameraPresented = true
                        } else {
                            isCameraUnavailableAlert = true
                        }
                    } label: {
                        Label("拍照上传", systemImage: "camera")
                    }

                    Button {
                        if remainingAttachmentSlots <= 0 {
                            onAttachmentError(AttachmentValidationError.tooManyAttachments(limit: AttachmentPayloadBuilder.maxAttachmentCount).localizedDescription)
                        } else {
                            isFileImporterPresented = true
                        }
                    } label: {
                        Label("选取文件 / PDF / 代码", systemImage: "doc.badge.plus")
                    }

                    if showSlashCommands {
                        Menu {
                            ForEach([LeadingSlashCommand.goal, .plan, .grillMe]) { cmd in
                                Button {
                                    selectedSlash = (selectedSlash == cmd) ? .none : cmd
                                } label: {
                                    if selectedSlash == cmd {
                                        Label(cmd.badgeLabel, systemImage: "checkmark")
                                    } else {
                                        Text(cmd.badgeLabel)
                                    }
                                }
                            }
                        } label: {
                            Label(
                                selectedSlash == .none ? "斜杠模式 (/goal, /plan)" : "模式：\(selectedSlash.badgeLabel)",
                                systemImage: "command"
                            )
                        }
                    }

                    if let onDispatchThread {
                        Divider()
                        Button(action: onDispatchThread) {
                            Label("派发新工作线程", systemImage: "bolt.horizontal.circle")
                        }
                    }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 18, weight: .regular))
                        .foregroundStyle(theme.textPrimary)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .disabled(inputDisabled || isSending)
                .accessibilityLabel("添加附件、斜杠模式或派发线程")
            }

            TextField(sendDisabledReason ?? placeholder, text: $text, axis: .vertical)
                .lineLimit(1...5)
                .font(.system(size: 15.5))
                .foregroundStyle(theme.textPrimary)
                .disabled(!isControlRole || inputDisabled)
                .padding(.vertical, 9)
                .frame(minHeight: 44)

            Button(action: onSend) {
                ZStack {
                    Circle()
                        .fill(sendDisabled ? theme.elevated : theme.accentSolid)
                        .frame(width: 34, height: 34)
                    if isSending {
                        ProgressView()
                            .scaleEffect(0.7)
                            .tint(theme.accentForeground)
                    } else {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(sendDisabled ? theme.textMuted : theme.accentForeground)
                    }
                }
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(sendDisabled)
            .accessibilityLabel("发送消息")
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .aptLiquidGlassRoundedRect(
            cornerRadius: 26,
            fallbackFill: theme.card,
            fallbackBorder: theme.strongBorder
        )
        .shadow(color: Color.black.opacity(theme.isDark ? 0.30 : 0.08), radius: 14, x: 0, y: 4)
    }

    private func loadPickedPhotos(_ items: [PhotosPickerItem]) async {
        for (idx, item) in items.enumerated() {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    continue
                }
                let filename = "photo_\(Int(Date().timeIntervalSince1970))_\(idx + 1).jpg"
                await prepareAndAppendImage(data: data, name: filename)
            } catch {
                onAttachmentError("读取相册图片失败：\(error.localizedDescription)")
            }
        }
    }

    private func prepareAndAppendImage(data: Data, name: String) async {
        do {
            let draft = try await Task.detached(priority: .userInitiated) {
                try AttachmentPayloadBuilder.prepareImageDraft(from: data, preferredName: name)
            }.value
            LocalThumbnailCache.shared.warm(forKey: draft.sha256Digest, thumbnailData: draft.previewImageData)
            var next = attachments
            next.append(draft)
            try AttachmentPayloadBuilder.validateDrafts(next)
            attachments = next
        } catch {
            onAttachmentError(error.localizedDescription)
        }
    }

    private func importFiles(_ urls: [URL]) async {
        var working = attachments
        for url in urls {
            do {
                let draft = try await Task.detached(priority: .userInitiated) {
                    try AttachmentPayloadBuilder.prepareFileDraft(from: url)
                }.value
                if draft.category == .image {
                    LocalThumbnailCache.shared.warm(forKey: draft.sha256Digest, thumbnailData: draft.previewImageData)
                }
                working = try AttachmentPayloadBuilder.appendValidatedDraft(draft, to: working)
            } catch {
                onAttachmentError(error.localizedDescription)
                break
            }
        }
        attachments = working
    }
}

@MainActor
private struct ComposerAttachmentsPreviewStrip: View, Equatable {
    @Environment(\.aptTheme) private var theme

    let attachments: [DraftAttachment]
    let onRemove: @MainActor (UUID) -> Void

    nonisolated static func == (lhs: ComposerAttachmentsPreviewStrip, rhs: ComposerAttachmentsPreviewStrip) -> Bool {
        lhs.attachments == rhs.attachments
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(attachments) { att in
                    ZStack(alignment: .topTrailing) {
                        if let imgData = att.previewImageData, !imgData.isEmpty {
                            CachedLocalThumbnailView(cacheKey: att.sha256Digest, imageData: imgData)
                                .frame(width: 54, height: 54)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .strokeBorder(theme.border, lineWidth: 0.75)
                                )
                        } else {
                            VStack(spacing: 3) {
                                Image(systemName: att.category.systemImage)
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(att.category.pillForeground(isDark: theme.isDark))
                                Text(att.name)
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(theme.textPrimary)
                                    .lineLimit(1)
                                Text(att.formattedSize)
                                    .font(.system(size: 8.5))
                                    .foregroundStyle(theme.textMuted)
                            }
                            .frame(width: 72, height: 54)
                            .padding(.horizontal, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(att.category.pillBackground(isDark: theme.isDark))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(theme.border, lineWidth: 0.75)
                            )
                        }

                        Button {
                            onRemove(att.id)
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 16))
                                .foregroundStyle(Color.white, Color.black.opacity(0.75))
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Circle())
                        }
                        .offset(x: 16, y: -16)
                        .accessibilityLabel("移除附件 \(att.name)")
                    }
                    .padding(.top, 6)
                    .padding(.trailing, 6)
                }
            }
            .padding(.horizontal, 4)
        }
    }
}

private struct CameraCapturePicker: UIViewControllerRepresentable {
    let onImageCaptured: @MainActor (Data) -> Void
    let onCancel: @MainActor () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onImageCaptured: onImageCaptured, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onImageCaptured: @MainActor (Data) -> Void
        let onCancel: @MainActor () -> Void

        init(
            onImageCaptured: @escaping @MainActor (Data) -> Void,
            onCancel: @escaping @MainActor () -> Void
        ) {
            self.onImageCaptured = onImageCaptured
            self.onCancel = onCancel
        }

        nonisolated func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            let jpegData = (info[.originalImage] as? UIImage)?.jpegData(compressionQuality: 0.88)
            Task { @MainActor [weak self] in
                guard let self else { return }
                if let jpegData {
                    self.onImageCaptured(jpegData)
                } else {
                    self.onCancel()
                }
            }
        }

        nonisolated func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            Task { @MainActor [weak self] in
                self?.onCancel()
            }
        }
    }
}
