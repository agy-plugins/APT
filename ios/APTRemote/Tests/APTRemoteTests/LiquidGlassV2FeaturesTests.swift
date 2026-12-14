import AVFoundation
import UIKit
import XCTest
@testable import APTRemote

@MainActor
final class LiquidGlassV2FeaturesTests: XCTestCase {
    // MARK: - 1. 决策卡方案 B 状态与 !lsOnline 守卫

    func testDecisionCardPlanBDefaultSelectionAndLsOfflineCustomReplyGuard() {
        let optPrimary = DecisionOptionDTO(
            id: "opt_run",
            label: "先 5 分钟 Veo 3.1 实测 3 镜（推荐）",
            action: "send_coordinator",
            style: "primary",
            requiresLsOnline: true,
            executable: true
        )
        let optDismiss = DecisionOptionDTO(
            id: "opt_dismiss",
            label: "暂不处理并忽略",
            action: "dismiss",
            style: "secondary",
            requiresLsOnline: false,
            executable: true
        )

        let onlineDecision = RemoteDecisionDTO(
            id: "dec-417",
            title: "选择决策方案",
            summary: "摘要",
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            lsOnline: true,
            canMutate: true,
            canDismiss: true,
            canSendToCoordinator: true,
            options: [optPrimary, optDismiss]
        )

        XCTAssertEqual(DecisionTriageCardView.defaultSelection(for: onlineDecision), .option(id: "opt_run"))
        XCTAssertTrue(DecisionTriageCardView.isOptionEnabled(optPrimary, decision: onlineDecision))
        XCTAssertTrue(DecisionTriageCardView.isOptionEnabled(optDismiss, decision: onlineDecision))
        XCTAssertTrue(DecisionTriageCardView.isCustomReplyEnabled(for: onlineDecision))

        // LS 离线时：投递总控选项与自定义补充指令必须严格禁用，仅保留本地 dismiss/archive_thread
        let offlineDecision = RemoteDecisionDTO(
            id: "dec-417",
            title: "选择决策方案",
            summary: "摘要",
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            lsOnline: false,
            canMutate: true,
            canDismiss: true,
            canSendToCoordinator: true,
            options: [optPrimary, optDismiss]
        )

        XCTAssertFalse(DecisionTriageCardView.isOptionEnabled(optPrimary, decision: offlineDecision))
        XCTAssertTrue(DecisionTriageCardView.isOptionEnabled(optDismiss, decision: offlineDecision))
        XCTAssertFalse(DecisionTriageCardView.isCustomReplyEnabled(for: offlineDecision))

        // 只读设备禁止自定义回复
        let roDecision = RemoteDecisionDTO(
            id: "dec-418",
            title: "只读",
            summary: "",
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            lsOnline: true,
            canMutate: false,
            canDismiss: false,
            canSendToCoordinator: true,
            options: [optPrimary]
        )
        XCTAssertFalse(DecisionTriageCardView.isCustomReplyEnabled(for: roDecision))
    }

    // MARK: - 2. MultiHostStore 严格单终端隔离与 UserDefaults 持久化

    func testMultiHostStrictIsolationAndPersistedActiveHostSelection() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-isolation-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let suiteName = "apt.isolation.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let hostA = HostProfile(id: UUID(), name: "Shawn-PC", origin: "https://shawn.ts.net", role: .control, deviceId: "dA")
        let hostB = HostProfile(id: UUID(), name: "MacBook-Pro", origin: "https://mbp.ts.net", role: .control, deviceId: "dB")

        let cache = NonSensitiveSWRStore(directoryURL: tempDir)
        cache.saveHosts([hostA, hostB])

        let client = MockAPTRemoteClient()
        client.summaryHandler = { host in
            if host.id == hostA.id {
                return HostSummaryResponse(
                    hostName: "Shawn-PC",
                    lsOnline: true,
                    apiRevision: 44,
                    projectCount: 2,
                    activeThreadCount: 2,
                    runningThreadCount: 1,
                    pendingDecisionCount: 1,
                    openTodoCount: 2,
                    projects: [
                        ProjectSummaryDTO(scopeKey: "/win/mlb", coordinatorId: "c-mlb", projectName: "mlb"),
                        ProjectSummaryDTO(scopeKey: "/win/apt", coordinatorId: "c-apt", projectName: "APT"),
                    ]
                )
            }
            return HostSummaryResponse(
                hostName: "MacBook-Pro",
                lsOnline: true,
                apiRevision: 44,
                projectCount: 1,
                activeThreadCount: 1,
                runningThreadCount: 0,
                pendingDecisionCount: 1,
                openTodoCount: 1,
                projects: [
                    ProjectSummaryDTO(scopeKey: "/mac/ios", coordinatorId: "c-ios", projectName: "APTRemote-Mac"),
                ]
            )
        }

        client.decisionsHandler = { host, _, _ in
            let dec = RemoteDecisionDTO(
                id: host.id == hostA.id ? "dec-pc-1" : "dec-mbp-1",
                title: "Decision for \(host.name)",
                summary: "Isolate",
                scopeKey: host.id == hostA.id ? "/win/apt" : "/mac/ios",
                coordinatorId: host.id == hostA.id ? "c-apt" : "c-ios",
                projectName: host.id == hostA.id ? "APT" : "APTRemote-Mac",
                lsOnline: true,
                canMutate: true
            )
            let data = try JSONEncoder().encode([dec])
            let json = "{\"ok\":true,\"hostName\":\"\(host.name)\",\"lsOnline\":true,\"total\":1,\"decisions\":\(String(data: data, encoding: .utf8)!)}"
            return try JSONDecoder().decode(DecisionsResponse.self, from: Data(json.utf8))
        }

        client.tasksHandler = { host in
            let th = TaskThreadRefDTO(
                threadId: host.id == hostA.id ? "thr-pc" : "thr-mbp",
                localId: host.id == hostA.id ? "thr-009" : "thr-012",
                title: "Working on \(host.name)",
                engine: "codex",
                runState: "RUN_STATE_RUNNING",
                archived: false
            )
            let tk = RemoteTaskDTO(
                taskKey: host.id == hostA.id ? "tsk-pc" : "tsk-mbp",
                localId: host.id == hostA.id ? "tsk-087" : "tsk-012",
                scopeKey: host.id == hostA.id ? "/win/apt" : "/mac/ios",
                coordinatorId: host.id == hostA.id ? "c-apt" : "c-ios",
                projectName: host.id == hostA.id ? "APT" : "APTRemote-Mac",
                title: "Task \(host.name)",
                status: .active,
                threads: [th]
            )
            let data = try JSONEncoder().encode([tk])
            let json = "{\"ok\":true,\"total\":1,\"tasks\":\(String(data: data, encoding: .utf8)!)}"
            return try JSONDecoder().decode(TasksListResponse.self, from: Data(json.utf8))
        }

