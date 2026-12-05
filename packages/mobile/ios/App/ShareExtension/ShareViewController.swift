import UIKit

final class ShareViewController: UIViewController {
    private let heading = UILabel()
    private let detail = UILabel()
    private let saveButton = UIButton(type: .system)
    private let cancelButton = UIButton(type: .system)
    private let spinner = UIActivityIndicatorView(style: .medium)
    private var didSave = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        preferredContentSize = CGSize(width: 420, height: 300)

        heading.text = "保存到 Code Reader"
        heading.font = .preferredFont(forTextStyle: .title2)
        heading.adjustsFontForContentSizeCategory = true
        heading.numberOfLines = 0
        heading.accessibilityTraits.insert(.header)
        detail.text = "把分享的内容存入收件箱，稍后在 Code Reader 中选择知识库和保存位置。"
        detail.font = .preferredFont(forTextStyle: .body)
        detail.adjustsFontForContentSizeCategory = true
        detail.numberOfLines = 0
        detail.textColor = .secondaryLabel

        saveButton.configuration = .filled()
        saveButton.configuration?.title = "存入收件箱"
        saveButton.accessibilityIdentifier = "share-inbox-save"
        saveButton.addTarget(self, action: #selector(save), for: .touchUpInside)
        cancelButton.configuration = .plain()
        cancelButton.configuration?.title = "取消"
        cancelButton.addTarget(self, action: #selector(cancel), for: .touchUpInside)
        spinner.hidesWhenStopped = true

        let stack = UIStackView(arrangedSubviews: [heading, detail, spinner, saveButton, cancelButton])
        stack.axis = .vertical
        stack.spacing = 16
        stack.setCustomSpacing(26, after: detail)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -24),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -16),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -48),
            saveButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            cancelButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        ])
    }

    @objc private func save() {
        if didSave {
            extensionContext?.completeRequest(returningItems: nil)
            return
        }
        guard let context = extensionContext, saveButton.isEnabled else { return }
        saveButton.isEnabled = false
        cancelButton.isEnabled = false
        detail.text = "正在保存分享内容…"
        spinner.startAnimating()
        Task {
            do {
                try await SharedItemProvider.save(context.inputItems.compactMap { $0 as? NSExtensionItem }, into: MobileSharedInbox.shared())
                didSave = true
                heading.text = "已存入收件箱"
                // 分享扩展无法启动主应用，保存后告知用户从主屏幕继续。
                detail.text = "请从主屏幕打开 Code Reader，在分享收件箱中继续导入。"
                saveButton.configuration?.title = "完成"
                cancelButton.isHidden = true
            } catch {
                heading.text = "未能保存分享"
                detail.text = (error as? ShareInboxError)?.localizedDescription ?? "无法读取分享内容或存入收件箱，请重试。"
                saveButton.configuration?.title = "重试"
                cancelButton.isEnabled = true
            }
            spinner.stopAnimating()
            saveButton.isEnabled = true
            UIAccessibility.post(notification: .screenChanged, argument: heading)
        }
    }

    @objc private func cancel() {
        extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
    }
}
