#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <libkrun.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define FILTER_PORT 1080
#define FORWARDER_PORT 1081
#define STOPPED 143
#define LINUX_RLIMIT_NOFILE "7"

static void die(const char *what, int err) {
  fprintf(stderr, "yce-starter: %s failed: %d (%s)\n", what, err, strerror(-err));
  exit(1);
}

static void usage(const char *why) {
  fprintf(stderr, "yce-starter: %s\nusage: yce-starter --disk F --project D --scratch D --run D --filter S"
                  " --forwarder S --cpus N --memory MiB [--harness D] [--input]\n", why);
  exit(2);
}

static void *watch_stdin(void *arg) {
  (void)arg;
  char b[64];
  for (;;) {
    ssize_t n = read(0, b, sizeof b);
    if (n == 0 || (n < 0 && errno != EINTR)) _exit(STOPPED);
  }
  return NULL;
}

int main(int argc, char **argv) {
  const char *disk = NULL, *project = NULL, *scratch = NULL, *run = NULL, *filter = NULL, *forwarder = NULL;
  const char *harness = NULL;
  int cpus = 0, mem = 0, input = 0, opt;
  static struct option opts[] = {
    {"disk", required_argument, 0, 'd'},    {"project", required_argument, 0, 'p'},
    {"scratch", required_argument, 0, 's'}, {"run", required_argument, 0, 'r'},
    {"filter", required_argument, 0, 'f'},  {"forwarder", required_argument, 0, 'w'},
    {"cpus", required_argument, 0, 'c'},    {"memory", required_argument, 0, 'm'},
    {"harness", required_argument, 0, 'h'}, {"input", no_argument, 0, 'i'},
    {0, 0, 0, 0}};
  while ((opt = getopt_long(argc, argv, "", opts, NULL)) != -1) {
    switch (opt) {
      case 'd': disk = optarg; break;
      case 'p': project = optarg; break;
      case 's': scratch = optarg; break;
      case 'r': run = optarg; break;
      case 'f': filter = optarg; break;
      case 'w': forwarder = optarg; break;
      case 'c': cpus = atoi(optarg); break;
      case 'm': mem = atoi(optarg); break;
      case 'h': harness = optarg; break;
      case 'i': input = 1; break;
      default: usage("unknown option");
    }
  }
  if (optind != argc) usage("no arguments beyond the options");
  if (!disk || !project || !scratch || !run || !filter || !forwarder) usage("every option is required");
  if (cpus < 1 || cpus > 64 || mem < 256) usage("--cpus 1..64 and --memory of at least 256 MiB");

  int guest_err = fcntl(3, F_GETFD) == -1 ? 2 : 3;
  int guest_in;
  if (input) {
    if (fcntl(4, F_GETFD) == -1) usage("--input wants the guest's input on fd 4");
    guest_in = 4;
  } else {
    guest_in = open("/dev/null", O_RDONLY);
    if (guest_in < 0) die("open /dev/null", -errno);
  }

  int err;
  if ((err = krun_set_log_level(1))) die("set_log_level", err);
  int ctx = krun_create_ctx();
  if (ctx < 0) die("create_ctx", ctx);
  if ((err = krun_set_vm_config(ctx, cpus, mem))) die("set_vm_config", err);
  if ((err = krun_add_disk(ctx, "root", disk, true))) die("add_disk", err);
  if ((err = krun_set_root_disk_remount(ctx, "/dev/vda", "ext4", "ro"))) die("set_root_disk_remount", err);
  if ((err = krun_add_virtiofs3(ctx, "project", project, 0, true))) die("add_virtiofs3 project", err);
  if ((err = krun_add_virtiofs3(ctx, "scratch", scratch, 0, false))) die("add_virtiofs3 scratch", err);
  if ((err = krun_add_virtiofs3(ctx, "run", run, 0, true))) die("add_virtiofs3 run", err);
  if (harness && (err = krun_add_virtiofs3(ctx, "harness", harness, 0, true))) die("add_virtiofs3 harness", err);
  // No virtio-net device, and the vsock device has no TSI: the guest's own sockets stay in the guest.
  if ((err = krun_disable_implicit_vsock(ctx))) die("disable_implicit_vsock", err);
  if ((err = krun_add_vsock(ctx, 0))) die("add_vsock", err);
  if ((err = krun_add_vsock_port2(ctx, FILTER_PORT, filter, false))) die("add_vsock_port2 filter", err);
  if ((err = krun_add_vsock_port2(ctx, FORWARDER_PORT, forwarder, false))) die("add_vsock_port2 forwarder", err);
  if ((err = krun_disable_implicit_console(ctx))) die("disable_implicit_console", err);
  if ((err = krun_add_virtio_console_default(ctx, guest_in, 1, guest_err))) die("add_virtio_console_default", err);
  if ((err = krun_set_balloon_free_page_reporting_mode(ctx, KRUN_FREE_PAGE_REPORTING_MODE_REPLACE)))
    die("balloon mode", err);
  const char *rlimits[] = {LINUX_RLIMIT_NOFILE "=65536:65536", NULL};
  if ((err = krun_set_rlimits(ctx, rlimits))) die("set_rlimits", err);
  if ((err = krun_set_workdir(ctx, "/"))) die("set_workdir", err);
  // The guest has no clock of its own worth trusting: it is told the host's time.
  char now[32];
  snprintf(now, sizeof now, "YCE_NOW=%lld", (long long)time(NULL));
  const char *args[] = {NULL};
#ifdef __linux__
  // On Linux libkrun's shared folders take a write only from root and this process's own user, so the guest runs the
  // harness under this process's ids, whatever ids its image gives the agent: one image for every host user.
  char ids[48];
  snprintf(ids, sizeof ids, "YCE_IDS=%u:%u", (unsigned)getuid(), (unsigned)getgid());
  const char *envs[] = {now, ids, NULL};
#else
  const char *envs[] = {now, NULL};
#endif
  if ((err = krun_set_exec(ctx, "/agent/init.sh", args, envs))) die("set_exec", err);

  pthread_t t;
  if ((err = pthread_create(&t, NULL, watch_stdin, NULL))) die("pthread_create", -err);
  err = krun_start_enter(ctx);
  die("start_enter", err);
}
