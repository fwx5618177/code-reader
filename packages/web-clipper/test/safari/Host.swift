import AppKit
import Foundation
import Network
import WebKit

private struct HarnessError: LocalizedError {
    let errorDescription: String?
    init(_ description: String) { errorDescription = description }
}

private struct Fixture: Decodable {
    let extensionDirectory: URL
    let sourceURL: URL
    let proxyPort: UInt16
    let receiverPort: Int
    let pairing: String
    let externalReceiver: Bool
    let privateWindow: Bool
    let mobileInbox: URL?
    let templateAuthor: String?
    let aiContext: String
    let aiQuestion: String
    let aiAnswer: String
}

@MainActor
private final class SourceTab: NSObject, WKWebExtensionTab {
    weak var browserWindow: BrowserWindow?
    let view: WKWebView

    init(view: WKWebView) { self.view = view }

    func webView(for context: WKWebExtensionContext) -> WKWebView? { view }
    func window(for context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { browserWindow }
}

@MainActor
private final class BrowserWindow: NSObject, WKWebExtensionWindow {
    let tab: SourceTab
    private let container: NSWindow
    private let privateWindow: Bool

    init(tab: SourceTab, privateWindow: Bool) {
        self.tab = tab
        self.privateWindow = privateWindow
        container = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        super.init()
        tab.browserWindow = self
        container.contentView = tab.view
    }

    func tabs(for context: WKWebExtensionContext) -> [any WKWebExtensionTab] { [tab] }
    func activeTab(for context: WKWebExtensionContext) -> (any WKWebExtensionTab)? { tab }
    func isPrivate(for context: WKWebExtensionContext) -> Bool { privateWindow }
}

@MainActor
private final class BrowserHost: NSObject, WKWebExtensionControllerDelegate, WKNavigationDelegate {
    private static let nativeHost = "com.codereader.web-clipper"
    private static let mobileHost = "com.codereader.mobile"
    private let browser: BrowserWindow
    private let receiverPort: Int
    private let mobileInbox: URL?
    private lazy var mobileAi: MobileSafariAiBridge? = {
        guard let config = try? MobileAiConfiguration(baseUrl: "http://127.0.0.1:\(receiverPort)/v1", model: "clip-test", apiKey: nil) else { return nil }
        let target = MobileSafariAiCredentials.Snapshot(revision: UUID().uuidString.lowercased(), config: config)
        return MobileSafariAiBridge(readTarget: { target }, client: MobileAiClient())
    }()
    private var popupContainer: NSWindow?
    private(set) var popup: WKWebView?
    private(set) var navigationError: (any Error)?
    private(set) var nativeMessages = 0
    private(set) var mobileRequests: [String] = []
    private(set) var mobileStatuses: [Int] = []

    init(browser: BrowserWindow, receiverPort: Int, mobileInbox: URL?) {
        self.browser = browser
        self.receiverPort = receiverPort
        self.mobileInbox = mobileInbox
    }

    func webExtensionController(_ controller: WKWebExtensionController, openWindowsFor context: WKWebExtensionContext) -> [any WKWebExtensionWindow] { [browser] }
    func webExtensionController(_ controller: WKWebExtensionController, focusedWindowFor context: WKWebExtensionContext) -> (any WKWebExtensionWindow)? { browser }

    func webExtensionController(_ controller: WKWebExtensionController, presentActionPopup action: WKWebExtension.Action,
                                for context: WKWebExtensionContext, completionHandler: @escaping ((any Error)?) -> Void) {
        guard let view = action.popupWebView else {
            completionHandler(HarnessError("WebKit 未提供弹窗 WebView"))
            return
        }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 430, height: 650), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = view
        popupContainer = window
        popup = view
        completionHandler(nil)
    }

