#include <libproc.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <errno.h>
#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

// Keep descendants across samples even after reparenting. Check the birth
// time again before signalling so an old entry cannot target a reused PID.
typedef struct {
    pid_t pid;
    uint64_t birth;
} Process;

static Process *tree;
static size_t count, capacity;

static bool usage(pid_t pid, struct rusage_info_v2 *info) {
    return proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)info) == 0;
}

static void remember(pid_t pid) {
    for (size_t i = 0; i < count; ++i)
        if (tree[i].pid == pid) return;
    struct rusage_info_v2 info;
    if (!usage(pid, &info)) return;
    if (count == capacity) {
        capacity = capacity ? capacity * 2 : 16;
        tree = realloc(tree, capacity * sizeof(Process));
        if (!tree) exit(1);
    }
    tree[count++] = (Process){pid, info.ri_proc_start_abstime};
}

static void children(pid_t parent) {
    static pid_t *pids;
    static int bytes = 64 * sizeof(pid_t);
    int used;
    for (;;) {
        pids = realloc(pids, bytes);
        if (!pids) exit(1);
        used = proc_listpids(PROC_PPID_ONLY, parent, pids, bytes);
        if (used < bytes) break;
        bytes *= 2;
    }
    for (int i = 0; i < used / (int)sizeof(pid_t); ++i)
        if (pids[i] > 0) remember(pids[i]);
}

static bool current(Process p, struct rusage_info_v2 *info) {
    return usage(p.pid, info) && info->ri_proc_start_abstime == p.birth &&
           !info->ri_proc_exit_abstime;
}

static uint64_t micros(struct timeval t) {
    return (uint64_t)t.tv_sec * 1000000 + t.tv_usec;
}

int main(int argc, char **argv) {
    if (argc == 2) {
        struct xsw_usage swap;
        size_t size = sizeof(swap);
        if (sysctlbyname("vm.swapusage", &swap, &size, NULL, 0)) return 1;
        printf("%" PRIu64 "\n", (uint64_t)swap.xsu_used);
        return 0;
    }
    if (argc < 3) return 1;
    uint64_t limit = strtoull(argv[1], NULL, 10);
    pid_t root = fork();
    if (root < 0) return 1;
    if (!root) {
        close(3);
        execvp(argv[2], argv + 2);
        _exit(errno == ENOENT ? 127 : 126);
    }

    bool killed = false, finished = false;
    int status;
    uint64_t peak = 0, cpu = 0, reaped = 0;
    do {
        if (!finished) remember(root);
        uint64_t footprint = 0, live = 0;
        for (size_t i = 0; i < count;) {
            Process p = tree[i];
            struct rusage_info_v2 info;
            if (!current(p, &info)) {
                tree[i] = tree[--count];
                continue;
            }
            children(p.pid);
            footprint += info.ri_phys_footprint;
            live += info.ri_user_time + info.ri_system_time +
                    info.ri_child_user_time + info.ri_child_system_time;
            ++i;
        }
        if (footprint > peak) peak = footprint;
        if (live + reaped > cpu) cpu = live + reaped;
        if (limit && footprint > limit) killed = true;
        if (killed) {
            for (size_t i = 0; i < count; ++i) {
                struct rusage_info_v2 info;
                if (current(tree[i], &info)) kill(tree[i].pid, SIGKILL);
            }
        }
        if (!finished) {
            // wait4 includes CPU from children the job already waited for,
            // including short commands that ran entirely between samples.
            struct rusage ru;
            pid_t result = wait4(root, &status, WNOHANG, &ru);
            if (result < 0 && errno != EINTR) return 1;
            if (result == root) {
                finished = true;
                for (size_t i = 0; i < count; ++i) {
                    if (tree[i].pid == root) {
                        tree[i] = tree[--count];
                        break;
                    }
                }
                reaped = (micros(ru.ru_utime) + micros(ru.ru_stime)) * 1000;
                if (reaped > cpu) cpu = reaped;
                if (WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL) killed = true;
            }
        }
        if (!finished || count) usleep(10000);
    } while (!finished || count);

    dprintf(3, "{\"cpuMs\":%.6f,\"peakFootprintBytes\":%" PRIu64
            ",\"exitCode\":%d,\"signal\":%d,\"memoryKill\":%s}\n",
            cpu / 1e6, peak, WIFEXITED(status) ? WEXITSTATUS(status) : 0,
            WIFSIGNALED(status) ? WTERMSIG(status) : 0, killed ? "true" : "false");
    return 0;
}
