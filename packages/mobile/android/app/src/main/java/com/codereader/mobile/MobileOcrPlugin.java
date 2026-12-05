package com.codereader.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "MobileOcr")
public final class MobileOcrPlugin extends Plugin {
    private final AtomicBoolean active = new AtomicBoolean();

    @PluginMethod
    public void recognize(PluginCall call) {
        String encoded = call.getString("jpeg");
        if (encoded == null || encoded.length() > 8 * 1024 * 1024 || !active.compareAndSet(false, true)) {
            call.reject("OCR 页面无效、过大或正在识别");
            return;
        }
        getBridge().execute(() -> readPage(call, encoded));
    }

    private void readPage(PluginCall call, String encoded) {
        Bitmap image = null;
        TextRecognizer recognizer = null;
        try {
            byte[] payload = Base64.decode(encoded, Base64.NO_WRAP);
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(payload, 0, payload.length, bounds);
            if (bounds.outWidth < 1 || bounds.outHeight < 1 || bounds.outWidth > 8192 || bounds.outHeight > 8192 ||
                    (long) bounds.outWidth * bounds.outHeight > 6_000_000) {
                throw new IllegalArgumentException("页面像素数超出 OCR 支持范围");
            }
            image = BitmapFactory.decodeByteArray(payload, 0, payload.length);
            if (image == null) throw new IllegalArgumentException("无法读取 OCR 页面图像");
            recognizer = TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build());
            Bitmap page = image;
            TextRecognizer engine = recognizer;
            recognizer.process(InputImage.fromBitmap(image, 0)).addOnCompleteListener(task -> {
                engine.close();
                page.recycle();
                active.set(false);
                if (task.isSuccessful()) call.resolve(new JSObject().put("text", task.getResult().getText()));
                else call.reject("识别本页失败", task.getException());
            });
        } catch (RuntimeException error) {
            if (recognizer != null) recognizer.close();
            if (image != null) image.recycle();
            active.set(false);
            call.reject("无法读取 OCR 页面图像", error);
        }
    }
}
