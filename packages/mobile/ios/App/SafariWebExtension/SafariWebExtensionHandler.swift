import Foundation
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    private static let ai = MobileSafariAiBridge()

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.count == 1 ? context.inputItems.first as? NSExtensionItem : nil
        let message = request?.userInfo?[SFExtensionMessageKey]
        if (message as? [String: Any])?["operation"] as? String == "ai" {
            Task { Self.reply(await Self.ai.handle(message), to: context) }
            return
        }
        Self.reply(MobileSafariClip.handle(message, in: try MobileSharedInbox.shared()), to: context)
    }

    private static func reply(_ reply: NSDictionary, to context: NSExtensionContext) {
        let result = NSExtensionItem()
        result.userInfo = [SFExtensionMessageKey: reply]
        context.completeRequest(returningItems: [result])
    }
}
