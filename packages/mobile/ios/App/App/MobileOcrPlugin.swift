import Capacitor
import Foundation
import ImageIO
import Vision

@objc(MobileOcrPlugin)
final class MobileOcrPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "MobileOcrPlugin"
    let jsName = "MobileOcr"
    let pluginMethods = [CAPPluginMethod(name: "recognize", returnType: CAPPluginReturnPromise)]
    private let queue = DispatchQueue(label: "com.codereader.mobile.page-ocr", qos: .userInitiated)

    @objc func recognize(_ call: CAPPluginCall) {
        guard let encoded = call.getString("jpeg"), encoded.utf8.count <= 8 * 1024 * 1024 else {
            call.reject("OCR 页面图像无效或过大")
            return
        }
        queue.async {
            guard let data = Data(base64Encoded: encoded),
                  let source = CGImageSourceCreateWithData(data as CFData, nil),
                  let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = props[kCGImagePropertyPixelWidth] as? Int, width > 0, width <= 8192,
                  let height = props[kCGImagePropertyPixelHeight] as? Int, height > 0, height <= 8192,
                  width * height <= 6_000_000,
                  let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
                call.reject("无法读取 OCR 页面图像")
                return
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = true
            do {
                let supported = try request.supportedRecognitionLanguages()
                let languages = ["zh-Hans", "zh-Hant", "en-US"].filter { supported.contains($0) }
                if !languages.isEmpty { request.recognitionLanguages = languages }
                try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
                let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
                call.resolve(["text": text])
            } catch {
                call.reject("识别本页失败", nil, error)
            }
        }
    }
}
