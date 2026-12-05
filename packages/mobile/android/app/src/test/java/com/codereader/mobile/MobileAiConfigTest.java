package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class MobileAiConfigTest {
    @Test
    public void normalizesCompatibleEndpointsAndAvoidsDuplicatePaths() {
        assertEquals("https://model.example/v1", MobileAiConfig.normalizeBaseUrl(" HTTPS://MODEL.EXAMPLE:443/ "));
        assertEquals("https://model.example/api/v2", MobileAiConfig.normalizeBaseUrl("https://model.example/api/v2/chat/completions///"));
        assertEquals("http://localhost:8787/v1", MobileAiConfig.normalizeBaseUrl("http://LOCALHOST:8787/"));
        assertEquals("http://127.0.0.1/v1", MobileAiConfig.normalizeBaseUrl("http://127.0.0.1:80/"));
        assertEquals("http://[::1]:8787/v1", MobileAiConfig.normalizeBaseUrl("http://[::1]:8787/v1"));
    }

    @Test
    public void rejectsCredentialsAndAnyOtherCleartextOrigin() {
        for (String invalid : new String[]{
            "http://192.168.0.100/v1", "http://127.0.0.2/v1", "http://localhost.example/v1",
            "http://localhost./v1", "http://[0:0:0:0:0:0:0:1]/v1", "http://user@localhost",
            "https://user:secret@model.example/v1", "https://model.example/v1?key=test",
            "https://model.example/v1#fragment", "https://model.example:65536/v1", "https://model.example:/v1",
            "https://model.example/v1/../api", "https://model.example/v1/%2e%2e/api"
        }) {
            assertThrows(invalid, IllegalArgumentException.class, () -> MobileAiConfig.normalizeBaseUrl(invalid));
        }
        assertThrows(IllegalArgumentException.class, () -> MobileAiConfig.save(null, "http://localhost/v1", "demo", "secret"));
    }

    @Test
    public void retainsAKeyOnlyForAnUnchangedEndpointAndExplicitBlankClearsIt() {
        var original = MobileAiConfig.save(null, "https://model.example/v1", " demo ", " qa-key ");
        assertEquals("demo", original.model());
        assertEquals("qa-key", original.apiKey());
        var same = MobileAiConfig.save(original, "HTTPS://MODEL.EXAMPLE/v1/", "another", null);
        assertEquals("qa-key", same.apiKey());
        assertNull(MobileAiConfig.save(original, "https://model.example/v1", "demo", "").apiKey());
        assertNull(MobileAiConfig.save(original, "https://model.example/v2", "demo", null).apiKey());
        assertNull(MobileAiConfig.save(original, "http://localhost/v1", "local", null).apiKey());
        assertTrue(MobileAiConfig.isLoopbackHttp("http://[::1]/v1"));
        assertFalse(MobileAiConfig.isLoopbackHttp("https://localhost/v1"));
        assertThrows(IllegalArgumentException.class, () -> MobileAiConfig.save(null, "https://model.example", "demo", "bad\r\nkey"));
    }

    @Test
    public void requiresExactTranscriptionDestinationAndAllowsDisablingTheModel() throws Exception {
        var config = MobileAiConfig.save(null, "HTTPS://MODELS.EXAMPLE/v1/", "chat", "key", " audio-model ");
        assertEquals("audio-model", config.transcriptionModel());
        assertEquals("https://models.example/v1/audio/transcriptions", config.transcriptionUrl());
        config.requireTranscription("https://models.example/v1", "audio-model");
        assertEquals("AI_CONFIG_CHANGED", assertThrows(MobileAiFailure.class,
            () -> config.requireTranscription("https://models.example/v1/", "audio-model")).code);
        assertEquals("AI_CONFIG_CHANGED", assertThrows(MobileAiFailure.class,
            () -> config.requireTranscription("https://models.example/v1", "other-model")).code);
        var disabled = MobileAiConfig.save(config, config.baseUrl(), "chat", null, "  ");
        assertNull(disabled.transcriptionModel());
        assertEquals("key", disabled.apiKey());
        assertEquals("AI_NOT_CONFIGURED", assertThrows(MobileAiFailure.class,
            () -> disabled.requireTranscription(config.baseUrl(), "audio-model")).code);
    }

    @Test
    public void allowsAudioOnlyConfigurationAndRequiresAtLeastOneModel() {
        var onlyAudio = MobileAiConfig.save(null, "http://localhost/v1", " ", null, "speech-fixture");
        assertEquals("", onlyAudio.model());
        assertEquals("speech-fixture", onlyAudio.transcriptionModel());
        assertThrows(IllegalArgumentException.class, () -> MobileAiConfig.save(onlyAudio, onlyAudio.baseUrl(), "", null, " "));
    }
}
