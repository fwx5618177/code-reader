package com.codereader.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import java.nio.charset.CharacterCodingException;
import org.junit.Test;

public class VaultTextTest {
    @Test
    public void acceptsOnlyVisibleRelativeTextPaths() {
        assertArrayEquals(new String[] {"笔记", "例子.TEX"}, VaultText.path("笔记/例子.TEX"));
        assertArrayEquals(new String[] {"项目", "需求.CANVAS"}, VaultText.path("项目/需求.CANVAS"));
        assertArrayEquals(new String[] {"计划.base"}, VaultText.path("计划.base"));
        for (String path : new String[] {
            "/a.md", "../a.md", "notes/./a.md", "notes//a.md", "C:/a.md", "a\\b.md",
            "notes/.private/a.md", ".hidden.md", "a.md/", "a.pdf", "a\0.md"
        }) {
            assertThrows(path, IllegalArgumentException.class, () -> VaultText.path(path));
        }
    }

    @Test
    public void preservesExactUtf8AndHashesActualBytes() throws Exception {
        byte[] bytes = {(byte) 0xef, (byte) 0xbb, (byte) 0xbf, 'a', '\r', '\n'};
        assertEquals("\ufeffa\r\n", VaultText.decode(bytes));
        assertArrayEquals(bytes, VaultText.encode("\ufeffa\r\n"));
        assertEquals("ea3948106c12d96eaf84d4bb8be214b194c3442acb99a3005251960b0ec2ba63", VaultText.revision(bytes));
    }

    @Test
    public void refusesLossyUtf8Conversion() {
        assertThrows(CharacterCodingException.class, () -> VaultText.decode(new byte[] {(byte) 0xff}));
        assertThrows(CharacterCodingException.class, () -> VaultText.encode("\ud800"));
    }
}
