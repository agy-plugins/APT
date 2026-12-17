import SwiftUI

public struct AdvanceTodoSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.aptTheme) private var theme

    public let todoTitle: String
    public let lsOnline: Bool
    public let onConfirm: @MainActor (LeadingSlashCommand, String) async throws -> Void

    @State private var selectedCommand: LeadingSlashCommand = .plan
    @State private var note: String = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    public init(
        todoTitle: String,
        lsOnline: Bool,
        onConfirm: @escaping @MainActor (LeadingSlashCommand, String) async throws -> Void
    ) {
        self.todoTitle = todoTitle
        self.lsOnline = lsOnline
        self.onConfirm = onConfirm
    }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                APTSectionCard {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("待推进条目")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)
                        Text(todoTitle)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(theme.textPrimary)
                    }
                }

                if !lsOnline {
                    LSOfflineBanner(
                        hostName: "宿主机",
                        detail: "桌面端 Antigravity 离线，总控推进动作（503 LS_OFFLINE）暂不可用。"
                    )
                }

                APTSectionCard {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("前导斜杠命令")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(LeadingSlashCommand.allCases) { cmd in
                                    let isSelected = selectedCommand == cmd
                                    Button {
                                        selectedCommand = cmd
                                    } label: {
                                        Text(cmd.displayName)
                                            .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                                            .padding(.horizontal, 11)
                                            .frame(minHeight: 34)
                                            .background(Capsule().fill(isSelected ? theme.accentSolid : theme.elevated))
                                            .foregroundStyle(isSelected ? theme.accentForeground : theme.textPrimary)
                                            .frame(minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        Text("补充上下文 / 要求（可选）")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(theme.textSecondary)

                        TextEditor(text: $note)
                            .font(.system(size: 13.5))
                            .frame(minHeight: 88)
                            .scrollContentBackground(.hidden)
                            .padding(8)
                            .background(RoundedRectangle(cornerRadius: 10).fill(theme.elevated))
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(theme.border, lineWidth: 1))
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.danger)
                }

                Spacer()
            }
            .padding(16)
            .background(theme.canvas.ignoresSafeArea())
            .navigationTitle("推进待办至总控")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("发送推进") {
                        Task { await submit() }
                    }
                    .disabled(isSubmitting || !lsOnline)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func submit() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            try await onConfirm(selectedCommand, note)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
