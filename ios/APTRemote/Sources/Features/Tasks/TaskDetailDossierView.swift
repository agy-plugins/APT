import SwiftUI
import UIKit

@MainActor
public struct TaskDetailDossierView: View {
    @Environment(\.aptTheme) private var theme

    public let host: HostProfile
    public let scopeKey: String
    public let coordinatorId: String
    public let taskId: String
    public let store: MultiHostStore
    public let router: AppRouter

    @State private var viewModel: TaskDossierViewModel
    @State private var selectedSection: DossierSection = .todos
    @State private var newTodoText: String = ""
    @State private var advanceTargetTodo: TaskTodoItemDTO? = nil
    @State private var copiedToast: String? = nil
    @State private var confirmArchiveWithThreads = false

    public enum DossierSection: String, CaseIterable, Identifiable {
        case todos = "路线图待办"
        case threads = "关联线程"
        case docs = "文档"
        public var id: String { rawValue }
    }

    public init(
        host: HostProfile,
        scopeKey: String,
        coordinatorId: String,
        taskId: String,
        store: MultiHostStore,
        router: AppRouter
    ) {
        self.host = host
        self.scopeKey = scopeKey
        self.coordinatorId = coordinatorId
        self.taskId = taskId
        self.store = store
        self.router = router
        let initLs = store.snapshotsByHostId[host.id]?.lsOnline ?? true
        self._viewModel = State(
            initialValue: TaskDossierViewModel(
                host: host,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                taskId: taskId,
                initialLsOnline: initLs,
                client: store.client
            )
        )
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !viewModel.lsOnline {
                    LSOfflineBanner(
                        hostName: host.name,
                        detail: "纯本地档案操作（勾选/新增待办、完成/重启/归档任务、派发 Codex/Claude）仍可正常使用；AI 刷新与总控推进已禁用。"
                    )
                }

                if let banner = viewModel.statusBannerMessage {
                    APTSectionCard(borderColor: theme.accent.opacity(0.4), background: theme.accentSoft) {
                        Text(banner)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textPrimary)
                    }
                }

