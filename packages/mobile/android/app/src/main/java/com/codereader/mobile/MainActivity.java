package com.codereader.mobile;

import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends BridgeActivity {
    private static final ExecutorService SHARE_IO = Executors.newSingleThreadExecutor();
    private boolean canReceiveNewShares;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(MobileVaultPlugin.class);
        registerPlugin(MobileAiPlugin.class);
        registerPlugin(MobileRecordingPlugin.class);
        registerPlugin(MobileOcrPlugin.class);
        Intent initial = getIntent();
        if (VaultAndroidShare.supports(initial)) {
            if (savedInstanceState == null) acceptShare(initial);
            Intent handled = new Intent(initial);
            handled.replaceExtras((Bundle) null);
            handled.setClipData(null);
            setIntent(handled);
        }
        super.onCreate(savedInstanceState);
        canReceiveNewShares = true;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        if (VaultAndroidShare.supports(intent)) {
            super.onNewIntent(new Intent(Intent.ACTION_MAIN).setComponent(getComponentName()));
            // BridgeActivity 初始化时也会触发 onNewIntent。
            if (canReceiveNewShares) acceptShare(intent);
        } else {
            super.onNewIntent(intent);
        }
    }

    private void acceptShare(Intent intent) {
        VaultAndroidShare.Incoming incoming;
        try {
            incoming = VaultAndroidShare.parse(intent);
        } catch (RuntimeException error) {
            Log.w("MobileVault", "无法解析系统分享。");
            shareNotice("无法读取此分享。");
            return;
        }
        var context = getApplicationContext();
        SHARE_IO.execute(() -> {
            try {
                var result = VaultShareInbox.get(context).ingest(context, incoming);
                runOnUiThread(() -> {
                    if (result != VaultShareInbox.Intake.EMPTY) emitShareChange();
                    if (result == VaultShareInbox.Intake.PARTIAL) shareNotice("部分附件无法读取，其余内容已加入收件箱。");
                    if (result == VaultShareInbox.Intake.EMPTY) shareNotice("此分享中没有可读取的内容。");
                });
            } catch (IOException | RuntimeException error) {
                Log.w("MobileVault", "无法保存系统分享。");
                runOnUiThread(() -> shareNotice("暂时无法保存此分享。"));
            }
        });
    }

    private void shareNotice(String message) {
        Toast.makeText(getApplicationContext(), message, Toast.LENGTH_SHORT).show();
    }

    private void emitShareChange() {
        if (isDestroyed() || getBridge() == null) return;
        var handle = getBridge().getPlugin("MobileVault");
        if (handle != null && handle.getInstance() instanceof MobileVaultPlugin plugin) plugin.shareInboxChanged();
    }
}
