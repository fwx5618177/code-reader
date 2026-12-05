package com.codereader.mobile;

import java.io.IOException;

final class MobileAiFailure extends IOException {
    final String code;

    MobileAiFailure(String code, String message) {
        super(message);
        this.code = code;
    }
}
