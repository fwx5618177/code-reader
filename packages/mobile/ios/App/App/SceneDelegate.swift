import UIKit
import Capacitor

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let controller = MobileVaultBridgeViewController()
        // 等桥接插件加载后，再交付冷启动时收到的链接。
        controller.onFirstAppearance = { [weak self] in
            self?.open(connectionOptions.urlContexts)
            for activity in connectionOptions.userActivities {
                self?.continueActivity(activity)
            }
        }
        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = controller
        window?.makeKeyAndVisible()
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        open(URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        continueActivity(userActivity)
    }

    private func open(_ contexts: Set<UIOpenURLContext>) {
        for context in contexts {
            var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
            options[.sourceApplication] = context.options.sourceApplication
            options[.annotation] = context.options.annotation
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url, options: options)
        }
    }

    private func continueActivity(_ activity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: activity,
                                                       restorationHandler: { _ in })
    }
}

final class MobileVaultBridgeViewController: CAPBridgeViewController {
    var onFirstAppearance: (() -> Void)?

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(MobileVaultPlugin())
        bridge?.registerPluginInstance(MobileAiPlugin())
        bridge?.registerPluginInstance(MobileRecordingPlugin())
        bridge?.registerPluginInstance(MobileOcrPlugin())
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        let callback = onFirstAppearance
        onFirstAppearance = nil
        callback?()
    }
}