    func webExtensionController(_ controller: WKWebExtensionController, sendMessage message: Any,
                                toApplicationWithIdentifier identifier: String?, for context: WKWebExtensionContext,
                                replyHandler: @escaping (Any?, (any Error)?) -> Void) {
        nativeMessages += 1
        if let mobileInbox {
            guard identifier == Self.mobileHost, let request = message as? [String: Any], let body = request["body"] as? String else {
                replyHandler(nil, HarnessError("iOS 原生消息携带了非剪藏数据或指向错误的应用"))
                return
            }
            if request["operation"] as? String == "ai", let mobileAi {
                Task { replyHandler(await mobileAi.handle(request), nil) }
                return
            }
            guard request.count == 1 else {
                replyHandler(nil, HarnessError("iOS 剪藏消息无效"))
                return
            }
            let receipt = MobileSafariClip.handle(request, in: MobileSharedInbox(root: mobileInbox))
            guard let status = receipt["status"] as? Int else {
                replyHandler(nil, HarnessError("iOS 收件箱未返回保存状态"))
                return
            }
            mobileRequests.append(body)
            mobileStatuses.append(status)
            // 第一次已落盘但回执丢失，验证真实处理器对同一条目的重试不会重复写入。
            replyHandler(nativeMessages == 1 && status == 201 ? ["status": 503] : receipt, nil)
            return
        }
        guard identifier == Self.nativeHost, let request = message as? [String: Any], request["port"] as? Int == receiverPort else {
            replyHandler(nil, HarnessError("扩展的原生消息未指向预期的测试接收端"))
            return
        }
        Task { replyHandler(await ClipperNativeTransport.handle(message), nil) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        navigationError = error
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        navigationError = error
    }
}

@main
private struct SafariHarness {
    @MainActor static func main() {
        let application = NSApplication.shared
        application.setActivationPolicy(.prohibited)
        Task {
            do {
                let fixture = try JSONDecoder().decode(Fixture.self, from: FileHandle.standardInput.readDataToEndOfFile())
                try await run(fixture)
                exit(0)
            } catch {
                FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
                exit(1)
            }
        }
        application.run()
    }

    @MainActor private static func run(_ fixture: Fixture) async throws {
        let webExtension = try await WKWebExtension(resourceBaseURL: fixture.extensionDirectory)
        let context = WKWebExtensionContext(for: webExtension)
        context.hasAccessToPrivateData = fixture.privateWindow
        let store = WKWebsiteDataStore.nonPersistent()
        guard let sourceHost = fixture.sourceURL.host, let port = NWEndpoint.Port(rawValue: fixture.proxyPort) else {
            throw HarnessError("WebKit 测试网页地址无效")
        }

        // 只有本地合成域名走测试代理，剪藏发送仍直接连接配对端口。
        var proxy = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: port))
        proxy.matchDomains = [sourceHost]
        store.proxyConfigurations = [proxy]
        let extensionConfiguration = WKWebExtensionController.Configuration.nonPersistent()
        extensionConfiguration.defaultWebsiteDataStore = store
        let controller = WKWebExtensionController(configuration: extensionConfiguration)
        let viewConfiguration = WKWebViewConfiguration()
        viewConfiguration.websiteDataStore = store
        viewConfiguration.webExtensionController = controller
        let view = WKWebView(frame: .zero, configuration: viewConfiguration)
        let tab = SourceTab(view: view)
        let host = BrowserHost(browser: BrowserWindow(tab: tab, privateWindow: fixture.privateWindow),
                               receiverPort: fixture.receiverPort, mobileInbox: fixture.mobileInbox)
        controller.delegate = host
        view.navigationDelegate = host

        for permission in webExtension.requestedPermissions { context.setPermissionStatus(.grantedExplicitly, for: permission) }
        // Safari 由原生扩展连接回环，浏览器清单只声明扩展自身所需能力。
        guard webExtension.requestedPermissionMatchPatterns.isEmpty, webExtension.optionalPermissionMatchPatterns.isEmpty else {
            throw HarnessError("Safari 清单声明了站点访问权限")
        }
        try controller.load(context)
        defer { try? controller.unload(context) }

