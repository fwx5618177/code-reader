#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int run(const char *command, char *const arguments[]) {
  pid_t child;
  int result = posix_spawn(&child, command, NULL, NULL, arguments, environ);
  if (result != 0) return result;

  int status;
  while (waitpid(child, &status, 0) == -1) {
    if (errno != EINTR) return errno;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : EIO;
}

static int open_app(char *path) {
  char *const arguments[] = {"/usr/bin/open", "-n", path, NULL};
  return run(arguments[0], arguments);
}

static void report(const char *file, const char *message, int error) {
  FILE *output = fopen(file, "w");
  if (output == NULL) return;
  fprintf(output, "%s (%d)\n", message, error);
  fclose(output);
}

// 仅处理调用者在当前安装目录内创建的暂存目录。
static char *stage_directory(const char *target, const char *incoming) {
  const char *target_name = strrchr(target, '/');
  const char *app_name = strrchr(incoming, '/');
  if (target[0] != '/' || incoming[0] != '/' || !target_name || !app_name) return NULL;
  size_t parent_len = (size_t)(target_name - target + 1);
  const char prefix[] = ".code-reader-update-";
  if (strncmp(target, incoming, parent_len) != 0 ||
      strncmp(incoming + parent_len, prefix, sizeof(prefix) - 1) != 0 ||
      strchr(incoming + parent_len, '/') != app_name ||
      strcmp(app_name, "/Code Reader.app") != 0) return NULL;
  return strndup(incoming, (size_t)(app_name - incoming));
}

int main(int argc, char *argv[]) {
  if (argc != 5) return EINVAL;
  char *end;
  long parent = strtol(argv[1], &end, 10);
  if (*end || parent <= 1 || parent > 2147483647L) return EINVAL;
  char *target = argv[2];
  char *incoming = argv[3];
  const char *failure = argv[4];
  char *directory = stage_directory(target, incoming);
  if (!directory) return EINVAL;

  struct stat original, installed;
  int result = lstat(target, &original);
  if (result != 0 || !S_ISDIR(original.st_mode)) {
    report(failure, "Installed application is missing", result ? errno : EINVAL);
    free(directory);
    return ENOENT;
  }
  puts("READY");
  fflush(stdout);

  // Electron 的主进程完成落盘和清理后，安装器才能交换两个包。
  for (int seconds = 0; seconds < 120; seconds++) {
    if (kill((pid_t)parent, 0) == -1 && errno == ESRCH) break;
    if (seconds == 119) {
      report(failure, "Previous application did not exit", ETIMEDOUT);
      free(directory);
      return ETIMEDOUT;
    }
    sleep(1);
  }
  if (lstat(target, &installed) != 0 ||
      original.st_dev != installed.st_dev || original.st_ino != installed.st_ino) {
    report(failure, "Installed application changed before replacement", ESTALE);
    free(directory);
    return ESTALE;
  }

  // 交换保留原路径和旧包。新包无法启动时，用同一操作恢复旧包。
  if (renamex_np(target, incoming, RENAME_SWAP) != 0) {
    result = errno;
    report(failure, "Cannot replace application", result);
    open_app(target);
  } else if ((result = open_app(target)) != 0) {
    if (renamex_np(target, incoming, RENAME_SWAP) != 0) {
      report(failure, "Cannot restore previous application", errno);
      free(directory);
      return result;
    }
    report(failure, "Cannot open updated application", result);
    open_app(target);
  }

  char *const cleanup[] = {"/bin/rm", "-rf", "--", directory, NULL};
  run(cleanup[0], cleanup);
  free(directory);
  return result;
}
