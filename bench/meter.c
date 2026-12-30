#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <errno.h>
#include <inttypes.h>
#include <signal.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// Keep descendants across samples even after reparenting. Check the birth
// time again before signalling so an old entry cannot target a reused PID.
typedef struct {
    pid_t pid;
    uint64_t birth;
    uint64_t orphanTicks;
} Process;

static Process *tree;
static size_t count, capacity;
static char marker[64];
static char *args;
static int argmax;
static uint64_t started;

static bool usage(pid_t pid, struct rusage_info_v2 *info) {
    return proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)info) == 0;
}

static void remember(pid_t pid, const struct rusage_info_v2 *info) {
    if (count == capacity) {
        capacity = capacity ? capacity * 2 : 16;
        tree = realloc(tree, capacity * sizeof(Process));
        if (!tree) exit(1);
    }
    tree[count++] = (Process){.pid = pid, .birth = info->ri_proc_start_abstime};
}

// launchd adopts children even when setsid() moved them to another group.
// Match a complete inherited environment entry, skipping the executable and argv.
static bool marked(pid_t pid) {
    int mib[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = argmax;
    if (sysctl(mib, 3, args, &size, NULL, 0) || size <= sizeof(int)) return false;
    int argc;
    memcpy(&argc, args, sizeof(argc));
    char *end = args + size;
    char *p = memchr(args + sizeof(argc), 0, size - sizeof(argc));
    if (!p) return false;
    while (p < end && !*p) ++p;
    while (p < end) {
        char *next = memchr(p, 0, end - p);
        if (!next) break;
        if (argc > 0) --argc;
        else if (!strcmp(p, marker)) return true;
        p = next + 1;
    }
    return false;
}

static uint64_t ticks(const struct rusage_info_v2 *info) {
    return info->ri_user_time + info->ri_system_time +
           info->ri_child_user_time + info->ri_child_system_time;
}

static void track(pid_t pid, bool adopted) {
    size_t i = 0;
    while (i < count && tree[i].pid != pid) ++i;
    if (i < count && !adopted) return;

    struct rusage_info_v2 info;
    if (!usage(pid, &info) || info.ri_proc_exit_abstime) return;
    if (i == count) {
        if (adopted && (info.ri_proc_start_abstime < started || !marked(pid))) return;
        remember(pid, &info);
    }
    // Only launchd's direct children are outside the former parent's wait4.
    // Capture the handoff even if the child exits before the next sample.
    if (adopted && tree[i].birth == info.ri_proc_start_abstime)
        tree[i].orphanTicks = ticks(&info);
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
        if (pids[i] > 0) track(pids[i], parent == 1);
}

static bool current(Process p, struct rusage_info_v2 *info) {
    return usage(p.pid, info) && info->ri_proc_start_abstime == p.birth &&
           !info->ri_proc_exit_abstime;
}

static uint64_t micros(struct timeval t) {
    return (uint64_t)t.tv_sec * 1000000 + t.tv_usec;
}

static double meter_ms(void) {
    struct rusage ru;
    if (getrusage(RUSAGE_SELF, &ru)) exit(1);
    return (micros(ru.ru_utime) + micros(ru.ru_stime)) / 1000.0;
}

static int memory_level(void) {
    int level;
    size_t size = sizeof(level);
    if (sysctlbyname("kern.memorystatus_level", &level, &size, NULL, 0) ||
        level < 0 || level > 100) return 0;
    return level;
}

int main(int argc, char **argv) {
    if (argc == 2) {
        struct xsw_usage swap;
        size_t size = sizeof(swap);
        if (sysctlbyname("vm.swapusage", &swap, &size, NULL, 0)) return 1;
        printf("{\"swapBytes\":%" PRIu64 ",\"memoryLevel\":%d}\n",
               (uint64_t)swap.xsu_used, memory_level());
        return 0;
    }
    if (argc < 3) return 1;
    uint64_t limit = strtoull(argv[1], NULL, 10);
    mach_timebase_info_data_t scale;
    size_t size = sizeof(argmax);
    if (mach_timebase_info(&scale) != KERN_SUCCESS ||
        sysctlbyname("kern.argmax", &argmax, &size, NULL, 0)) return 1;
    args = malloc(argmax);
    if (!args) return 1;
    snprintf(marker, sizeof(marker), "JOBBALANCER_METER=%08x%08x%08x%08x",
             arc4random(), arc4random(), arc4random(), arc4random());
    if (putenv(marker)) return 1;
    started = mach_absolute_time();
    pid_t root = fork();
    if (root < 0) return 1;
    if (!root) {
        close(3);
        execvp(argv[2], argv + 2);
        _exit(errno == ENOENT ? 127 : 126);
    }

    bool killed = false, finished = false;
    int status;
    uint64_t peak = 0, orphanTicks = 0, reaped = 0;
    uint64_t lastReport = started;
    do {
        if (!finished) track(root, false);
        uint64_t footprint = 0, liveTicks = 0;
        bool haveRoot = finished;
        for (size_t i = 0; i < count;) {
            Process p = tree[i];
            struct rusage_info_v2 info;
            if (!current(p, &info)) {
                orphanTicks += p.orphanTicks;
                tree[i] = tree[--count];
                continue;
            }
            children(p.pid);
            footprint += info.ri_phys_footprint;
            liveTicks += ticks(&info);
            if (p.pid == root) haveRoot = true;
            if (p.orphanTicks) tree[i].orphanTicks = ticks(&info);
            ++i;
        }
        if (footprint > peak) peak = footprint;
        if (limit && footprint > limit) killed = true;
        if (killed) {
            for (size_t i = 0; i < count; ++i) {
                struct rusage_info_v2 info;
                if (current(tree[i], &info)) kill(tree[i].pid, SIGKILL);
            }
        }
        // Report before wait4 moves the root's CPU from live to reaped.
        uint64_t now = mach_absolute_time();
        if (haveRoot && (now - lastReport) * scale.numer / scale.denom >= 50000000) {
            double cpu = reaped + (double)(orphanTicks + liveTicks) * scale.numer / scale.denom;
            dprintf(3, "{\"cpuMs\":%.6f,\"meterMs\":%.6f,\"footprintBytes\":%" PRIu64
                    ",\"memoryLevel\":%d}\n", cpu / 1e6, meter_ms(), footprint, memory_level());
            lastReport = now;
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
                if (WIFSIGNALED(status) && WTERMSIG(status) == SIGKILL) killed = true;
            }
        }
        // Scan after wait4, including on the pass that would otherwise finish.
        size_t known = count;
        children(1);
        if ((!finished || count) && count == known) usleep(10000);
    } while (!finished || count);

    double cpu = reaped + (double)orphanTicks * scale.numer / scale.denom;
    dprintf(3, "{\"cpuMs\":%.6f,\"meterMs\":%.6f,\"peakFootprintBytes\":%" PRIu64
            ",\"memoryLevel\":%d,\"exitCode\":%d,\"signal\":%d,\"memoryKill\":%s}\n",
            cpu / 1e6, meter_ms(), peak, memory_level(), WIFEXITED(status) ? WEXITSTATUS(status) : 0,
            WIFSIGNALED(status) ? WTERMSIG(status) : 0, killed ? "true" : "false");
    return 0;
}