                if let err = viewModel.errorMessage {
                    APTSectionCard(borderColor: theme.danger.opacity(0.4), background: theme.dangerSoft) {
                        Text(err)
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.danger)
                    }
                }

                summaryCard

                Picker("档案分段", selection: $selectedSection) {
                    ForEach(DossierSection.allCases) { sec in
                        Text(sec.rawValue).tag(sec)
                    }
                }
                .pickerStyle(.segmented)

                switch selectedSection {
                case .todos:
                    todosSection
                case .threads:
                    threadsSection
                case .docs:
                    docsSection
                }
            }
            .padding(16)
            .padding(.bottom, 40)
            .containerRelativeFrame(.horizontal, alignment: .topLeading)
        }
        .background(theme.canvas.ignoresSafeArea())
        .overlay(alignment: .top) {
            if let copiedToast {
                HStack(spacing: 6) {
                    Image(systemName: "doc.on.clipboard")
                        .font(.system(size: 11.5))
                    Text(copiedToast)
                        .font(.system(size: 12, weight: .medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                .foregroundStyle(theme.ok)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .aptLiquidGlassCapsule(fallbackFill: theme.card, fallbackBorder: theme.border)
                .padding(.top, 10)
                .padding(.horizontal, 16)
                .task(id: copiedToast) {
                    try? await Task.sleep(for: .seconds(2.0))
                    self.copiedToast = nil
                }
            }
        }
        .navigationTitle(viewModel.task?.localId ?? taskId)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if viewModel.isControlRole {
                    Button {
                        router.presentDispatchSheet(
                            context: DispatchSheetContext(
                                hostId: host.id,
                                scopeKey: scopeKey,
                                coordinatorId: coordinatorId,
                                projectName: viewModel.task?.projectName ?? host.name,
                                taskId: viewModel.task?.taskKey ?? taskId
                            )
                        )
                    } label: {
                        Image(systemName: "plus.circle")
                    }
                    .accessibilityLabel("派发绑定线程")

                    Menu {
                        if viewModel.task?.status != .completed {
                            Button {
                                Task { await viewModel.performTaskLifecycle(action: .complete) }
                            } label: {
                                Label("标记完成", systemImage: "checkmark.circle")
                            }
                        } else {
                            Button {
                                Task { await viewModel.performTaskLifecycle(action: .reopen) }
                            } label: {
                                Label("重新开启", systemImage: "arrow.uturn.backward.circle")
                            }
                        }

                        Button {
                            Task { await viewModel.refreshByCoordinator() }
                        } label: {
                            Label("让总控刷新档案", systemImage: "sparkles")
                        }
                        .disabled(!viewModel.canRunCoordinatorActions)

                        Divider()

                        Button(role: .destructive) {
                            Task { await viewModel.performTaskLifecycle(action: .archive, archiveThreads: false) }
                        } label: {
                            Label("归档任务（保留线程）", systemImage: "archivebox")
                        }

                        Button(role: .destructive) {
                            confirmArchiveWithThreads = true
                        } label: {
                            Label("归档任务并清理关联线程", systemImage: "archivebox.fill")
                        }
                        .disabled(!viewModel.lsOnline)
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }

                Button {
                    let project = store.snapshotsByHostId[host.id]?.projects.first { $0.scopeKey == scopeKey }
                    router.openBoardInspector(
                        context: BoardFocusContext(
                            hostId: host.id,
                            scopeKey: scopeKey,
                            coordinatorId: coordinatorId,
                            workspacePath: project?.workspacePath ?? scopeKey,
                            projectName: project?.projectName ?? viewModel.task?.projectName ?? host.name
                        )
                    )
                } label: {
                    Image(systemName: "rectangle.3.group")
                }
                .accessibilityLabel("在看板打开")
            }
        }
        .task {
            await viewModel.loadDossier()
        }
        .refreshable {
            await viewModel.loadDossier()
        }
        .sheet(item: $advanceTargetTodo) { todo in
            AdvanceTodoSheet(
                todoTitle: todo.text,
                lsOnline: viewModel.lsOnline
            ) { command, note in
                let ok = await viewModel.advanceTodos(todos: [todo], command: command, note: note)
                if !ok, let err = viewModel.errorMessage {
                    throw APTRemoteError.serverError(statusCode: 400, code: "advance_failed", message: err, envelope: nil)
                }
            }
        }
        .alert("归档任务并尝试清理关联线程？", isPresented: $confirmArchiveWithThreads) {
            Button("确认归档", role: .destructive) {
                Task { await viewModel.performTaskLifecycle(action: .archive, archiveThreads: true) }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将归档当前任务容器，并请求宿主机归档其名下处于空闲状态的关联工作线程。")
        }
    }

    private var formattedSummaryIssue: FormattedIssueRef? {
        guard let task = viewModel.task else { return nil }
        let formatted = TaskIssueRefFormatter.format(task.issueRef)
        return formatted.displayText.isEmpty ? nil : formatted
    }

    private var summaryCard: some View {
        APTSectionCard {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    if let projectName = viewModel.task?.projectName, !projectName.isEmpty {
                        APTStatusPill(projectName, tone: .neutral)
                            .layoutPriority(1)
                    }
                    if let status = viewModel.task?.status {
                        APTStatusPill(status.displayName, tone: status == .completed ? .ok : .accent)
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(3)
                    }
                    Spacer(minLength: 4)
                    if let sha = viewModel.dossier?.contentSha256, !sha.isEmpty {
                        Text(String(sha.prefix(8)))
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.textMuted)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .layoutPriority(3)
                    }
                }

                if let formattedIssue = formattedSummaryIssue {
                    if let externalURL = formattedIssue.externalURL {
                        Button {
                            router.openExternalWebURL(externalURL)
                        } label: {
                            APTStatusPill(
                                formattedIssue.displayText,
                                tone: .accent,
                                systemImage: "link",
                                isMonospaced: true,
                                truncationMode: .middle
                            )
                            .frame(minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.vertical, -6)
                        .accessibilityLabel("打开外部关联链接：\(formattedIssue.displayText)")
                    } else {
                        APTStatusPill(
                            formattedIssue.displayText,
                            tone: .neutral,
                            isMonospaced: true,
                            truncationMode: .middle
                        )
                    }
                }

                Text(viewModel.task?.title ?? "加载任务档案中…")
                    .font(.system(size: 16.5, weight: .bold))
                    .foregroundStyle(theme.textPrimary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)

                if let summary = viewModel.task?.summary, !summary.isEmpty {
                    Text(summary)
                        .font(.system(size: 13))
                        .foregroundStyle(theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let rm = viewModel.dossier?.roadmapSummary ?? viewModel.task?.roadmapSummary, rm.total > 0 {
                    HStack {
                        Text("待办完成度：\(rm.done) / \(rm.total)")
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(theme.textSecondary)
                        Spacer()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var todosSection: some View {
        if let dossier = viewModel.dossier, !dossier.exists {
            APTSectionCard {
                VStack(alignment: .leading, spacing: 10) {
                    Text("尚未初始化任务档案文件")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    Text("只读浏览不会自动在宿主机磁盘创建文件；控制端可随时初始化 .agents/tasks 档案以记录路线图待办。")
                        .font(.system(size: 12.5))
                        .foregroundStyle(theme.textSecondary)
                    if viewModel.canMutateOfflineSafe {
                        Button("初始化档案文件") {
                            Task { await viewModel.initDossierIfMissing() }
                        }
                        .font(.system(size: 13, weight: .semibold))
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(Capsule().fill(theme.accentSolid))
                        .foregroundStyle(theme.accentForeground)
                    }
                }
            }
        } else {
            let todos = viewModel.dossier?.todos ?? []
            VStack(alignment: .leading, spacing: 10) {
                if todos.isEmpty {
                    APTSectionCard {
                        Text("当前路线图暂无待办条目。")
                            .font(.system(size: 13))
                            .foregroundStyle(theme.textSecondary)
                    }
                } else {
                    APTSectionCard(padding: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(todos.enumerated()), id: \.element.id) { idx, todo in
                                HStack(alignment: .center, spacing: 6) {
                                    Button {
                                        guard viewModel.canMutateOfflineSafe else { return }
                                        let gen = UIImpactFeedbackGenerator(style: .light)
                                        gen.impactOccurred()
                                        Task { await viewModel.toggleTodo(todo) }
                                    } label: {
                                        Image(systemName: todo.checked ? "checkmark.square.fill" : "square")
                                            .font(.system(size: 19))
                                            .foregroundStyle(todo.checked ? theme.ok : theme.textSecondary)
                                            .frame(minWidth: 44, minHeight: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!viewModel.canMutateOfflineSafe || viewModel.isMutating)

                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(todo.text)
                                            .font(.system(size: 13.5))
                                            .strikethrough(todo.checked)
                                            .foregroundStyle(todo.checked ? theme.textMuted : theme.textPrimary)
                                            .fixedSize(horizontal: false, vertical: true)
                                        if let sec = todo.sectionHeading, !sec.isEmpty {
                                            Text(sec)
                                                .font(.system(size: 11))
                                                .foregroundStyle(theme.textMuted)
                                        }
                                    }
                                    .padding(.vertical, 10)

                                    Spacer(minLength: 4)

                                    if !todo.checked && viewModel.isControlRole {
                                        Button {
                                            advanceTargetTodo = todo
                                        } label: {
                                            Text("推进")
                                                .font(.system(size: 12, weight: .semibold))
                                                .lineLimit(1)
                                                .fixedSize(horizontal: true, vertical: false)
                                                .padding(.horizontal, 12)
                                                .frame(minHeight: 36)
                                                .background(Capsule().fill(viewModel.canRunCoordinatorActions ? theme.accentSoft : theme.elevated))
                                                .foregroundStyle(viewModel.canRunCoordinatorActions ? theme.accent : theme.textMuted)
                                                .frame(minWidth: 44, minHeight: 44)
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .padding(.trailing, 10)
                                        .disabled(!viewModel.canRunCoordinatorActions)
                                    }
                                }
                                .padding(.leading, 4)
                                .padding(.trailing, !todo.checked && viewModel.isControlRole ? 2 : 12)

                                if idx < todos.count - 1 {
                                    APTHairlineDivider(leadingInset: 50)
                                }
                            }
                        }
                    }
                }

                if viewModel.canMutateOfflineSafe {
                    APTSectionCard(padding: 10) {
                        HStack(spacing: 8) {
                            TextField("新增路线图待办（LS 离线亦可用）…", text: $newTodoText)
                                .font(.system(size: 13.5))
                                .textFieldStyle(.plain)
                                .frame(minHeight: 36)
                            Button {
                                let text = newTodoText
                                newTodoText = ""
                                Task { await viewModel.addTodo(text: text) }
                            } label: {
                                Text("添加")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(theme.accent)
                                    .padding(.horizontal, 8)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .disabled(newTodoText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || viewModel.isMutating)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var threadsSection: some View {
        let activeThreads = viewModel.timeline.filter { !$0.archived }
        let archivedThreads = viewModel.timeline.filter { $0.archived }

        if viewModel.timeline.isEmpty {
            APTSectionCard {
                VStack(alignment: .leading, spacing: 8) {
                    Text("暂无关联工作线程")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(theme.textPrimary)
                    if viewModel.isControlRole {
                        Text("点击右上角 + 即可派发自动绑定此任务的 Worktree / Readonly / Review 线程。")
                            .font(.system(size: 12.5))
                            .foregroundStyle(theme.textSecondary)
                    }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 12) {
                if !activeThreads.isEmpty {
                    Text("活跃线程 (\(activeThreads.count))")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textSecondary)
                    APTSectionCard(padding: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(activeThreads.enumerated()), id: \.element.id) { idx, th in
                                linkedThreadRow(th)
                                if idx < activeThreads.count - 1 {
                                    APTHairlineDivider(leadingInset: 14)
                                }
                            }
                        }
                    }
                }

                if !archivedThreads.isEmpty {
                    Text("已归档线程 (\(archivedThreads.count))")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(theme.textMuted)
                        .padding(.top, 2)
                    APTSectionCard(padding: 0) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(archivedThreads.enumerated()), id: \.element.id) { idx, th in
                                linkedThreadRow(th)
                                if idx < archivedThreads.count - 1 {
                                    APTHairlineDivider(leadingInset: 14)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func linkedThreadRow(_ th: TaskThreadRefDTO) -> some View {
        Button {
            router.pushThreadDetail(
                hostId: host.id,
                scopeKey: scopeKey,
                coordinatorId: coordinatorId,
                threadId: th.threadId,
                titleHint: th.title.isEmpty ? th.localId : th.title
            )
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            LivePulseDot(
                                color: th.runState == "RUN_STATE_RUNNING" ? theme.ok : (th.archived ? theme.textMuted : theme.accent),
                                isAnimating: th.runState == "RUN_STATE_RUNNING",
                                size: 6
                            )
                            APTStatusPill(th.localId, tone: .accent, isMonospaced: true)
                            APTStatusPill(th.engine, tone: .neutral, isMonospaced: true)
                            if !th.branch.isEmpty {
                                APTStatusPill(th.branch, tone: .neutral, isMonospaced: true)
                            }
                        }
                    }
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.textMuted)
                }

                Text(th.title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(theme.textPrimary)
                    .multilineTextAlignment(.leading)

                if !th.summary.isEmpty {
                    Text(th.summary)
                        .font(.system(size: 12))
                        .foregroundStyle(theme.textSecondary)
                        .lineLimit(2)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var docsSection: some View {
        let docs = viewModel.dossier?.docs ?? viewModel.task?.docs ?? []
        if docs.isEmpty {
            APTSectionCard {
                Text("当前任务暂未挂载参考文档或 Issue 链接。")
                    .font(.system(size: 13))
                    .foregroundStyle(theme.textSecondary)
            }
        } else {
            APTSectionCard(padding: 0) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(docs.enumerated()), id: \.element.id) { idx, doc in
                        Button {
                            handleDocTap(doc)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: doc.kind == "url" || doc.target.hasPrefix("http") ? "safari" : "doc.text")
                                    .font(.system(size: 15))
                                    .foregroundStyle(theme.accent)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(doc.title)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(theme.textPrimary)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                    Text(doc.target)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(theme.textMuted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer(minLength: 4)
                                APTStatusPill(doc.kind, tone: .neutral, isMonospaced: true)
                                    .fixedSize(horizontal: true, vertical: false)
                                    .layoutPriority(2)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < docs.count - 1 {
                            APTHairlineDivider(leadingInset: 38)
                        }
                    }
                }
            }
        }
    }

    private func handleDocTap(_ doc: TaskDocDTO) {
        if let url = URL(string: doc.target),
           let scheme = url.scheme?.lowercased(),
           (scheme == "https" || scheme == "http") {
            router.openExternalWebURL(url)
            return
        }
        UIPasteboard.general.string = doc.target
        let gen = UIImpactFeedbackGenerator(style: .light)
        gen.impactOccurred()
        copiedToast = "已复制并串流打开：\(doc.target)"
        router.openStreamingResource(
            hostId: host.id,
            scopeKey: scopeKey,
            uri: doc.target,
            displayName: doc.title
        )
    }
}