        let store = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache, userDefaults: defaults)
        store.hydrateFromSWR()
        await store.refreshAllHosts(reason: .coldStart)

        // 默认选中 hostA，严格仅暴露 hostA 数据，绝不混入 hostB
        XCTAssertEqual(store.activeHost?.id, hostA.id)
        XCTAssertFalse(store.showAllHostsSummary)
        XCTAssertEqual(store.activeHostProjects.map(\.project.projectName), ["mlb", "APT"])
        XCTAssertEqual(store.activeHostDecisions.map(\.decision.id), ["dec-pc-1"])
        XCTAssertEqual(store.activeHostTasks.map(\.task.localId), ["tsk-087"])
        XCTAssertEqual(store.activeHostWorkingThreads.map(\.thread.localId), ["thr-009"])
        XCTAssertEqual(store.displayedPendingDecisionsCount, 1)
        XCTAssertEqual(store.displayedActiveTasksCount, 1)

        // 切换至 hostB 后 100% 切换并持久保存 activeHostId
        store.selectHost(hostB.id)
        XCTAssertEqual(store.activeHost?.id, hostB.id)
        XCTAssertEqual(store.activeHostProjects.map(\.project.projectName), ["APTRemote-Mac"])
        XCTAssertEqual(store.activeHostDecisions.map(\.decision.id), ["dec-mbp-1"])
        XCTAssertEqual(store.activeHostTasks.map(\.task.localId), ["tsk-012"])
        XCTAssertEqual(store.activeHostWorkingThreads.map(\.thread.localId), ["thr-012"])
        XCTAssertEqual(defaults.string(forKey: MultiHostStore.activeHostStorageKey), hostB.id.uuidString)

        // 重建 Store 后仍自动恢复为 hostB
        let reloadedStore = MultiHostStore(client: client, tokenVault: InMemoryTokenVault(), cacheStore: cache, userDefaults: defaults)
        reloadedStore.hydrateFromSWR()
        XCTAssertEqual(reloadedStore.activeHost?.id, hostB.id)

        // 路由器切终端清理栈与上下文
        let router = AppRouter()
        router.pushTaskDetail(hostId: hostA.id, scopeKey: "/win/apt", coordinatorId: "c-apt", taskId: "tsk-087")
        router.openStreamingResource(hostId: hostA.id, scopeKey: "/win/apt", uri: "file:///C:/repo/demo.md")
        XCTAssertFalse(router.inboxPath.isEmpty)
        XCTAssertNotNil(router.activeStreamingResource)
        router.resetNavigationForHostSwitch()
        XCTAssertTrue(router.inboxPath.isEmpty)
        XCTAssertTrue(router.tasksPath.isEmpty)
        XCTAssertTrue(router.chatPath.isEmpty)
        XCTAssertNil(router.activeStreamingResource)
        XCTAssertNil(router.boardFocusContext)
    }

    // MARK: - 3. 原生 Markdown 解析器（标题 / 两级嵌套列表 / 代码块 / GFM 表格 / file:/// & conversation://）

    func testMarkdownBlockParserHandlesHeadingsNestedListsCodeTablesAndInlineLinks() {
        let md = ##"""
        ## /goal 全片验收报告

        - **核心产出**：`35 / 35` 已就绪
          - 拼图：[batch1_contact_sheet.jpg](file:///C:/repo/batch1_contact_sheet.jpg)
          - 成片：file:///C:/repo/final_2k_preview.mp4
        - SQL 与文档：[dev_v2.3.2.sql](file:///repo/dev_v2.3.2.sql) 与 [report.md](file:///repo/report.md#L10-L20)
        - 线程跳转：[查看子线程](conversation://uuid-conv-9) 或裸引用 thr-009

        > ### Thread Summary
        > 已完成所有校验

        | 模块 | 状态 |
        | :--- | ---: |
        | Stream B | PASS |

        ```swift
        let version = 26
        ```
        """##

        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.first, .heading(level: 2, inlines: [.text("/goal 全片验收报告")]))

        let hasNestedList = blocks.contains { block in
            guard case .bulletList(let items) = block else { return false }
            return items.contains { $0.level == 0 } && items.contains { $0.level == 1 }
        }
        XCTAssertTrue(hasNestedList)

        let hasCode = blocks.contains { block in
            guard case .codeBlock(let lang, let code) = block else { return false }
            return lang == "swift" && code.contains("let version = 26")
        }
        XCTAssertTrue(hasCode)

        let hasTable = blocks.contains { block in
            guard case .table(let headers, let aligns, let rows) = block else { return false }
            return headers.count == 2 && aligns == [.leading, .trailing] && rows.count == 1
        }
        XCTAssertTrue(hasTable)

        let hasBlockquote = blocks.contains { block in
            if case .blockquote = block { return true }
            return false
        }
        XCTAssertTrue(hasBlockquote)

        let refs = MarkdownBlockParser.extractReferences(from: md)
        XCTAssertEqual(
            refs.fileURIs,
            [
                "file:///C:/repo/batch1_contact_sheet.jpg",
                "file:///C:/repo/final_2k_preview.mp4",
                "file:///repo/dev_v2.3.2.sql",
                "file:///repo/report.md",
            ]
        )
        XCTAssertEqual(refs.threadRefs, ["uuid-conv-9", "thr-009"])
    }

    func testNestedInlineMarkdownParsesBoldCodeThreadFileChipsAndBoundsRecursion() throws {
        // 1. **`3,057,160` 字节** 精确解析为 .bold([.code("3,057,160"), .text(" 字节")])，零裸反引号
        let sizeInlines = MarkdownBlockParser.parseInlines("**`3,057,160` 字节**")
        XCTAssertEqual(sizeInlines, [.bold([.code("3,057,160"), .text(" 字节")])])

        let theme = APTThemePreset.t3Light.palette
        let sizeBuilt = MarkdownAttributedBuilder.build(
            inlines: sizeInlines,
            fontSize: 15,
            baseWeight: .regular,
            theme: theme
        )
        XCTAssertFalse(sizeBuilt.attributedString.string.contains("`"), "渲染后字符串绝不应残留裸反引号")
        XCTAssertTrue(sizeBuilt.attributedString.string.contains("3,057,160"))
        XCTAssertTrue(sizeBuilt.attributedString.string.contains(" 字节"))

        let codeRange = (sizeBuilt.attributedString.string as NSString).range(of: "3,057,160")
        XCTAssertNotEqual(codeRange.location, NSNotFound)
        let codeFont = try XCTUnwrap(sizeBuilt.attributedString.attribute(.font, at: codeRange.location, effectiveRange: nil) as? UIFont)
        XCTAssertTrue(codeFont.fontDescriptor.symbolicTraits.contains(.traitBold))
        XCTAssertTrue(
            codeFont.fontDescriptor.symbolicTraits.contains(.traitMonoSpace)
                || codeFont.fontName.lowercased().contains("mono")
        )

        let suffixRange = (sizeBuilt.attributedString.string as NSString).range(of: " 字节")
        XCTAssertNotEqual(suffixRange.location, NSNotFound)
        let suffixFont = try XCTUnwrap(sizeBuilt.attributedString.attribute(.font, at: suffixRange.location, effectiveRange: nil) as? UIFont)
        XCTAssertTrue(suffixFont.fontDescriptor.symbolicTraits.contains(.traitBold))

        // 2. **`thr-1029`** 精确解析为加粗可点击线程胶囊，**[名称](file:///...)** 精确解析为加粗文件胶囊
        let nestedChipsMD = "**`thr-1029`** 与 **[架构文档](file:///C:/repo/arch.md)**"
        let chipInlines = MarkdownBlockParser.parseInlines(nestedChipsMD)
        XCTAssertEqual(
            chipInlines,
            [
                .bold([.threadRefChip(threadId: "thr-1029")]),
                .text(" 与 "),
                .bold([.fileChip(label: "架构文档", uri: "file:///C:/repo/arch.md", category: .markdown)]),
            ]
        )

        let chipBuilt = MarkdownAttributedBuilder.build(
            inlines: chipInlines,
            fontSize: 15,
            baseWeight: .regular,
            theme: theme
        )
        XCTAssertEqual(chipBuilt.actions.count, 2)
        let thrRange = (chipBuilt.attributedString.string as NSString).range(of: "thr-1029")
        XCTAssertNotEqual(thrRange.location, NSNotFound)
        XCTAssertNotNil(chipBuilt.attributedString.attribute(.link, at: thrRange.location, effectiveRange: nil))
        let thrFont = try XCTUnwrap(chipBuilt.attributedString.attribute(.font, at: thrRange.location, effectiveRange: nil) as? UIFont)
        XCTAssertTrue(thrFont.fontDescriptor.symbolicTraits.contains(.traitBold))

        let nestedRefs = MarkdownBlockParser.extractReferences(from: nestedChipsMD)
        XCTAssertEqual(nestedRefs.fileURIs, ["file:///C:/repo/arch.md"])
        XCTAssertEqual(nestedRefs.threadRefs, ["thr-1029"])
        XCTAssertEqual(HostFileCategory.infer(uri: "file:///C:/repo/design.md", name: "设计方案"), .markdown)
        XCTAssertEqual(HostFileCategory.infer(uri: "file:///C:/repo/App.swift", name: "源码 v1.2"), .code)
        XCTAssertEqual(HostFileCategory.infer(uri: "file:///C:/repo/clip.mp4", name: "成片预览"), .video)
        XCTAssertEqual(HostFileCategory.infer(uri: "file:///repo/blob/123", name: "report.pdf"), .pdf)

        // 3. 删除线嵌套加粗/斜体与超深嵌套（> 4 层）安全终止不崩溃
        let strikeInlines = MarkdownBlockParser.parseInlines("~~**旧方案 *v1***~~")
        XCTAssertEqual(
            strikeInlines,
            [.strikethrough([.bold([.text("旧方案 "), .italic([.text("v1")])])])]
        )

        let deepInput = String(repeating: "**", count: 8) + "deep-leaf" + String(repeating: "**", count: 8)
        let deepInlines = MarkdownBlockParser.parseInlines(deepInput)
        XCTAssertFalse(deepInlines.isEmpty)
        let mixedDeep = MarkdownBlockParser.parseInlines("**a *b ~~c **d *e ~~f~~ e* d** c~~ b* a**")
        XCTAssertFalse(mixedDeep.isEmpty)
        func measureDepth(_ nodes: [MarkdownInline]) -> Int {
            nodes.map { node -> Int in
                switch node {
                case .bold(let c), .italic(let c), .strikethrough(let c):
                    return 1 + measureDepth(c)
                default:
                    return 0
                }
            }.max() ?? 0
        }
        XCTAssertLessThanOrEqual(measureDepth(deepInlines), MarkdownBlockParser.maxInlineRecursionDepth)
        XCTAssertLessThanOrEqual(measureDepth(mixedDeep), MarkdownBlockParser.maxInlineRecursionDepth)

        // 4. 引用块内有序列表、表格、嵌套引用完整解析且超深引用平铺不爆栈 (thr-1036 P1-4 / P2-6)
        let richQuoteMD = """
        > 1. 第一步
        > 2. 第二步
        >
        > | 列A | 列B |
        > |---|---|
        > | V1 | V2 |
        >
        > > 嵌套引用说明
        """
        let quoteBlocks = MarkdownBlockParser.parse(richQuoteMD)
        guard case .blockquote(let quoteInner)? = quoteBlocks.first else {
            return XCTFail("Expected top-level blockquote")
        }
        XCTAssertTrue(quoteInner.contains { block in
            if case .orderedList = block { return true }
            return false
        })
        XCTAssertTrue(quoteInner.contains { block in
            if case .table = block { return true }
            return false
        })
        XCTAssertTrue(quoteInner.contains { block in
            if case .blockquote = block { return true }
            return false
        })

        let deepQuoteMD = String(repeating: "> ", count: 16) + "nested-quote-leaf"
        let deepQuoteBlocks = MarkdownBlockParser.parse(deepQuoteMD)
        func measureQuoteDepth(_ list: [MarkdownBlock]) -> Int {
            list.map { b -> Int in
                if case .blockquote(let sub) = b { return 1 + measureQuoteDepth(sub) }
                return 0
            }.max() ?? 0
        }
        XCTAssertLessThanOrEqual(measureQuoteDepth(deepQuoteBlocks), MarkdownBlockParser.maxBlockquoteDepth)

        // 5. 行内边界：左贴近空白与词中双下划线不误解析、链接反引号去壳、TextKit2 圆角底衬属性、未闭合定界符 O(n) 快速返回
        let edgeInlines = MarkdownBlockParser.parseInlines("2 ** 3 = 8 and a__b__c and [`File.swift`](file:///C:/repo/File.swift)")
        XCTAssertFalse(edgeInlines.contains {
            if case .bold = $0 { return true }
            return false
        })
        XCTAssertTrue(edgeInlines.contains {
            if case .fileChip(let label, _, _) = $0 { return label == "File.swift" }
            return false
        })

        let codeBuilt = MarkdownAttributedBuilder.build(
            inlines: [.code("let x = 1")],
            fontSize: 15,
            baseWeight: .regular,
            theme: theme
        )
        let codeAttrRange = (codeBuilt.attributedString.string as NSString).range(of: "let x = 1")
        XCTAssertNotEqual(codeAttrRange.location, NSNotFound)
        XCTAssertNotNil(codeBuilt.attributedString.attribute(aptInlineCodeBgKey, at: codeAttrRange.location, effectiveRange: nil))
        XCTAssertNil(codeBuilt.attributedString.attribute(.backgroundColor, at: codeAttrRange.location, effectiveRange: nil))

        let unclosedInput = String(repeating: "**a ", count: 1_500)
            + String(repeating: "*b ", count: 1_500)
            + String(repeating: "[c ", count: 1_500)
            + String(repeating: "`d ", count: 1_500)
        let mixedItalicAndBold = String(repeating: "*item ", count: 2_000) + "**结论**"
        let mixedUnclosedLinks = String(repeating: "[tag](", count: 5_000) + " (note)"
        let mixedUnclosedLinksBeforeValid = String(repeating: "[tag](", count: 5_000) + "[ok](https://example.com)"
        let mixedOuterItalicAndLinks = "*x " + String(repeating: "[tag](", count: 5_000)
        let mixedOuterBoldAndLinks = "**x " + String(repeating: "[tag](", count: 5_000)
        let mixedBoldWithTripleStarTail = String(repeating: "**b ", count: 5_000) + "***x z**"
        let mixedQuadStarChain = String(repeating: "****a ", count: 5_000)
        let parseStart = Date()
        let parsedStress = MarkdownBlockParser.parseInlines(unclosedInput)
        let parsedMixedItalic = MarkdownBlockParser.parseInlines(mixedItalicAndBold)
        let parsedMixedLinks = MarkdownBlockParser.parseInlines(mixedUnclosedLinks)
        let parsedMixedLinksValid = MarkdownBlockParser.parseInlines(mixedUnclosedLinksBeforeValid)
        let parsedOuterItalicLinks = MarkdownBlockParser.parseInlines(mixedOuterItalicAndLinks)
        let parsedOuterBoldLinks = MarkdownBlockParser.parseInlines(mixedOuterBoldAndLinks)
        let mixedTripleTail = MarkdownBlockParser.parseInlines(mixedBoldWithTripleStarTail)
        let parsedQuadChain = MarkdownBlockParser.parseInlines(mixedQuadStarChain)
        let multilineItalicBacktick = String(repeating: "*a ", count: 5_000) + "`span\ncross` x*"
        let multilineItalicLink = String(repeating: "*a ", count: 5_000) + "[label\ncont](https://example.com)x*"
        let multilineItalicEscapedNL = String(repeating: "*a ", count: 5_000) + "\\\nx*"
        let downgradedLinksChain = String(repeating: "[section](anchor)", count: 5_000)

        let parsedMultilineBacktick = MarkdownBlockParser.parseInlines(multilineItalicBacktick)
        let parsedMultilineLink = MarkdownBlockParser.parseInlines(multilineItalicLink)
        let parsedMultilineEscaped = MarkdownBlockParser.parseInlines(multilineItalicEscapedNL)
        let parsedDowngradedLinks = MarkdownBlockParser.parseInlines(downgradedLinksChain)

        XCTAssertLessThan(Date().timeIntervalSince(parseStart), 3.0)
        XCTAssertFalse(parsedStress.isEmpty)
        XCTAssertTrue(parsedMixedItalic.contains(.bold([.text("结论")])))
        XCTAssertFalse(parsedMixedLinks.isEmpty)
        XCTAssertTrue(parsedMixedLinksValid.contains(.link(label: "ok", url: "https://example.com")))
        XCTAssertFalse(parsedOuterItalicLinks.isEmpty)
        XCTAssertFalse(parsedOuterBoldLinks.isEmpty)
        XCTAssertEqual(mixedTripleTail.last, .bold([.text("*x z")]))
        XCTAssertFalse(parsedQuadChain.isEmpty)
        XCTAssertFalse(parsedMultilineBacktick.contains { if case .italic = $0 { return true }; return false })
        XCTAssertFalse(parsedMultilineLink.contains { if case .italic = $0 { return true }; return false })
        XCTAssertFalse(parsedMultilineEscaped.contains { if case .italic = $0 { return true }; return false })
        XCTAssertEqual(parsedDowngradedLinks.count, 1)

        // 精确 AST 产物校验：括号前导内嵌加粗与空双反引号 `` 奇偶同构 (thr-1043 P2-2 / thr-1049 P2-2)
        let nestedParenBold = MarkdownBlockParser.parseInlines("**外 (**内**) 尾**")
        XCTAssertEqual(
            nestedParenBold,
            [.bold([.text("外 ("), .bold([.text("内")]), .text(") 尾")])]
        )
        XCTAssertEqual(
            MarkdownBlockParser.parseInlines("**outer `` a ` tail**"),
            [.bold([.text("outer `"), .code(" a "), .text(" tail")])]
        )
        XCTAssertEqual(
            MarkdownBlockParser.parseInlines("**outer `` a** ` tail**"),
            [.bold([.text("outer `"), .code(" a** "), .text(" tail")])]
        )
        XCTAssertEqual(
            MarkdownBlockParser.parseInlines("*x ***y**"),
            [.text("*x "), .bold([.text("*y")])]
        )
        XCTAssertEqual(
            MarkdownBlockParser.parseInlines("***hello***"),
            [.bold([.italic([.text("hello")])])]
        )
        XCTAssertEqual(MarkdownBlockParser.parseInlines("***"), [.text("***")])
        XCTAssertEqual(
            MarkdownBlockParser.parseInlines("*a **b** c*"),
            [.italic([.text("a "), .bold([.text("b")]), .text(" c")])]
        )
    }

    // MARK: - 4. 附件校验、压缩与幂等哈希 + 线程直连 404 优雅降级

    func testAttachmentBuilderLimitsAndCoordinatorEmptyTextWithAttachmentsAndThreadFallback() async throws {
        // 1. 超过 5 件附件阻断
        let sixDrafts = (1...6).map { i in
            DraftAttachment(name: "f\(i).txt", mimeType: "text/plain", rawData: Data("hi".utf8))
        }
        XCTAssertThrowsError(try AttachmentPayloadBuilder.buildUploadDTOs(from: sixDrafts)) { err in
            XCTAssertEqual(err as? AttachmentValidationError, .tooManyAttachments(limit: 5))
        }

        // 2. 单件超 4MB 阻断
        let oversized = DraftAttachment(name: "huge.bin", mimeType: "application/octet-stream", rawData: Data(count: 4 * 1024 * 1024 + 1))
        XCTAssertThrowsError(try AttachmentPayloadBuilder.buildUploadDTOs(from: [oversized])) { err in
            XCTAssertEqual(err as? AttachmentValidationError, .singleFileTooLarge(name: "huge.bin", maxBytes: 4 * 1024 * 1024))
        }

        // 3. 总计超 8MB 阻断
        let chunk3MB = Data(count: 3 * 1024 * 1024)
        let threeChunks = [
            DraftAttachment(name: "a.bin", mimeType: "application/octet-stream", rawData: chunk3MB),
            DraftAttachment(name: "b.bin", mimeType: "application/octet-stream", rawData: chunk3MB),
            DraftAttachment(name: "c.bin", mimeType: "application/octet-stream", rawData: chunk3MB),
        ]
        XCTAssertThrowsError(try AttachmentPayloadBuilder.buildUploadDTOs(from: threeChunks)) { err in
            XCTAssertEqual(err as? AttachmentValidationError, .totalSizeTooLarge(maxBytes: 8 * 1024 * 1024))
        }

        // 4. 图片压缩生成的 dataUrl 严格合法
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64))
        let img = renderer.image { ctx in
            UIColor.systemBlue.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }
        let pngData = try XCTUnwrap(img.pngData())
        let imgDraft = try AttachmentPayloadBuilder.prepareImageDraft(from: pngData, preferredName: "shot.heic")
        XCTAssertTrue(imgDraft.dataUrl.hasPrefix("data:image/"))

        // 5. CoordinatorChatViewModel 允许仅附件空文本发送
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("apt-att-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let idem = IdempotencyKeyManager(storageURL: tempDir.appendingPathComponent("idem.json"))
        let client = MockAPTRemoteClient()
        let host = HostProfile(id: UUID(), name: "Home", origin: "https://home.ts.net", role: .control, deviceId: "d1")
        let coordVM = CoordinatorChatViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            projectName: "APT",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem
        )
        coordVM.draftAttachments = [imgDraft]
        let sent = await coordVM.sendDraft()
        XCTAssertTrue(sent)
        XCTAssertTrue(coordVM.draftAttachments.isEmpty)
        let recordedSend = try XCTUnwrap(client.recordedSendRequests.first)
        XCTAssertEqual(recordedSend.message, "")
        XCTAssertEqual(recordedSend.attachments?.count, 1)

        // 6. ThreadChatViewModel 在 rev 43 返回 404 时优雅降级，绝不崩溃
        client.threadMessagesHandler = { _, _, _, _ in
            throw APTRemoteError.serverError(statusCode: 404, code: "not_found", message: "Not Found", envelope: nil)
        }
        let threadVM = ThreadChatViewModel(
            host: host,
            scopeKey: "/repo/apt",
            coordinatorId: "coord-1",
            threadId: "thr-009",
            titleHint: "Render",
            initialLsOnline: true,
            client: client,
            idempotencyManager: idem
        )
        await threadVM.loadMessages()
        XCTAssertTrue(threadVM.isUnsupportedLegacyHost)
        XCTAssertTrue((threadVM.errorMessage ?? "").contains("升级桌面端 APT 插件"))
    }

    // MARK: - 5. HostFileStreamURLBuilder + AVAssetResourceLoaderDelegate 零令牌泄漏与 Redirect 防护

    func testHostFileStreamURLAndAVURLAssetKeepTokenStrictlyInHeaders() throws {
        let hostId = UUID()
        let secretToken = "aptr_secret_stream_token_12345678901234567890"
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net:8443", role: .control, deviceId: "d1")
        let vault = InMemoryTokenVault(initialTokens: [hostId: secretToken])

        let streamURL = try HostFileStreamURLBuilder.buildStreamURL(
            host: host,
            scopeKey: "/repo/apt",
            uri: "file:///C:/repo/final_2k_preview.mp4"
        )
        XCTAssertEqual(streamURL.path, "/_r/api/v1/files/stream")
        XCTAssertFalse(streamURL.absoluteString.contains(secretToken), "Stream URL query/path must NEVER contain plaintext token")

        // 包含 "aptr_" 的合法文件名不应被 assertNoTokenLeak 误杀
        let benignFileURL = try HostFileStreamURLBuilder.buildStreamURL(
            host: host,
            scopeKey: "/repo/apt",
            uri: "file:///C:/repo/aptr_notes.md"
        )
        HostFileStreamURLBuilder.assertNoTokenLeak(in: benignFileURL, token: secretToken)

        let (asset, loader) = try HostFileStreamURLBuilder.makeAuthenticatedAVURLAsset(
            host: host,
            scopeKey: "/repo/apt",
            uri: "file:///C:/repo/final_2k_preview.mp4",
            mimeTypeHint: "video/mp4",
            tokenVault: vault
        )
        defer { loader.invalidate() }
        XCTAssertEqual(asset.url.scheme, HostFileStreamURLBuilder.customStreamHTTPSScheme)
        XCTAssertFalse(asset.url.absoluteString.contains(secretToken))
        XCTAssertTrue(asset.resourceLoader.delegate === loader)
        XCTAssertEqual(HostFileStreamURLBuilder.resolveOriginalURL(from: asset.url), streamURL)

        XCTAssertEqual(AuthenticatedAVAssetResourceLoader.parseTotalLength(fromContentRange: "bytes 0-1/1048576"), 1_048_576)
        XCTAssertNil(AuthenticatedAVAssetResourceLoader.parseTotalLength(fromContentRange: "bytes 0-1/*"))
        XCTAssertNil(AuthenticatedAVAssetResourceLoader.parseTotalLength(fromContentRange: "bytes 0-1/-5"))
        XCTAssertEqual(AuthenticatedAVAssetResourceLoader.parseRangeStart(fromContentRange: "bytes 1024-2047/4096"), 1024)
        XCTAssertEqual(AuthenticatedAVAssetResourceLoader.parseRangeStart(fromContentRange: "bytes 0-1/*"), 0)

        let listURL = try HostFileStreamURLBuilder.buildListURL(host: host, scopeKey: "/repo/apt", uri: nil)
        XCTAssertEqual(listURL.path, "/_r/api/v1/files/list")
        XCTAssertFalse(listURL.absoluteString.contains(secretToken))

        let headers = HostFileStreamURLBuilder.buildAuthHeaders(token: secretToken)
        XCTAssertEqual(headers["Authorization"], "Bearer \(secretToken)")
        XCTAssertEqual(headers["X-APT-Remote-Client"], "ios")
    }

    // MARK: - 6. R1 安全与校验加固门禁（非 http(s) 拦截 / 原子附件校验 / 表格内联胶囊 / >4MB 预检）

    func testR1SecurityAndValidationFixes() throws {
        // 1. 非 http(s) 链接绝不产出外部 .link，也不写入 AppRouter.externalSafariURL
        let dangerMD = ##"参考 [目录](#toc)、[本地说明](README.md) 与 [危险协议](javascript:alert(1)) 以及 [官网](https://example.com/docs)"##
        let parsedDanger = MarkdownBlockParser.parse(dangerMD)
        guard case .paragraph(let inlines) = parsedDanger.first else {
            return XCTFail("Expected paragraph block")
        }
        let externalLinks = inlines.compactMap { item -> String? in
            if case .link(_, let url) = item { return url }
            return nil
        }
        XCTAssertEqual(externalLinks, ["https://example.com/docs"])

        let router = AppRouter()
        router.openExternalWebURL(try XCTUnwrap(URL(string: "javascript:alert(1)")))
        XCTAssertNil(router.externalSafariURL)
        router.openExternalWebURL(try XCTUnwrap(URL(string: "mailto:test@example.com")))
        XCTAssertNil(router.externalSafariURL)
        let safeURL = try XCTUnwrap(URL(string: "https://example.com/docs"))
        router.openExternalWebURL(safeURL)
        XCTAssertEqual(router.externalSafariURL, safeURL)

        // 2. GFM 表格单元格内必须保留 .fileChip / .threadRefChip 可点击实体
        let tableMD = ##"""
        | 产物 | 线程 |
        | :--- | :--- |
        | [schema.sql](file:///repo/schema.sql) | thr-1014 |
        """##
        let tableBlocks = MarkdownBlockParser.parse(tableMD)
        guard case .table(_, _, let rows) = tableBlocks.first, let row0 = rows.first else {
            return XCTFail("Expected GFM table with 1 row")
        }
        XCTAssertTrue(row0[0].contains { if case .fileChip = $0 { return true }; return false })
        XCTAssertTrue(row0[1].contains { if case .threadRefChip("thr-1014") = $0 { return true }; return false })

        // 3. 原子校验追加附件：超限失败时不污染已有列表
        let fiveDrafts = (1...5).map { i in
            DraftAttachment(name: "item-\(i).txt", mimeType: "text/plain", rawData: Data("ok".utf8))
        }
        let extraDraft = DraftAttachment(name: "item-6.txt", mimeType: "text/plain", rawData: Data("overflow".utf8))
        XCTAssertThrowsError(try AttachmentPayloadBuilder.appendValidatedDraft(extraDraft, to: fiveDrafts))

        // 4. prepareFileDraft 在读入 Data 前预检 fileSizeKey，>4MB 普通文件立即报错
        let bigTempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("apt-oversize-\(UUID().uuidString).log")
        FileManager.default.createFile(atPath: bigTempURL.path, contents: Data(count: 4 * 1024 * 1024 + 512))
        defer { try? FileManager.default.removeItem(at: bigTempURL) }
        XCTAssertThrowsError(try AttachmentPayloadBuilder.prepareFileDraft(from: bigTempURL))
    }

    // MARK: - 7. 流式大小上限实时中断与重定向安全拦截 (R2 P1-1 / P2-4)

    func testStreamFileDataBoundedSizeLimitAndRedirectBlocking() async throws {
        let hostId = UUID()
        let host = HostProfile(id: hostId, name: "Home", origin: "https://home.tailnet.ts.net", role: .control, deviceId: "d1")
        let vault = InMemoryTokenVault(initialTokens: [hostId: "aptr_stream_test_token_1234567890"])

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StreamBoundedURLProtocol.self]
        let client = APTRemoteClient(tokenVault: vault, session: URLSession(configuration: config))

        // 1. Content-Length 超过 maxBytes 时在接收完整包前即中止（413 stream_too_large）
        StreamBoundedURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Length": "4096"]
            )!
            return (resp, [Data(count: 256)])
        }
        defer { StreamBoundedURLProtocol.handlerBox.set(nil) }

        do {
            _ = try await client.fetchStreamFileData(host: host, scopeKey: "/repo", uri: "file:///repo/huge.bin", maxBytes: 1024)
            XCTFail("Expected 413 stream_too_large for oversized Content-Length")
        } catch let err as APTRemoteError {
            guard case .serverError(let status, let code, _, _) = err else {
                return XCTFail("Expected .serverError, got \(err)")
            }
            XCTAssertEqual(status, 413)
            XCTAssertEqual(code, "stream_too_large")
        }

        // 2. 无 Content-Length（未知总长）分块累加超过 maxBytes 实时中断
        StreamBoundedURLProtocol.handlerBox.set { req in
            let resp = URLResponse(
                url: req.url!,
                mimeType: "application/octet-stream",
                expectedContentLength: -1,
                textEncodingName: nil
            )
            // 使用 HTTPURLResponse 保持 200 且无 Content-Length 头
            let httpResp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/octet-stream"]
            ) ?? resp
            return (httpResp, [Data(count: 512), Data(count: 512), Data(count: 512)])
        }

        do {
            _ = try await client.fetchStreamFileData(host: host, scopeKey: "/repo", uri: "file:///repo/chunked.bin", maxBytes: 1024)
            XCTFail("Expected 413 stream_too_large for chunked overflow")
        } catch let err as APTRemoteError {
            guard case .serverError(let status, let code, _, _) = err else {
                return XCTFail("Expected .serverError, got \(err)")
            }
            XCTAssertEqual(status, 413)
            XCTAssertEqual(code, "stream_too_large")
        }

        // 3. 3xx 重定向直接拦截
        StreamBoundedURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 302,
                httpVersion: nil,
                headerFields: ["Location": "https://evil.example.com/steal"]
            )!
            return (resp, [])
        }

        do {
            _ = try await client.fetchStreamFileData(host: host, scopeKey: "/repo", uri: "file:///repo/redir.bin", maxBytes: 1024)
            XCTFail("Expected .forbidden redirect_forbidden")
        } catch let err as APTRemoteError {
            guard case .forbidden(let code, _) = err else {
                return XCTFail("Expected .forbidden, got \(err)")
            }
            XCTAssertEqual(code, "redirect_forbidden")
        }

        // 4. 合法范围流正常读取并返回 MIME 类型
        StreamBoundedURLProtocol.handlerBox.set { req in
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Type": "text/markdown; charset=utf-8"]
            )!
            return (resp, [Data("hello ".utf8), Data("stream".utf8)])
        }

        let (received, mime) = try await client.fetchStreamFileData(
            host: host,
            scopeKey: "/repo",
            uri: "file:///repo/readme.md",
            maxBytes: 1024
        )
        XCTAssertEqual(String(data: received, encoding: .utf8), "hello stream")
        XCTAssertEqual(mime, "text/markdown; charset=utf-8")
    }

    // MARK: - 8. 全量 6 套调色板 WCAG 2.1 AA >= 4.5:1 对比度自动化守卫 (R2 P1-4 / R3 P2-A)

    func testAllSixThemePalettesSatisfyWCAG21AAContrast() throws {
        for (name, palette) in APTThemePalette.allVerifiedPalettes {
            let backgrounds = [
                ("canvas", palette.canvasHex),
                ("shell", palette.shellHex),
                ("card", palette.cardHex),
                ("elevated", palette.elevatedHex),
            ]
            let foregrounds = [
                ("textPrimary", palette.textPrimaryHex),
                ("textSecondary", palette.textSecondaryHex),
                ("textMuted", palette.textMutedHex),
                ("accent", palette.accentHex),
                ("ok", palette.okHex),
                ("warn", palette.warnHex),
                ("danger", palette.dangerHex),
            ]

            for (bgName, bgHex) in backgrounds {
                for (fgName, fgHex) in foregrounds {
                    let ratio = try XCTUnwrap(
                        APTContrastMath.contrastRatio(hexA: fgHex, hexB: bgHex),
                        "Invalid hex pair in \(name): \(fgName) (\(fgHex)) / \(bgName) (\(bgHex))"
                    )
                    XCTAssertGreaterThanOrEqual(
                        ratio,
                        4.5,
                        "WCAG AA contrast violation in \(name): \(fgName) (\(fgHex)) on \(bgName) (\(bgHex)) = \(ratio)"
                    )
                }

                let softBadges: [(String, String, Double)] = [
                    ("accentSoft", palette.accentHex, palette.accentSoftAlpha),
                    ("okSoft", palette.okHex, palette.okSoftAlpha),
                    ("warnSoft", palette.warnHex, palette.warnSoftAlpha),
                    ("dangerSoft", palette.dangerHex, palette.dangerSoftAlpha),
                ]
                for (badgeName, fgHex, alpha) in softBadges {
                    let softRatio = try XCTUnwrap(
                        APTContrastMath.blendedContrastRatio(foregroundHex: fgHex, over: bgHex, badgeAlpha: alpha),
                        "Invalid soft badge hex pair in \(name): \(badgeName) on \(bgName)"
                    )
                    XCTAssertGreaterThanOrEqual(
                        softRatio,
                        4.5,
                        "WCAG AA soft badge contrast violation in \(name): \(badgeName) (\(fgHex)@\(alpha)) on \(bgName) (\(bgHex)) = \(softRatio)"
                    )
                }
            }

            let ctaRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.accentForegroundHex, hexB: palette.accentSolidHex),
                "Invalid CTA hex pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(
                ctaRatio,
                4.5,
                "WCAG AA CTA contrast violation in \(name): \(palette.accentForegroundHex) on \(palette.accentSolidHex) = \(ctaRatio)"
            )

            // 验证线程/对话引用胶囊前景色（theme.warn）在常规卡片与浅/深色引用块表头 elevated 上全量通过 WCAG AA 4.5:1 (thr-1035 P2-1)
            let threadBuilt = MarkdownAttributedBuilder.build(
                inlines: [.threadRefChip(threadId: "thr-1035")],
                fontSize: 13.5,
                baseWeight: .regular,
                theme: palette
            )
            let thrRange = (threadBuilt.attributedString.string as NSString).range(of: "thr-1035")
            XCTAssertNotEqual(thrRange.location, NSNotFound)
            XCTAssertNotNil(threadBuilt.attributedString.attribute(.foregroundColor, at: thrRange.location, effectiveRange: nil) as? UIColor)
            let warnElevatedRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.warnHex, hexB: palette.elevatedHex),
                "Invalid thread chip hex pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(
                warnElevatedRatio,
                4.5,
                "WCAG AA thread chip contrast violation on elevated in \(name): \(palette.warnHex) on \(palette.elevatedHex) = \(warnElevatedRatio)"
            )

            // 验证 0ms 乐观用户气泡（textPrimary over accentSoft blended on canvas/card）、
            // LiveThinkingStatusCard（accent/textPrimary/textSecondary over card & elevated）与
            // NewMessagesScrollPill（accent/textPrimary over card）全量满足 WCAG 2.1 AA >= 4.5:1
            let optimisticBubbleCanvasRatio = try XCTUnwrap(
                APTContrastMath.contrastRatioOnTintedSurface(
                    foregroundHex: palette.textPrimaryHex,
                    tintHex: palette.accentHex,
                    tintAlpha: palette.accentSoftAlpha,
                    baseBackgroundHex: palette.canvasHex
                )
            )
            XCTAssertGreaterThanOrEqual(optimisticBubbleCanvasRatio, 4.5)

            let optimisticBubbleMetaRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textMutedHex, hexB: palette.canvasHex)
            )
            XCTAssertGreaterThanOrEqual(optimisticBubbleMetaRatio, 4.5)

            let cardPrimaryRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textPrimaryHex, hexB: palette.shellHex),
                "Invalid LiveThinkingStatusCard primary pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(cardPrimaryRatio, 4.5)

            let cardSecondaryRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textSecondaryHex, hexB: palette.shellHex),
                "Invalid LiveThinkingStatusCard secondary pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(cardSecondaryRatio, 4.5)

            let cardAccentRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.accentHex, hexB: palette.shellHex),
                "Invalid LiveThinkingStatusCard accent pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(cardAccentRatio, 4.5)

            // 验证 NewMessagesScrollPill 悬停于极值纯白/纯黑聊天配图之上时混合表面仍全量满足 WCAG AA >= 4.5:1
            let pillBackingAlpha = palette.isDark
                ? NewMessagesScrollPill.darkBackingAlpha
                : NewMessagesScrollPill.lightBackingAlpha
            let extremeBackdropHex = palette.isDark ? "#FFFFFF" : "#000000"
            let pillAccentOnExtremePhoto = try XCTUnwrap(
                APTContrastMath.contrastRatioOnTintedSurface(
                    foregroundHex: palette.accentHex,
                    tintHex: palette.cardHex,
                    tintAlpha: pillBackingAlpha,
                    baseBackgroundHex: extremeBackdropHex
                ),
                "Invalid NewMessagesScrollPill extreme photo accent contrast in \(name)"
            )
            XCTAssertGreaterThanOrEqual(pillAccentOnExtremePhoto, 4.5)

            let pillTextOnExtremePhoto = try XCTUnwrap(
                APTContrastMath.contrastRatioOnTintedSurface(
                    foregroundHex: palette.textPrimaryHex,
                    tintHex: palette.cardHex,
                    tintAlpha: pillBackingAlpha,
                    baseBackgroundHex: extremeBackdropHex
                ),
                "Invalid NewMessagesScrollPill extreme photo text contrast in \(name)"
            )
            XCTAssertGreaterThanOrEqual(pillTextOnExtremePhoto, 4.5)

            // 验证全部 8 类 HostFileCategory 附件胶囊在画布混合底衬上的对比度 >= 4.5:1
            for category in HostFileCategory.allCases {
                let fgHex = category.pillForegroundHex(isDark: palette.isDark)
                let bgAlpha = category.pillBackgroundAlpha(isDark: palette.isDark)
                let pillRatio = try XCTUnwrap(
                    APTContrastMath.contrastRatioOnTintedSurface(
                        foregroundHex: fgHex,
                        tintHex: fgHex,
                        tintAlpha: bgAlpha,
                        baseBackgroundHex: palette.canvasHex
                    ),
                    "Invalid category pill hex in \(name) for \(category)"
                )
                XCTAssertGreaterThanOrEqual(pillRatio, 4.5)
            }

            let elapsedBadgeRatio = try XCTUnwrap(
                APTContrastMath.contrastRatio(hexA: palette.textSecondaryHex, hexB: palette.elevatedHex),
                "Invalid LiveThinkingStatusCard elapsed badge pair in \(name)"
            )
            XCTAssertGreaterThanOrEqual(elapsedBadgeRatio, 4.5)
        }
    }

    func testLiveThinkingStatusCardCopyMappingAndElapsedFormatting() {
        let sendingMsg = OptimisticOutgoingMessage(id: "r1", text: "hi", status: .sending)
        let flushedMsg = OptimisticOutgoingMessage(id: "r2", text: "hi", status: .deliveredAwaitingFlush)

        XCTAssertEqual(
            LiveThinkingStatusCard.resolveStatusMessage(
                roleLabel: "总控",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                activeActivity: "",
                optimisticMessages: [sendingMsg]
            ),
            "正在发送指令…"
        )
        XCTAssertEqual(
            LiveThinkingStatusCard.resolveStatusMessage(
                roleLabel: "总控",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true, activeToolLabel: "read_file"),
                activeActivity: "",
                optimisticMessages: []
            ),
            "正在执行 read_file"
        )
        XCTAssertEqual(
            LiveThinkingStatusCard.resolveStatusMessage(
                roleLabel: "总控",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true, currentStepTitle: "checkpoint compaction"),
                activeActivity: "",
                optimisticMessages: []
            ),
            "正在整理上下文…"
        )
        XCTAssertEqual(
            LiveThinkingStatusCard.resolveStatusMessage(
                roleLabel: "总控",
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true),
                activeActivity: "",
                optimisticMessages: []
            ),
            "总控正在思考…"
        )
        // 旧轮 activeActivity 残留绝不得遮盖等待响应状态文案，且不泄露为副标题
        let awaitingMsg = LiveThinkingStatusCard.resolveStatusMessage(
            roleLabel: "总控",
            liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
            activeActivity: "上一轮遗留工具提示",
            optimisticMessages: [flushedMsg]
        )
        XCTAssertEqual(awaitingMsg, "指令已送达，等待总控响应…")
        XCTAssertNil(
            LiveThinkingStatusCard.resolveDetailSubtitle(
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_IDLE", isRunning: false),
                activeActivity: "上一轮遗留工具提示",
                primaryMessage: awaitingMsg
            )
        )

        // 副标题同步脱敏 checkpoint/compaction 并去除与 activeToolLabel 的重复回声
        let toolLive = CoordinatorLiveDTO(
            runState: "RUN_STATE_RUNNING",
            isRunning: true,
            currentStepTitle: "checkpoint compaction",
            activeToolLabel: "run_command"
        )
        let toolPrimary = LiveThinkingStatusCard.resolveStatusMessage(
            roleLabel: "总控",
            liveState: toolLive,
            activeActivity: "run_command",
            optimisticMessages: []
        )
        XCTAssertEqual(toolPrimary, "正在执行 run_command")
        XCTAssertEqual(
            LiveThinkingStatusCard.resolveDetailSubtitle(
                liveState: toolLive,
                activeActivity: "run_command",
                primaryMessage: toolPrimary
            ),
            "正在整理上下文…"
        )
        XCTAssertNil(
            LiveThinkingStatusCard.resolveDetailSubtitle(
                liveState: CoordinatorLiveDTO(runState: "RUN_STATE_RUNNING", isRunning: true, activeToolLabel: "read_file"),
                activeActivity: "read_file",
                primaryMessage: "正在执行 read_file"
            )
        )

        XCTAssertEqual(LiveThinkingStatusCard.formatElapsedSeconds(-3), "0s")
        XCTAssertEqual(LiveThinkingStatusCard.formatElapsedSeconds(71), "71s")
    }

    // MARK: - 9. AVAssetResourceLoader 弱代理零环释放、DI 配置继承与 200 OK 切片单测 (R3 P1-1 / P2-1)

    func testAuthenticatedAVAssetResourceLoaderDeinitDIAnd200OKSlicing() throws {
        // 1. 验证 WeakSessionDelegateProxy 彻底打破 ownedSession <-> loader 强引用环：
        //    即使调用方未显式调用 invalidate()，loader 离开作用域即同步释放（deinit 收尾）
        weak var weakLoader: AuthenticatedAVAssetResourceLoader?
        var inheritedProtocolClass = false
        try autoreleasepool {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.protocolClasses = [StreamBoundedURLProtocol.self]
            let injectedSession = URLSession(configuration: cfg)

            let loader = AuthenticatedAVAssetResourceLoader(
                expectedOrigin: try XCTUnwrap(URL(string: "https://home.tailnet.ts.net")),
                token: "aptr_weak_proxy_test_token_1234567890",
                mimeTypeHint: "video/mp4",
                fileExtensionHint: "mp4",
                session: injectedSession
            )
            weakLoader = loader
            XCTAssertNotNil(weakLoader)
            inheritedProtocolClass = loader.usesProtocolClass(StreamBoundedURLProtocol.self)
        }
        XCTAssertTrue(inheritedProtocolClass, "传入自定义 session 时应复制其 configuration（含 protocolClasses）以保留 DI 可测性")
        XCTAssertNil(weakLoader, "WeakSessionDelegateProxy 必须打破强引用环，保证 loader 离域即释放")

        // 2. 验证 200 OK 全量回落（serverChunkOffset 从 0 起算）按 requestedOffset / requestedLength 精确切片
        let skipHead = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 0,
            chunkCount: 60,
            requestedOffset: 100,
            deliveredOffset: 0,
            requestedLength: 50,
            requestsAllToEnd: false
        )
        XCTAssertNil(skipHead.range)
        XCTAssertEqual(skipHead.nextChunkOffset, 60)
        XCTAssertEqual(skipHead.nextDeliveredOffset, 0)
        XCTAssertFalse(skipHead.fulfilled)

        let straddleBoth = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 60,
            chunkCount: 140,
            requestedOffset: 100,
            deliveredOffset: skipHead.nextDeliveredOffset,
            requestedLength: 50,
            requestsAllToEnd: false
        )
        XCTAssertEqual(straddleBoth.range, 40..<90)
        XCTAssertEqual(straddleBoth.nextChunkOffset, 200)
        XCTAssertEqual(straddleBoth.nextDeliveredOffset, 150)
        XCTAssertTrue(straddleBoth.fulfilled)

        // 3. 验证多分片连续推进与尾包精确截断
        let part1 = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 0,
            chunkCount: 30,
            requestedOffset: 25,
            deliveredOffset: 0,
            requestedLength: 40,
            requestsAllToEnd: false
        )
        XCTAssertEqual(part1.range, 25..<30)
        XCTAssertEqual(part1.nextDeliveredOffset, 30)
        XCTAssertFalse(part1.fulfilled)

        let part2 = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 30,
            chunkCount: 25,
            requestedOffset: 25,
            deliveredOffset: part1.nextDeliveredOffset,
            requestedLength: 40,
            requestsAllToEnd: false
        )
        XCTAssertEqual(part2.range, 0..<25)
        XCTAssertEqual(part2.nextDeliveredOffset, 55)
        XCTAssertFalse(part2.fulfilled)

        let part3 = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 55,
            chunkCount: 45,
            requestedOffset: 25,
            deliveredOffset: part2.nextDeliveredOffset,
            requestedLength: 40,
            requestsAllToEnd: false
        )
        XCTAssertEqual(part3.range, 0..<10)
        XCTAssertEqual(part3.nextDeliveredOffset, 65)
        XCTAssertTrue(part3.fulfilled)

        // 4. 验证 requestsAllToEnd 及 Int64 极大偏移防溢出
        let allToEnd = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 100,
            chunkCount: 50,
            requestedOffset: 120,
            deliveredOffset: 0,
            requestedLength: 0,
            requestsAllToEnd: true
        )
        XCTAssertEqual(allToEnd.range, 20..<50)
        XCTAssertEqual(allToEnd.nextDeliveredOffset, 150)
        XCTAssertFalse(allToEnd.fulfilled)

        let overflowSafe = AuthenticatedAVAssetResourceLoader.computeByteSlice(
            serverChunkOffset: 0,
            chunkCount: 16,
            requestedOffset: Int64.max - 4,
            deliveredOffset: 0,
            requestedLength: 100,
            requestsAllToEnd: false
        )
        XCTAssertNil(overflowSafe.range)
        XCTAssertFalse(overflowSafe.fulfilled)
    }

    func testR2AttachmentThumbnailDownsamplingAndLocalThumbnailCacheReuse() throws {
        // 1. 构造 1600×1200 高分原图 PNG（scale = 1），验证 prepareImageDraft 保留原图 rawData 同时产出 <= 720px previewImageData (thr-1080 P1-1)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let largeRenderer = UIGraphicsImageRenderer(size: CGSize(width: 1600, height: 1200), format: format)
        let largeImage = largeRenderer.image { ctx in
            UIColor.systemIndigo.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 1600, height: 1200))
            UIColor.systemOrange.setFill()
            ctx.fill(CGRect(x: 120, y: 120, width: 640, height: 480))
        }
        let largePNG = try XCTUnwrap(largeImage.pngData())
        let largeDraft = try AttachmentPayloadBuilder.prepareImageDraft(from: largePNG, preferredName: "large_shot.png")

        XCTAssertEqual(largeDraft.rawData, largePNG, "上传原图载荷必须无损保留")
        let thumbData = try XCTUnwrap(largeDraft.previewImageData)
        let decodedThumb = try XCTUnwrap(UIImage(data: thumbData)?.cgImage)
        XCTAssertLessThanOrEqual(max(decodedThumb.width, decodedThumb.height), 720, "预览缩略图最大边须严格降采样至 <= 720px")
        XCTAssertEqual(decodedThumb.width, 720)
        XCTAssertEqual(decodedThumb.height, 540)

        // 2. 小图（64×64）不得被意外放大
        let smallRenderer = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64), format: format)
        let smallPNG = try XCTUnwrap(smallRenderer.image { ctx in
            UIColor.systemTeal.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        }.pngData())
        let smallDraft = try AttachmentPayloadBuilder.prepareImageDraft(from: smallPNG, preferredName: "tiny.png")
        let decodedSmall = try XCTUnwrap(smallDraft.previewImageData.flatMap { UIImage(data: $0)?.cgImage })
        XCTAssertLessThanOrEqual(max(decodedSmall.width, decodedSmall.height), 64)

        // 3. 有界 LocalThumbnailCache 即使收到未降采样原始 Data 也走 ImageIO <= 720px 兜底，且二次读取指针完全复用、零重复解码
        let cache = LocalThumbnailCache(countLimit: 32)
        XCTAssertNil(cache.cachedImage(forKey: largeDraft.sha256Digest))
        let firstHit = try XCTUnwrap(cache.image(forKey: largeDraft.sha256Digest, fallbackData: largePNG))
        let firstCG = try XCTUnwrap(firstHit.cgImage)
        XCTAssertLessThanOrEqual(max(firstCG.width, firstCG.height), 720)
        XCTAssertEqual(cache.decodeCount, 1)

        let secondHit = try XCTUnwrap(cache.image(forKey: largeDraft.sha256Digest, fallbackData: largePNG))
        XCTAssertTrue(firstHit === secondHit, "同一 cacheKey 二次读取必须零解码直接复用既有 UIImage 实例")
        XCTAssertEqual(cache.decodeCount, 1)

        // 4. OptimisticAttachmentPreview.cacheKey 默认与显式语义，以及 OptimisticOutgoingMessage Equatable 语义
        let attFromDraft = OptimisticAttachmentPreview(
            id: largeDraft.id.uuidString,
            name: largeDraft.name,
            category: largeDraft.category,
            cacheKey: largeDraft.sha256Digest,
            previewImageData: thumbData
        )
        XCTAssertEqual(attFromDraft.cacheKey, largeDraft.sha256Digest)
        let attDefault = OptimisticAttachmentPreview(id: "fallback-id", name: "photo.jpg")
        XCTAssertEqual(attDefault.cacheKey, "fallback-id")

        let msgSending = OptimisticOutgoingMessage(id: "req-eq", text: "hello", attachments: [attFromDraft], status: .sending)
        var msgDelivered = msgSending
        msgDelivered.status = .deliveredAwaitingFlush
        XCTAssertNotEqual(msgSending, msgDelivered)
    }
}

private final class StreamBoundedURLProtocol: URLProtocol {
    static let handlerBox = LockedBox<(@Sendable (URLRequest) -> (URLResponse, [Data]))?>(nil)
    private let stoppedBox = LockedBox<Bool>(false)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handlerBox.get() else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let (resp, chunks) = handler(request)
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        for chunk in chunks {
            if stoppedBox.get() {
                return
            }
            client?.urlProtocol(self, didLoad: chunk)
        }
        if !stoppedBox.get() {
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        stoppedBox.set(true)
    }
}
