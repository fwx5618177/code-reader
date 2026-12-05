package com.codereader.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import org.junit.Test;

public class VaultShareRulesTest {
    @Test
    public void checksUserDestinationPathsWithoutRestrictingNormalFileExtensions() throws Exception {
        assertEquals("合同.docx", VaultShareRules.destination("资料/合同.docx")[1]);
        assertEquals("依赖清单", VaultShareRules.destination("依赖清单")[0]);
        for (String unsafe : new String[] {".trash/file", "../file", "/file", "C:/file", "a//file", "a\\file", "a?.bin", "a/."}) {
            assertThrows(IllegalArgumentException.class, () -> VaultShareRules.destination(unsafe));
        }
    }

    @Test
    public void normalizesDisplayNamesWhileRetainingFileExtensions() {
        assertEquals("安全文档.docx", VaultShareRules.fileName("../安全文档.docx"));
        assertEquals("文件_名字.pdf", VaultShareRules.fileName("文件:名字.pdf"));
        assertEquals("共享附件", VaultShareRules.fileName("  "));
        String longName = VaultShareRules.fileName("长".repeat(150) + ".docx");
        assertTrue(longName.endsWith(".docx"));
        assertTrue(longName.getBytes(StandardCharsets.UTF_8).length <= 255);
        assertTrue(VaultPath.validSegment(longName));
    }

    @Test
    public void onlyClassifiesStandaloneValidHttpLinksAndCanonicalIds() {
        assertEquals("https://example.org/path#section", VaultShareRules.webUrl(" https://example.org/path#section "));
        assertEquals("http://localhost:8787", VaultShareRules.webUrl("http://localhost:8787"));
        assertNull(VaultShareRules.webUrl("这里是正文 https://example.org/path"));
        assertNull(VaultShareRules.webUrl("file:///etc/hosts"));
        assertNull(VaultShareRules.webUrl("javascript:alert(1)"));
        assertNull(VaultShareRules.webUrl("https://"));
        assertTrue(VaultShareRules.validId("550e8400-e29b-41d4-a716-446655440000"));
        assertFalse(VaultShareRules.validId("../550e8400-e29b-41d4-a716-446655440000"));
    }
}
