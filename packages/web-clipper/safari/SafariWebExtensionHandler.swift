import Foundation
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let input = context.inputItems.first as? NSExtensionItem
        let message = input?.userInfo?[SFExtensionMessageKey]
        Task {
            let reply = await ClipperNativeTransport.handle(message ?? NSNull())
            let result = NSExtensionItem()
            result.userInfo = [SFExtensionMessageKey: reply]
            context.completeRequest(returningItems: [result], completionHandler: nil)
        }
    }
}