        view.load(URLRequest(url: fixture.sourceURL))
        try await wait(description: "读取合成网页") {
            if let error = host.navigationError { throw error }
            return await bool(view, "Boolean(document.querySelector('#excerpt'))")
        }
        guard view.url == fixture.sourceURL, !context.hasAccess(to: fixture.sourceURL, in: tab) else {
            throw HarnessError("测试网页未通过真实导航正常加载，或在点击扩展前已经授权")
        }
        if fixture.mobileInbox != nil {
            _ = try await view.evaluateJavaScript("""
            const graph = document.createElement('script');
            graph.type = 'application/ld+json';
            graph.textContent = JSON.stringify({
              '@context': 'https://schema.org',
              '@graph': [
                { '@type': 'Product', offers: { '@id': '#qa-offer' } },
                { '@type': 'Offer', '@id': '#qa-offer', price: 9 },
                { '@type': 'Article', author: [{ '@id': '#qa-author' }, { '@type': 'Person', name: 'Lin Author' }], isFamilyFriendly: false },
                { '@type': 'Person', '@id': '#qa-author', name: 'Ada Author' }
              ]
            });
            document.head.append(graph);
            document.head.insertAdjacentHTML('beforeend', `
              <meta property="og:title" content="Safari Graph Title">
              <meta itemprop="genre" content="Fixture Essay">`);
            document.querySelector('#excerpt').insertAdjacentHTML('beforebegin', `
              <section aria-label="Selector fixture">
                <p class="qa-author"> Safari DOM Writer </p>
                <a class="qa-source first" href="/reference/first">First source</a>
                <a class="qa-source" href="/reference/second">Second source</a>
                <a class="qa-source" href="/reference/hidden" hidden>Hidden source</a>
                <p class="qa-summary"><strong>摘要</strong><script type="application/json">"Ignored script data"</script></p>
              </section>`);
            true;
            """)
        }
        _ = try await view.evaluateJavaScript("""
        (() => {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector('#excerpt'));
          getSelection().removeAllRanges(); getSelection().addRange(range);
          return true;
        })()
        """)
        context.performAction(for: tab)
        guard context.hasActiveUserGesture(in: tab) else { throw HarnessError("WebKit 未激活标签页的用户手势") }
        try await wait(description: "打开网页剪藏弹窗") { host.popup != nil }
        guard let popup = host.popup else { throw HarnessError("WebKit 弹窗未加载") }

        if fixture.privateWindow {
            try await wait(description: "Safari 隐私窗口提示") {
                await bool(popup, "document.querySelector('#status').textContent.includes('Safari 的普通窗口')")
            }
            guard await bool(popup, "document.querySelector('#capture-form').hidden && document.querySelector('#open-templates')?.hidden !== false"),
                  host.nativeMessages == 0 else {
                throw HarnessError("Safari 隐私窗口可发送剪藏或打开模板设置")
            }
            let variant = fixture.mobileInbox == nil ? "macOS" : "iOS"
            print("WebKit \(variant) private window blocked · zero native messages")
            return
        }

        if fixture.mobileInbox == nil {
            try await wait(description: "显示配对表单") { await bool(popup, "document.querySelector('#pairing-form')?.hidden === false") }
            _ = try await popup.callAsyncJavaScript("""
            document.querySelector('#pairing-code').value = code;
            document.querySelector('#pairing-form').requestSubmit();
            return true;
            """, arguments: ["code": fixture.pairing], contentWorld: .page)
        }
        try await wait(description: "显示剪藏预览") { await bool(popup, "document.querySelector('#capture-form')?.hidden === false") }
        if fixture.mobileInbox != nil {
            try await verifyMobileLayout(popup, directory: fixture.extensionDirectory)
        }
        let expected = "**Selected Safari excerpt** and [a reference](<\(fixture.sourceURL.deletingLastPathComponent().appending(path: "reference").absoluteString)>)."
        guard let preview = try await popup.evaluateJavaScript("""
        ({ source: document.querySelector('#source-url').textContent,
          mode: document.querySelector('input[name=mode]:checked').value,
          markdown: document.querySelector('#markdown').value })
        """) as? [String: String], preview["source"] == fixture.sourceURL.absoluteString,
              preview["mode"] == "selection", preview["markdown"] == expected else {
            throw HarnessError("真实弹窗未保留目标标签页的选区和相对链接")
        }

