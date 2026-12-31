#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pwd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

enum { TIMEOUT_MS = 10000, REQUEST_SIZE = 4096 };

static int64_t now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int ready(int fd, short events, int64_t deadline) {
    struct pollfd p = {.fd = fd, .events = events};
    for (;;) {
        int64_t left = deadline - now_ms();
        if (left <= 0) return 0;
        int result = poll(&p, 1, (int)left);
        if (result >= 0 || errno != EINTR) return result;
    }
}

static int dial(int64_t deadline) {
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    const char *dir = getenv("JOBBALANCER_STATE_DIR");
    const char *suffix = "/socket";
    if (!dir || !*dir) {
        dir = getenv("HOME");
        if (!dir || !*dir) {
            struct passwd *user = getpwuid(getuid());
            if (!user) return -1;
            dir = user->pw_dir;
        }
        suffix = "/.jobbalancer/socket";
    }
    if (snprintf(addr.sun_path, sizeof(addr.sun_path), "%s%s", dir, suffix)
        >= (int)sizeof(addr.sun_path)) return -1;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0)
        goto fail;
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) return fd;
    if (errno == EINPROGRESS && ready(fd, POLLOUT, deadline) > 0) {
        int error;
        socklen_t size = sizeof(error);
        if (!getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) && !error) return fd;
    }
fail:
    close(fd);
    return -1;
}

static int send_request(int fd, const char *data, size_t size, int64_t deadline) {
    while (size) {
        int result = ready(fd, POLLOUT, deadline);
        if (result <= 0) return result;
        ssize_t n = send(fd, data, size, MSG_NOSIGNAL);
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (n <= 0) return -1;
        data += n;
        size -= n;
    }
    return 1;
}

// Only the description is capped. execvp always gets the original argument vector.
static size_t describe(char *request, char **argv) {
    char cwd[1024], args[3000];
    if (!getcwd(cwd, sizeof(cwd))) cwd[0] = '\0';
    size_t used = 0;
    int count = 0;
    while (argv[count] && used < sizeof(args)) {
        size_t len = strnlen(argv[count], sizeof(args) - used - 1);
        memcpy(args + used, argv[count++], len);
        used += len;
        args[used++] = '\0';
    }
    int header = snprintf(request, REQUEST_SIZE, "run%c%ld%c%s%c%d", 0, (long)getpid(), 0, cwd, 0, count) + 1;
    memcpy(request + header, args, used);
    return header + used;
}

// After a lost connection the command starts within 10 s, unless a later
// connection stays up for 10 s: replies on short connections do not extend it.
static void await_go(char **argv) {
    char request[REQUEST_SIZE];
    size_t size = describe(request, argv);
    int64_t retry_until = 0;
    for (;;) {
        int64_t deadline = retry_until ? retry_until : now_ms() + TIMEOUT_MS;
        int fd = dial(deadline);
        if (fd < 0 && !retry_until) return;
        if (fd >= 0) {
            int64_t connected = now_ms();
            int result = send_request(fd, request, size, deadline);
            char line[16];
            size_t used = 0;
            while (result > 0 && (result = ready(fd, POLLIN, deadline)) > 0) {
                ssize_t n = recv(fd, line + used, 1, 0);
                if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
                if (n <= 0 || ++used == sizeof(line)) break;
                if (line[used - 1] != '\n') continue;
                line[used] = '\0';
                if (!strcmp(line, "go\n")) {
                    close(fd);
                    return;
                }
                if (!strcmp(line, "wait\n")) deadline = now_ms() + TIMEOUT_MS;
                used = 0;
            }
            close(fd);
            if (result == 0) return;
            if (!retry_until || now_ms() - connected >= TIMEOUT_MS) retry_until = now_ms() + TIMEOUT_MS;
        }
        if (now_ms() >= retry_until) return;
        poll(NULL, 0, 100);
    }
}

static int listed(const char *word, const char *const *list) {
    for (; *list; ++list)
        if (!strcmp(word, *list)) return 1;
    return 0;
}

