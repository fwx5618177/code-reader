#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int injections;

static int scenario_is(const char *name) {
    const char *scenario = getenv("CODE_READER_RACE");
    return scenario != NULL && strcmp(scenario, name) == 0;
}

static int is_marker(const char *name) {
    return strlen(name) == 64 && strspn(name, "a") == 64;
}

// 修改原地字节并恢复 mtime，确保回归依赖真实内容而非长度或 mtime。
static void replace_bytes(int directory, const char *name, const char *bytes) {
    struct stat metadata;
    if (fstatat(directory, name, &metadata, AT_SYMLINK_NOFOLLOW) != 0) abort();
    struct timespec times[2] = { metadata.st_atimespec, metadata.st_mtimespec };
    size_t length = strlen(bytes);
    int file = openat(directory, name, O_WRONLY | O_NOFOLLOW);
    if (file < 0 || length != (size_t)metadata.st_size ||
        pwrite(file, bytes, length, 0) != (ssize_t)length || futimens(file, times) != 0) abort();
    close(file);
}

static void create_occupant(int directory, const char *name) {
    int file = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (file < 0 || write(file, "third", 5) != 5) abort();
    close(file);
}

static void create_directory_occupant(int parent, const char *name) {
    if (mkdirat(parent, name, 0700) != 0) abort();
    int directory = openat(parent, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (directory < 0) abort();
    create_occupant(directory, "item");
    close(directory);
}

static void before_publish(int directory, const char *name) {
    if (strcmp(name, "cas-race.md") != 0) return;
    if (injections == 0 && (scenario_is("publish") || scenario_is("publish-retarget"))) {
        ++injections;
        replace_bytes(directory, name, "other");
    } else if (injections == 1 && scenario_is("publish-retarget")) {
        ++injections;
        replace_bytes(directory, name, "third");
    }
}

static int intercept_renameat(int source, const char *old, int destination, const char *new) {
    before_publish(destination, new);
    return renameat(source, old, destination, new);
}

static int intercept_renameatx_np(int source, const char *old, int destination, const char *new, unsigned flags) {
    if (flags & RENAME_SWAP) before_publish(destination, new);
    if (injections == 0 && (flags & RENAME_EXCL) && scenario_is("manage-relocate") &&
        strcmp(old, "cas-race.md") == 0 && strcmp(new, "moved.md") == 0) {
        ++injections;
        replace_bytes(source, old, "other");
    }
    if ((flags & RENAME_EXCL) && strcmp(old, "manual-trash.md") == 0 && strcmp(new, old) == 0) {
        if (injections == 0 && (scenario_is("manage-trash") || scenario_is("manage-trash-occupied"))) {
            ++injections;
            replace_bytes(source, old, "other");
        } else if (injections == 1 && scenario_is("manage-trash-occupied")) {
            ++injections;
            create_occupant(destination, new);
        }
    }
    if (injections == 0 && (flags & RENAME_EXCL) && strcmp(old, "dir-race") == 0 && strcmp(new, "dir-moved") == 0) {
        if (scenario_is("manage-directory")) {
            ++injections;
            if (renameat(source, old, source, "dir-displaced") != 0) abort();
            create_directory_occupant(source, old);
        } else if (scenario_is("manage-directory-occupied")) {
            ++injections;
            create_directory_occupant(destination, new);
        }
    }
    if ((flags & RENAME_EXCL) && (scenario_is("trash") || scenario_is("trash-occupied") || scenario_is("exchange"))) {
        if (injections == 0 && (strcmp(old, "cas-race.md") == 0 || is_marker(old))) {
            ++injections;
            replace_bytes(source, old, "other");
        } else if (injections == 1 && scenario_is("trash-occupied") && strcmp(new, "cas-race.md") == 0) {
            ++injections;
            create_occupant(destination, new);
        }
    }
    return renameatx_np(source, old, destination, new, flags);
}

static int intercept_unlinkat(int parent, const char *name, int flags) {
    if (injections == 0 && scenario_is("exchange") && is_marker(name)) {
        ++injections;
        replace_bytes(parent, name, "other");
    }
    return unlinkat(parent, name, flags);
}

static int intercept_fstat(int descriptor, struct stat *metadata) {
    int result = fstat(descriptor, metadata);
    if (result == 0 && injections == 0 && scenario_is("manage-revision")) {
        char path[1024];
        if (fcntl(descriptor, F_GETPATH, path) != 0) return result;
        char *name = strrchr(path, '/');
        if (name != NULL && strcmp(name + 1, "revision-race.png") == 0) {
            ++injections;
            *name = '\0';
            int directory = open(path, O_RDONLY | O_DIRECTORY);
            if (directory < 0 || renameat(directory, "revision-race.png", directory, "old-revision.png") != 0) abort();
            create_occupant(directory, "revision-race.png");
            close(directory);
        }
    }
    return result;
}

#define INTERPOSE(replacement, original) \
    __attribute__((used, section("__DATA,__interpose"))) \
    static const struct { const void *replacement; const void *original; } bind_##original = { \
        (const void *)(unsigned long)&replacement, (const void *)(unsigned long)&original \
    };

INTERPOSE(intercept_renameat, renameat)
INTERPOSE(intercept_renameatx_np, renameatx_np)
INTERPOSE(intercept_unlinkat, unlinkat)
INTERPOSE(intercept_fstat, fstat)
