#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <unistd.h>

// First set up a distinctive caller, then report what made it through exec.
int main(int argc, char **argv) {
    struct rlimit limit;
    sigset_t mask;
    if (getrlimit(RLIMIT_NOFILE, &limit)) return 1;
    if (argc > 1) {
        limit.rlim_cur = 64;
        sigemptyset(&mask);
        sigaddset(&mask, SIGUSR2);
        if (setrlimit(RLIMIT_NOFILE, &limit) || sigprocmask(SIG_BLOCK, &mask, NULL) ||
            signal(SIGUSR1, SIG_IGN) == SIG_ERR || signal(SIGPIPE, SIG_DFL) == SIG_ERR ||
            signal(SIGXFSZ, SIG_DFL) == SIG_ERR || dup2(1, 8) < 0) return 1;
        execvp(argv[1], argv + 1);
        return 1;
    }
    if (sigprocmask(SIG_BLOCK, NULL, &mask)) return 1;
    printf("limit=%llu blocked=%d", (unsigned long long)limit.rlim_cur, sigismember(&mask, SIGUSR2));
    int signals[] = {SIGUSR1, SIGPIPE, SIGXFSZ};
    for (int i = 0; i < 3; ++i) {
        struct sigaction action;
        if (sigaction(signals[i], NULL, &action)) return 1;
        printf(" ignored=%d", action.sa_handler == SIG_IGN);
    }
    for (int fd = 3; fd < 64; ++fd)
        if (fcntl(fd, F_GETFD) >= 0) printf(" fd=%d", fd);
    printf(" value=%s\n", getenv("TEST_VALUE"));
    return 0;
}
