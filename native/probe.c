#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/sysctl.h>

static void read_value(const char *name, void *value, size_t size) {
    if (sysctlbyname(name, value, &size, NULL, 0)) {
        perror(name);
        exit(1);
    }
}

typedef struct {
    uint64_t footprint;
    uint64_t ticks;
} Usage;

static uint64_t measure(pid_t pid, Usage *sum) {
    struct rusage_info_v2 info;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V2, (rusage_info_t *)&info) ||
        info.ri_proc_exit_abstime) return 0;

    sum->footprint += info.ri_phys_footprint;
    // Child times include children already reaped by this process.
    sum->ticks += info.ri_user_time + info.ri_system_time +
                  info.ri_child_user_time + info.ri_child_system_time;

    pid_t *children = NULL;
    int bytes = 16 * sizeof(pid_t), used;
    for (;;) {
        children = realloc(children, bytes);
        if (!children) exit(1);
        used = proc_listpids(PROC_PPID_ONLY, pid, children, bytes);
        if (used < bytes) break;
        bytes *= 2;
    }
    for (int i = 0; i < used / (int)sizeof(pid_t); ++i)
        if (children[i] > 0) measure(children[i], sum);
    free(children);
    return info.ri_proc_start_abstime;
}

// Parent, grandparent and so on, so the coordinator can tell nested commands.
static void print_ancestors(pid_t pid) {
    struct proc_bsdshortinfo info;
    const char *separator = "";
    fputs(",\"ancestors\":[", stdout);
    while (proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, sizeof(info)) == sizeof(info) &&
           info.pbsi_ppid > 0) {
        pid = (pid_t)info.pbsi_ppid;
        printf("%s%d", separator, pid);
        separator = ",";
    }
    putchar(']');
}

int main(int argc, char **argv) {
    int cores, perflevels, level, pressure;
    uint64_t memory;
    struct xsw_usage swap;
    mach_timebase_info_data_t scale;
    if (mach_timebase_info(&scale) != KERN_SUCCESS) return 1;
    read_value("hw.physicalcpu", &cores, sizeof(cores));
    size_t size = sizeof(perflevels);
    // Macs without performance levels print none.
    if (sysctlbyname("hw.nperflevels", &perflevels, &size, NULL, 0)) perflevels = 0;
    read_value("hw.memsize", &memory, sizeof(memory));
    read_value("kern.memorystatus_level", &level, sizeof(level));
    read_value("kern.memorystatus_vm_pressure_level", &pressure, sizeof(pressure));
    read_value("vm.swapusage", &swap, sizeof(swap));

    printf("{\"cores\":%d,\"levels\":[", cores);
    for (int i = 0; i < perflevels; ++i) {
        char key[64], name[256];
        int count;
        snprintf(key, sizeof(key), "hw.perflevel%d.name", i);
        read_value(key, name, sizeof(name));
        snprintf(key, sizeof(key), "hw.perflevel%d.physicalcpu", i);
        read_value(key, &count, sizeof(count));
        printf("%s{\"name\":\"%s\",\"cores\":%d}", i ? "," : "", name, count);
    }
    printf("],\"memoryBytes\":%" PRIu64 ",\"memoryLevel\":%d,\"pressureLevel\":%d,\"swapBytes\":%" PRIu64
           ",\"processes\":[", memory, level, pressure, (uint64_t)swap.xsu_used);
    for (int i = 1; i < argc; ++i) {
        char *end;
        long pid = strtol(argv[i], &end, 10);
        if (*end || pid <= 0 || pid > INT_MAX) return 1;
        Usage sum = {0};
        uint64_t birth = measure((pid_t)pid, &sum);
        double cpu_ms = (double)sum.ticks * scale.numer / scale.denom / 1e6;
        printf("%s{\"pid\":%ld,\"startTime\":%" PRIu64 ",\"alive\":%s,"
               "\"footprintBytes\":%" PRIu64 ",\"cpuMs\":%.6f",
               i == 1 ? "" : ",", pid, birth, birth ? "true" : "false", sum.footprint, cpu_ms);
        print_ancestors((pid_t)pid);
        putchar('}');
    }
    puts("]}");
    return 0;
}