// make, npm, python, swift run and cargo run are deliberately not queued: they can
// be servers that never end and would hold a place for ever.
static int heavy(const char *tool, char **argv) {
    static const char *const swift[] = {"build", "test", NULL};
    static const char *const cargo[] = {
        "build", "b", "test", "t", "check", "c", "clippy", "bench", "doc", "install", "nextest", NULL};
    static const char *const go[] = {"build", "test", "install", NULL};
    static const char *const queries[] = {
        "-version", "--version", "-list", "-showsdks", "-showBuildSettings", "-h", "-help", "--help",
        "-?", "-L", "-buildconf", "-formats", "-muxers", "-demuxers", "-devices", "-codecs",
        "-decoders", "-encoders", "-bsfs", "-protocols", "-filters", "-pix_fmts", "-layouts",
        "-sample_fmts", "-dispositions", "-colors", "-sources", "-sinks", "-hwaccels", NULL};
    const char *const *commands = !strcmp(tool, "swift") ? swift
        : !strcmp(tool, "cargo") ? cargo : !strcmp(tool, "go") ? go : NULL;
    if (commands) {
        for (char **arg = argv + 1; *arg; ++arg)
            if (**arg != '-' && **arg != '+') return listed(*arg, commands);
        return 0;
    }
    if (strcmp(tool, "xcodebuild") && strcmp(tool, "ninja") && strcmp(tool, "ffmpeg")) return 0;
    for (char **arg = argv + 1; *arg; ++arg)
        if (listed(*arg, queries)) return 0;
    return 1;
}

// The first executable of this name in PATH whose real path is not a file named
// jobbalancer, so neither this link nor a second installation is chosen.
static char *find(const char *name) {
    const char *dir = getenv("PATH");
    if (!dir) dir = "/usr/bin:/bin";
    for (;;) {
        size_t length = strcspn(dir, ":"), size = length + strlen(name) + 3;
        char *path = malloc(size), *real = NULL;
        struct stat info;
        if (path && snprintf(path, size, "%.*s/%s", length ? (int)length : 1, length ? dir : ".", name) > 0 &&
            !stat(path, &info) && S_ISREG(info.st_mode) && !access(path, X_OK) &&
            (real = realpath(path, NULL))) {
            const char *base = strrchr(real, '/');
            int ours = !strcmp(base ? base + 1 : real, "jobbalancer");
            free(real);
            if (!ours) return path;
        }
        free(path);
        if (!dir[length]) return NULL;
        dir += length + 1;
    }
}

// Run as the tool this link is named after, with the arguments unchanged.
static int shim(const char *name, char **argv) {
    char *path = find(name);
    if (!path) {
        fprintf(stderr, "%s: command not found\n", name);
        return 127;
    }
    if (heavy(name, argv)) await_go(argv);
    execv(path, argv);
    int error = errno;
    fprintf(stderr, "%s: %s\n", name, strerror(error));
    return error == ENOENT ? 127 : 126;
}

static int status(int json) {
    int64_t deadline = now_ms() + TIMEOUT_MS;
    int fd = dial(deadline);
    if (fd >= 0) {
        char buffer[4096];
        int length = snprintf(buffer, sizeof(buffer), "status%c%s", 0, json ? "json" : "text");
        int sent = send_request(fd, buffer, length + 1, deadline);
        int received = 0;
        while (sent > 0 && ready(fd, POLLIN, deadline) > 0) {
            ssize_t n = recv(fd, buffer, sizeof(buffer), 0);
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (n == 0 && received) {
                close(fd);
                return fflush(stdout) != 0;
            }
            if (n <= 0) break;
            if (fwrite(buffer, 1, n, stdout) != (size_t)n) return 1;
            received = 1;
        }
        close(fd);
    }
    fputs("jobbalancer: coordinator unavailable\n", stderr);
    return 1;
}

static int usage(void) {
    fputs("usage: jobbalancer run [--] <command> [<argument>...] | jobbalancer status [--json]\n", stderr);
    return 2;
}

int main(int argc, char **argv) {
    if (argc < 1) return usage();
    const char *name = strrchr(argv[0], '/');
    name = name ? name + 1 : argv[0];
    if (strcmp(name, "jobbalancer")) return shim(name, argv);
    if (argc >= 2 && !strcmp(argv[1], "status")) {
        if (argc == 2) return status(0);
        if (argc == 3 && !strcmp(argv[2], "--json")) return status(1);
        return usage();
    }
    if (argc < 3 || strcmp(argv[1], "run")) return usage();
    argv += 2;
    if (!strcmp(argv[0], "--")) ++argv;
    if (!argv[0]) return usage();

    await_go(argv);
    execvp(argv[0], argv);
    int error = errno;
    fprintf(stderr, "jobbalancer: %.*s: %s\n", (int)strcspn(argv[0], "\r\n"), argv[0], strerror(error));
    return error == ENOENT ? 127 : 126;
}