        _ = try await popup.callAsyncJavaScript("""
        const heading = document.querySelector('#clip-title');
        const editor = document.querySelector('#markdown');
        if (editor.readOnly) throw Error('剪藏预览无法编辑');
        heading.value = title;
        heading.dispatchEvent(new Event('input', { bubbles: true }));
        editor.value = text;
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
        """, arguments: ["title": "Safari selection QA", "text": expected + "\n\nSafari 弹窗补充的备注。"], contentWorld: .page)

        try await clickSave(popup)
        if !fixture.externalReceiver {
            try await status(popup, kind: "error", containing: "暂不可用")
            try await clickSave(popup)
        }
        try await status(popup, kind: "success", containing: "已保存到 Code Reader 收件箱")

        if !fixture.externalReceiver {
            for mode in ["article", "link"] {
                _ = try await popup.callAsyncJavaScript("""
                document.querySelector(`input[name=mode][value="${mode}"]`).click();
                return true;
                """, arguments: ["mode": mode], contentWorld: .page)
                try await clickSave(popup)
                try await status(popup, kind: "success", containing: "已保存到 Code Reader 收件箱")
            }
        }

        guard host.nativeMessages == (fixture.externalReceiver ? 1 : 4) else { throw HarnessError("Safari 发送未使用预期数量的原生消息") }
        if let inboxURL = fixture.mobileInbox {
            guard let author = fixture.templateAuthor else { throw HarnessError("iOS 模板测试缺少作者元数据") }
            let templateTitle = "模板：WebKit Graph Title"
            let templateBody = """
            来源：\(fixture.sourceURL.absoluteString)

            作者：\(author.uppercased())

            简介：未提供

            DOM 作者：Safari DOM Writer
            链接属性：已读取
            默认列表：First source, Second source
            自定义列表：First source / Second source
            - First source
            - Second source

            摘要：**摘要**

            网页元数据：Safari Graph Title
            命名作者：\(author)
            元数据分类：Fixture Essay
            产品价格：9
            价格低于 10
            第一位作者：Ada Author
            作者名单：Ada Author, Lin Author
            - Ada Author
            - Lin Author
            适合全家：否
            品牌：未提供

            选取：
            """
            try await createAndRestoreMobileTemplate(popup, source: fixture.sourceURL, title: templateTitle, markdown: templateBody)
            try await clickSave(popup)
            try await status(popup, kind: "success", containing: "已保存到 Code Reader 收件箱")
            try verifyMobileInbox(inboxURL, fixture: fixture, host: host, expectedSelection: expected,
                                  templateTitle: templateTitle, templateBody: templateBody)
            print("WebKit iOS popup passed · 320px · activeTab · native inbox 201/200/201/201 + template 201 · metadata, JSON-LD, selectors and destination persisted after popup reload")
        } else {
            print("WebKit popup passed · \(context.baseURL.absoluteString) · activeTab · \(host.nativeMessages) native messages")
        }
        if !fixture.externalReceiver {
            try await verifyAiClip(popup, fixture: fixture, host: host, expectedSelection: expected)
        }
    }

    @MainActor private static func verifyAiClip(_ popup: WKWebView, fixture: Fixture, host: BrowserHost, expectedSelection: String) async throws {
        let name = "Safari AI 验收"
        let count = host.nativeMessages
        _ = try await popup.callAsyncJavaScript("""
        document.querySelector('#open-templates').click();
        document.querySelector('#template-new').click();
        document.querySelector('#template-name').value = name;
        document.querySelector('#template-title').value = name;
        document.querySelector('#template-mode').value = 'selection';
        document.querySelector('#template-markdown').value = 'AI：{{prompt:' + JSON.stringify(question) + '}}';
        document.querySelector('#template-editor').requestSubmit();
        return true;
        """, arguments: ["name": name, "question": fixture.aiQuestion], contentWorld: .page)
        try await wait(description: "保存 Safari AI 模板") { await bool(popup, "document.querySelector('#template-editor').hidden") }
        _ = try await popup.callAsyncJavaScript("""
        document.querySelector('#template-return').click();
        const select = document.querySelector('#clip-template');
        select.value = [...select.options].find((option) => option.textContent === name).value;
        select.dispatchEvent(new Event('change'));
        return true;
        """, arguments: ["name": name], contentWorld: .page)
        try await wait(description: "显示 Safari AI 发送预览") {
            await bool(popup, "!document.querySelector('#clip-ai').hidden && !document.querySelector('#ai-generate').disabled")
        }
        guard host.nativeMessages == count + 1,
              try await popup.evaluateJavaScript("document.querySelector('#ai-context').value") as? String == expectedSelection,
              await bool(popup, "document.querySelector('#save').disabled") else {
            throw HarnessError("Safari AI 在确认前发送了内容或显示了错误的输入")
        }
        if fixture.mobileInbox != nil { try await verifyMobileLayout(popup, directory: fixture.extensionDirectory) }
        _ = try await popup.callAsyncJavaScript("""
        const input = document.querySelector('#ai-context');
        input.value = approved;
        input.dispatchEvent(new Event('input'));
        document.querySelector('#ai-generate').click();
        return true;
        """, arguments: ["approved": fixture.aiContext], contentWorld: .page)
        try await wait(description: "Safari AI 生成并填回正文") { await bool(popup, "!document.querySelector('#save').disabled") }
        let expected = "AI：\(fixture.aiAnswer)"
        guard host.nativeMessages == count + 2,
              try await popup.evaluateJavaScript("document.querySelector('#markdown').value") as? String == expected else {
            throw HarnessError("Safari AI 生成结果与已确认的模板不一致")
        }
        try await clickSave(popup)
        try await status(popup, kind: "success", containing: "已保存到 Code Reader 收件箱")
        guard host.nativeMessages == count + 3 else { throw HarnessError("Safari AI 发送或剪藏次数不正确") }
        if let inbox = fixture.mobileInbox {
            guard let last = host.mobileRequests.last,
                  let saved = try JSONSerialization.jsonObject(with: Data(last.utf8)) as? [String: Any], let id = saved["id"] as? String,
                  let item = try MobileSharedInbox(root: inbox).item(id), item.text == expected else {
                throw HarnessError("Safari AI 的正文没有写入 iOS 原生收件箱")
            }
        }
        print("Safari approved AI input, generated preview and inbox delivery passed")
    }

    @MainActor private static func createAndRestoreMobileTemplate(_ popup: WKWebView, source: URL, title: String, markdown: String) async throws {
        let name = "Safari 来源模板"
        guard let hostname = source.host else { throw HarnessError("模板测试网页缺少主机名") }
        _ = try await popup.evaluateJavaScript("document.querySelector('#open-templates').click(); true;")
        try await wait(description: "打开 iOS 模板管理") {
            await bool(popup, "document.querySelector('#template-panel')?.hidden === false")
        }
        _ = try await popup.evaluateJavaScript("document.querySelector('#template-new').click(); true;")
        try await wait(description: "打开 iOS 模板编辑器") {
            await bool(popup, "document.querySelector('#template-editor')?.hidden === false")
        }
        guard await bool(popup, """
        (() => {
          const help = document.querySelector('#template-editor .template-variables');
          help.querySelector('summary').click();
          const visible = help.open && help.textContent.includes('{{author|trim|upper}}')
            && help.textContent.includes('{% endif %}')
            && help.textContent.includes('{{selector:a.source?href}}')
            && help.textContent.includes('{% for link in selector:.source %}')
            && help.textContent.includes('{{schema:@Product:offers.price}}')
            && help.textContent.includes('{{meta:property:og:title ?? title}}');
          help.querySelector('summary').click();
          return visible;
        })()
        """) else { throw HarnessError("iOS 模板编辑器无法展开筛选、结构化数据和循环的帮助") }
        let templateTitle = #"模板：{{title|replace:"Safari":"WebKit"}}"#
        let templateBody = """
        {% set byline = selector:.qa-author|trim %}
        {% set sourceHref = selector:a.qa-source.first?href|join:"" %}
        来源：{{url}}

        {% if author and (mode == "link" or description) %}作者：{{author|trim|upper}}{% endif %}

        {% if description %}简介：{{description|truncate:20}}{% elseif siteName == "Example Press" %}站点：{{siteName}}{% else %}简介：{{description ?? "未提供"}}{% endif %}

        DOM 作者：{{byline}}
        {% if sourceHref contains "/reference/first" %}
        链接属性：已读取
        {% endif %}
        默认列表：{{selector:.qa-source}}
        自定义列表：{{selector:.qa-source|join:" / "}}
        {% for sourceLabel in selector:.qa-source %}
        {% if sourceLabel %}
        - {{sourceLabel}}
        {% endif %}
        {% endfor %}
        {% for absent in selector:.qa-missing %}
        不应出现 {{absent}}
        {% endfor %}

        摘要：{{selectorHtml:.qa-summary}}

        网页元数据：{{meta:property:og:title}}
        命名作者：{{meta:name:author}}
        元数据分类：{{meta:itemprop:genre}}
        产品价格：{{schema:@Product:offers.price}}
        {% if schema:@Product:offers.price >= 10 %}
        价格达到 10
        {% else %}
        价格低于 10
        {% endif %}
        第一位作者：{{schema:@Article:author[0].name}}
        作者名单：{{schema:author[*].name|join:", "}}
        {% for writer in schema:@Article:author %}
        - {{writer.name}}
        {% endfor %}
        {% if schema:@Article:isFamilyFriendly == false %}
        适合全家：否
        {% endif %}
        品牌：{{schema:@Product:brand.name ?? "未提供"}}

        选取：{{content}}
        """
        _ = try await popup.callAsyncJavaScript("""
        document.querySelector('#template-name').value = name;
        document.querySelector('#template-mode').value = 'link';
        document.querySelector('#template-rules').value = route + '\\nschema:Article';
        document.querySelector('#template-title').value = templateTitle;
        document.querySelector('#template-markdown').value = templateBody;
        const target = document.querySelector('#template-destination');
        target.value = 'note';
        target.dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('#template-note-path').value = '研究笔记/网页.md';
        document.querySelector('#template-placement').value = 'top';
        document.querySelector('#template-save').click();
        return true;
        """, arguments: ["name": name, "route": hostname + source.path, "templateTitle": templateTitle, "templateBody": templateBody], contentWorld: .page)
        try await wait(description: "保存局部网站模板") {
            let outcome = try await popup.evaluateJavaScript("""
            (() => {
              const status = document.querySelector('#template-status');
              if (status.dataset.kind === 'error') return status.textContent;
              return status.dataset.kind === 'success';
            })()
            """)
            if let problem = outcome as? String { throw HarnessError("模板无法保存：\(problem)") }
            return outcome as? Bool == true
        }
        _ = try await popup.evaluateJavaScript("document.querySelector('#template-return').click(); true;")
        try await verifyMobileTemplatePreview(popup, source: source, name: name, title: title, markdown: markdown)
        _ = try await popup.evaluateJavaScript("document.documentElement.dataset.qaBeforeReload = 'true'; true;")
        popup.reload()
        try await wait(description: "在同一 WebKit 扩展配置中重载并初始化弹窗") {
            await bool(popup, "document.readyState === 'complete' && !document.documentElement.dataset.qaBeforeReload && document.querySelector('#capture-form')?.hidden === false")
        }
        do {
            try await verifyMobileTemplatePreview(popup, source: source, name: name, title: title, markdown: markdown)
        } catch {
            throw HarnessError("同一非持久 WebKit 配置重载弹窗后未恢复模板：\(error.localizedDescription)")
        }
    }

    @MainActor private static func verifyMobileTemplatePreview(_ popup: WKWebView, source: URL, name: String, title: String, markdown: String) async throws {
        try await wait(description: "提取网页选择器字段并生成预览") {
            await bool(popup, """
            document.querySelector('#capture-form')?.hidden === false
              && !document.querySelector('#template-hint')?.textContent.includes('正在提取模板字段')
            """)
        }
        guard let preview = try await popup.evaluateJavaScript("""
        ({ template: document.querySelector('#clip-template').value,
          hint: document.querySelector('#template-hint').textContent,
          destination: document.querySelector('#destination-hint').textContent,
          source: document.querySelector('#source-url').textContent,
          mode: document.querySelector('input[name=mode]:checked').value,
          title: document.querySelector('#clip-title').value,
          markdown: document.querySelector('#markdown').value,
          visible: !document.querySelector('#capture-form').hidden && !document.querySelector('#preview').hidden })
        """) as? [String: Any] else {
            throw HarnessError("无法读取网站模板的弹窗预览")
        }
        guard preview["template"] as? String == "auto", preview["hint"] as? String == "已匹配 \(name)",
              preview["source"] as? String == source.absoluteString, preview["mode"] as? String == "link",
              preview["title"] as? String == title, preview["markdown"] as? String == markdown, preview["visible"] as? Bool == true,
              let destination = preview["destination"] as? String, destination.contains("研究笔记/网页.md"), destination.contains("文首") else {
            throw HarnessError("网站模板未自动匹配，或链接模式模板预览不完整：\(preview)")
        }
    }

    @MainActor private static func verifyMobileLayout(_ popup: WKWebView, directory: URL) async throws {
        guard await bool(popup, """
        document.documentElement.classList.contains('ios-clipper') && !document.querySelector('#pairing-form, #pair-settings')
          && document.documentElement.clientWidth >= 320
          && document.documentElement.scrollWidth === document.documentElement.clientWidth
        """), let body = try await popup.evaluateJavaScript("document.body.outerHTML") as? String else {
            throw HarnessError("iOS 扩展的弹窗无法正常确定固有尺寸或显示了桌面配对控件")
        }
        // macOS 的原生扩展弹窗按内容计算固有宽度。用普通固定视口复核 iPhone 窄屏布局。
        let css = try String(contentsOf: directory.appending(path: "popup.css"), encoding: .utf8)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 320, height: 650), configuration: configuration)
        view.loadHTMLString("""
        <!doctype html><html lang="zh-CN" class="ios-clipper"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1"><style>\(css)</style></head>\(body)</html>
        """, baseURL: nil)
        try await wait(description: "在窄视口加载真实弹窗内容和样式") {
            await bool(view, "Boolean(document.querySelector('#save')) && document.readyState === 'complete'")
        }
        let layout = try await view.evaluateJavaScript("""
        (() => {
          const { clientWidth, scrollWidth } = document.documentElement;
          const selectors = ['#clip-title', '#markdown', '#save'];
          if (!document.querySelector('#clip-ai').hidden) selectors.push('#ai-context', '#ai-generate', '#ai-skip');
          const invalid = selectors.flatMap((selector) => {
            const element = document.querySelector(selector);
            const { width, left, right } = element.getBoundingClientRect();
            const { fontSize } = getComputedStyle(element);
            if (width > 0 && left >= 0 && right <= clientWidth && (element.tagName === 'BUTTON' || fontSize === '16px')) return [];
            return [{ selector, width, left, right, fontSize }];
          });
          return { viewport: innerWidth, clientWidth, scrollWidth, invalid };
        })()
        """) as? [String: Any]
        // 显示 AI 面板后可能出现纵向滚动条，clientWidth 不含滚动条宽度。
        guard let layout, layout["viewport"] as? Int == 320,
              let contentWidth = layout["clientWidth"] as? Int, layout["scrollWidth"] as? Int == contentWidth,
              let invalid = layout["invalid"] as? [[String: Any]], invalid.isEmpty else {
            throw HarnessError("iOS 弹窗在 320px 有裁切或输入字体小于 16px：\(String(describing: layout))")
        }
    }

    @MainActor private static func verifyMobileInbox(_ url: URL, fixture: Fixture, host: BrowserHost, expectedSelection: String,
                                                    templateTitle: String, templateBody: String) throws {
        guard host.mobileStatuses.prefix(4).elementsEqual([201, 200, 201, 201]), host.mobileRequests.count == 5,
              host.mobileRequests[0].utf8.elementsEqual(host.mobileRequests[1].utf8) else {
            throw HarnessError("iOS 收件箱未确认相同原生剪藏的幂等重试")
        }
        guard host.nativeMessages == 5, host.mobileStatuses.dropFirst(4).elementsEqual([201]) else {
            throw HarnessError("iOS 收件箱未单独接受模板剪藏一次")
        }
        let inbox = MobileSharedInbox(root: url)
        let items = try inbox.list()
        guard items.count == 4, Set(items.compactMap(\.clipMode)) == ["selection", "article", "link"],
              items.allSatisfy({ $0.origin == "web-clipper" && $0.files.isEmpty && $0.url == fixture.sourceURL.absoluteString }) else {
            throw HarnessError("iOS 收件箱缺少三种真实剪藏或丢失来源元数据")
        }
        for body in host.mobileRequests.dropFirst() {
            guard let payload = try JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any],
                  let id = payload["id"] as? String, let item = try inbox.item(id), item.createdAt == (payload["capturedAt"] as? NSNumber)?.int64Value,
                  item.title == payload["title"] as? String, item.clipMode == payload["mode"] as? String,
                  (item.text ?? "").utf8.elementsEqual((payload["markdown"] as? String ?? "").utf8) else {
                throw HarnessError("iOS 收件箱未按原生消息完整保存正文、标题或捕获时间")
            }
        }
        guard let selection = items.first(where: { $0.clipMode == "selection" }), selection.title == "Safari selection QA",
              selection.text == expectedSelection + "\n\nSafari 弹窗补充的备注。",
              items.first(where: { $0.clipMode == "article" })?.text?.contains("A local article for the Code Reader WebKit integration exercise.") == true,
              items.contains(where: { $0.clipMode == "link" && $0.text == nil }) else {
            throw HarnessError("iOS 收件箱未保存弹窗选择、编辑或链接模式的结果")
        }
        guard let template = try JSONSerialization.jsonObject(with: Data(host.mobileRequests[4].utf8)) as? [String: Any],
              let id = template["id"] as? String, let saved = try inbox.item(id), saved.clipMode == "link", saved.title == templateTitle,
              saved.url == fixture.sourceURL.absoluteString, saved.text?.utf8.elementsEqual(templateBody.utf8) == true,
              let destination = template["destination"] as? [String: String],
              destination == ["kind": "note", "path": "研究笔记/网页.md", "placement": "top"],
              saved.clipDestination?.fields == destination else {
            throw HarnessError("iOS 收件箱未完整保存已确认的链接模板正文、来源和建议目标")
        }
    }

    @MainActor private static func clickSave(_ view: WKWebView) async throws {
        _ = try await view.evaluateJavaScript("document.querySelector('#save').click(); true;")
    }

    @MainActor private static func status(_ view: WKWebView, kind: String, containing expected: String) async throws {
        let currentStatus = "document.querySelector('#status').innerText"
        try await wait(description: "显示剪藏状态 \(kind)") {
            if await bool(view, "document.querySelector('#status').dataset.kind === '\(kind)'") {
                let message = try await view.evaluateJavaScript(currentStatus) as? String ?? ""
                guard message.contains(expected) else { throw HarnessError("剪藏返回了意外状态：\(message)") }
                return true
            }
            if kind == "success", await bool(view, "document.querySelector('#status').dataset.kind === 'error'") {
                let message = try await view.evaluateJavaScript(currentStatus) as? String ?? ""
                throw HarnessError("剪藏发送失败：\(message)")
            }
            return false
        }
    }

    @MainActor private static func bool(_ view: WKWebView, _ script: String) async -> Bool {
        (try? await view.evaluateJavaScript(script)) as? Bool == true
    }

    @MainActor private static func wait(description: String, predicate: @MainActor () async throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(12))
        while ContinuousClock.now < deadline {
            if try await predicate() { return }
            try await Task.sleep(for: .milliseconds(75))
        }
        throw HarnessError("超时，未观察到\(description)")
    }
}
