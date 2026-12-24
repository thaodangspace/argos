/*
 * Argos v2 Phase 4 E2E-only native helper (never shipped; test probe code).
 *
 * Exposes the OS primitives the probes need through one compiled N-API addon so there is no
 * Python dependency for ownership locking and no spawned monitor process for memory sampling:
 *
 *  - lockFcntl(fd) / unlockFcntl(fd): classic POSIX record lock (process-associated, released by
 *    the kernel when the owning process exits, never inherited by a child after fork).
 *  - lockFlock(fd) / unlockFlock(fd): BSD open-file-description lock (used only in the probe's
 *    mechanism comparison; inherited through a duplicated descriptor).
 *  - sampleProcessTree(rootPid): sums resident memory and CPU time of rootPid and every
 *    descendant, read from /proc on Linux and libproc on macOS. It backs the operator-approved
 *    (decision B) sampled total-RSS threshold monitor, not a hard cap: transient overshoot is
 *    possible and interval occurrence is not guaranteed; observed excess kills the whole tree and
 *    unavailable or incomplete accounting fails closed.
 *
 * Every lock success also marks the descriptor FD_CLOEXEC so a spawned child never receives it.
 */

#define NAPI_VERSION 8
#include <node_api.h>

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/types.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <libproc.h>
#include <mach/mach_time.h>
#include <sys/proc_info.h>
#endif

static napi_value int32_result(napi_env env, int32_t value) {
  napi_value result;
  if (napi_create_int32(env, value, &result) != napi_ok) return NULL;
  return result;
}

static int32_t get_int32_arg(napi_env env, napi_value value) {
  int32_t parsed = -1;
  if (napi_get_value_int32(env, value, &parsed) != napi_ok) return -1;
  return parsed;
}

static int is_vanished_error(int code) {
  return code == ENOENT || code == ESRCH || code == ENOTDIR;
}

static int mark_cloexec(int fd) {
  int flags = fcntl(fd, F_GETFD);
  if (flags < 0) return errno;
  if (fcntl(fd, F_SETFD, flags | FD_CLOEXEC) < 0) return errno;
  return 0;
}

static napi_value lock_fcntl(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return int32_result(env, EINVAL);
  }
  int fd = get_int32_arg(env, argv[0]);
  if (fd < 0) return int32_result(env, EINVAL);
  struct flock lock;
  memset(&lock, 0, sizeof(lock));
  lock.l_type = F_WRLCK;
  lock.l_whence = SEEK_SET;
  lock.l_start = 0;
  lock.l_len = 0;
  if (fcntl(fd, F_SETLK, &lock) < 0) return int32_result(env, errno);
  int cloexec = mark_cloexec(fd);
  if (cloexec != 0) {
    lock.l_type = F_UNLCK;
    (void)fcntl(fd, F_SETLK, &lock);
    return int32_result(env, cloexec);
  }
  return int32_result(env, 0);
}

static napi_value unlock_fcntl(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return int32_result(env, EINVAL);
  }
  int fd = get_int32_arg(env, argv[0]);
  if (fd < 0) return int32_result(env, EINVAL);
  struct flock lock;
  memset(&lock, 0, sizeof(lock));
  lock.l_type = F_UNLCK;
  lock.l_whence = SEEK_SET;
  lock.l_start = 0;
  lock.l_len = 0;
  if (fcntl(fd, F_SETLK, &lock) < 0) return int32_result(env, errno);
  return int32_result(env, 0);
}

static napi_value lock_flock(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return int32_result(env, EINVAL);
  }
  int fd = get_int32_arg(env, argv[0]);
  if (fd < 0) return int32_result(env, EINVAL);
  if (flock(fd, LOCK_EX | LOCK_NB) < 0) return int32_result(env, errno);
  int cloexec = mark_cloexec(fd);
  if (cloexec != 0) {
    (void)flock(fd, LOCK_UN);
    return int32_result(env, cloexec);
  }
  return int32_result(env, 0);
}

static napi_value unlock_flock(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return int32_result(env, EINVAL);
  }
  int fd = get_int32_arg(env, argv[0]);
  if (fd < 0) return int32_result(env, EINVAL);
  if (flock(fd, LOCK_UN) < 0) return int32_result(env, errno);
  return int32_result(env, 0);
}

typedef struct {
  int pid;
  int ppid;
  uint64_t rssBytes;
  double cpuMs;
  int taskAvailable;
  int taskError;
} ProcessEntry;

typedef struct {
  ProcessEntry *items;
  size_t count;
  size_t capacity;
} ProcessList;

static int list_push(ProcessList *list, ProcessEntry entry) {
  if (list->count == list->capacity) {
    size_t next = list->capacity == 0 ? 256 : list->capacity * 2;
    ProcessEntry *grown = (ProcessEntry *)realloc(list->items, next * sizeof(ProcessEntry));
    if (grown == NULL) return 0;
    list->items = grown;
    list->capacity = next;
  }
  list->items[list->count++] = entry;
  return 1;
}

static napi_value sample_failure_code(napi_env env, const char *code, const char *message) {
  napi_value object;
  napi_value ok;
  napi_value error;
  napi_value code_value;
  if (napi_create_object(env, &object) != napi_ok) return NULL;
  napi_get_boolean(env, false, &ok);
  napi_set_named_property(env, object, "ok", ok);
  if (napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value) == napi_ok) {
    napi_set_named_property(env, object, "code", code_value);
  }
  if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &error) == napi_ok) {
    napi_set_named_property(env, object, "error", error);
  }
  return object;
}

static napi_value sample_failure(napi_env env, const char *message) {
  return sample_failure_code(env, "accounting_unavailable", message);
}

#if defined(__linux__)
static int read_proc_entry(const char *pidText, ProcessEntry *entry, char *error, size_t error_size) {
  char path[64];
  snprintf(path, sizeof(path), "/proc/%s/stat", pidText);
  errno = 0;
  FILE *file = fopen(path, "rb");
  if (file == NULL) {
    int open_error = errno;
    if (is_vanished_error(open_error)) return 0;
    snprintf(error, error_size, "unreadable /proc/%s/stat: %s", pidText, strerror(open_error));
    return -1;
  }
  char buffer[4096];
  errno = 0;
  size_t length = fread(buffer, 1, sizeof(buffer) - 1, file);
  int read_error = errno;
  int read_failed = ferror(file) != 0;
  fclose(file);
  if (length == 0) {
    errno = 0;
    if (access(path, F_OK) != 0 && is_vanished_error(errno)) return 0;
    snprintf(error, error_size, "unreadable /proc/%s/stat: empty snapshot", pidText);
    return -1;
  }
  if (read_failed) {
    snprintf(error, error_size, "unreadable /proc/%s/stat: %s", pidText, strerror(read_error));
    return -1;
  }
  if (length >= sizeof(buffer) - 1) {
    snprintf(error, error_size, "unreadable /proc/%s/stat: truncated snapshot", pidText);
    return -1;
  }
  buffer[length] = '\0';
  char *close_paren = strrchr(buffer, ')');
  if (close_paren == NULL) {
    snprintf(error, error_size, "unreadable /proc/%s/stat: malformed snapshot", pidText);
    return -1;
  }
  char *cursor = close_paren + 1;
  char *tokens[24];
  int token_count = 0;
  while (*cursor != '\0' && token_count < 24) {
    while (*cursor == ' ' || *cursor == '\t' || *cursor == '\n') cursor++;
    if (*cursor == '\0') break;
    tokens[token_count++] = cursor;
    while (*cursor != '\0' && *cursor != ' ' && *cursor != '\t' && *cursor != '\n') cursor++;
    if (*cursor != '\0') *cursor++ = '\0';
  }
  if (token_count < 22) {
    snprintf(error, error_size, "unreadable /proc/%s/stat: incomplete snapshot", pidText);
    return -1;
  }
  long clk_tck = sysconf(_SC_CLK_TCK);
  long page_size = sysconf(_SC_PAGESIZE);
  if (clk_tck <= 0 || page_size <= 0) {
    snprintf(error, error_size, "unreadable /proc/%s/stat: clock or page size unavailable", pidText);
    return -1;
  }
  long ppid = strtol(tokens[1], NULL, 10);
  long long utime = strtoll(tokens[11], NULL, 10);
  long long stime = strtoll(tokens[12], NULL, 10);
  long long rss_pages = strtoll(tokens[21], NULL, 10);
  entry->pid = atoi(pidText);
  entry->ppid = (int)ppid;
  entry->rssBytes = rss_pages > 0 ? (uint64_t)rss_pages * (uint64_t)page_size : 0;
  entry->cpuMs = ((double)(utime + stime) * 1000.0) / (double)clk_tck;
  entry->taskAvailable = 1;
  entry->taskError = 0;
  return 1;
}

static int collect_processes(ProcessList *list, char *error, size_t error_size) {
  DIR *directory = opendir("/proc");
  if (directory == NULL) {
    snprintf(error, error_size, "opendir(/proc) failed: %s", strerror(errno));
    return 0;
  }
  struct dirent *entry;
  while ((entry = readdir(directory)) != NULL) {
    const char *name = entry->d_name;
    if (name[0] < '0' || name[0] > '9') continue;
    int numeric = 1;
    for (const char *cursor = name; *cursor != '\0'; cursor++) {
      if (*cursor < '0' || *cursor > '9') {
        numeric = 0;
        break;
      }
    }
    if (!numeric) continue;
    ProcessEntry process;
    memset(&process, 0, sizeof(process));
    int status = read_proc_entry(name, &process, error, error_size);
    if (status < 0) {
      closedir(directory);
      return 0;
    }
    if (status == 0) continue;
    if (!list_push(list, process)) {
      closedir(directory);
      snprintf(error, error_size, "process snapshot allocation failed");
      return 0;
    }
  }
  closedir(directory);
  return 1;
}
#elif defined(__APPLE__)
static int collect_processes(ProcessList *list, char *error, size_t error_size) {
  int initial = proc_listallpids(NULL, 0);
  if (initial <= 0) {
    snprintf(error, error_size, "proc_listallpids failed: %s", strerror(errno));
    return 0;
  }
  size_t capacity = (size_t)initial + 64;
  pid_t *pids = (pid_t *)malloc(capacity * sizeof(pid_t));
  if (pids == NULL) {
    snprintf(error, error_size, "process list allocation failed");
    return 0;
  }
  int count = proc_listallpids(pids, (int)(capacity * sizeof(pid_t)));
  if (count < 0) {
    free(pids);
    snprintf(error, error_size, "proc_listallpids failed: %s", strerror(errno));
    return 0;
  }
  if ((size_t)count > capacity) count = (int)capacity;
  static mach_timebase_info_data_t timebase;
  static int have_timebase = 0;
  if (!have_timebase) {
    if (mach_timebase_info(&timebase) != KERN_SUCCESS) {
      free(pids);
      snprintf(error, error_size, "mach_timebase_info failed");
      return 0;
    }
    have_timebase = 1;
  }
  for (int index = 0; index < count; index++) {
    pid_t pid = pids[index];
    if (pid <= 0) continue;
    struct proc_bsdinfo bsd;
    memset(&bsd, 0, sizeof(bsd));
    errno = 0;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, sizeof(bsd)) <= 0) {
      int bsd_error = errno;
      if (is_vanished_error(bsd_error)) continue;
      // Other users' processes are unreadable (EPERM) and cannot be same-uid workload
      // descendants. If the workload root itself is unreadable it will be absent below and
      // reported as root_not_found, which an active caller refuses.
      continue;
    }
    struct proc_taskinfo task;
    memset(&task, 0, sizeof(task));
    int task_available = 1;
    int task_error = 0;
    errno = 0;
    if (proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &task, sizeof(task)) <= 0) {
      task_error = errno;
      if (is_vanished_error(task_error)) {
        // Process exited between the BSD and task probes: verified exit, not missing accounting.
        continue;
      }
      task_available = 0;
    }
    double cpu_ms = 0.0;
    if (task_available) {
      double ticks = (double)(task.pti_total_user + task.pti_total_system);
      cpu_ms = (ticks * (double)timebase.numer / (double)timebase.denom) / 1000000.0;
    }
    ProcessEntry process;
    process.pid = (int)pid;
    process.ppid = (int)bsd.pbi_ppid;
    process.rssBytes = task_available ? (uint64_t)task.pti_resident_size : 0;
    process.cpuMs = cpu_ms;
    process.taskAvailable = task_available;
    process.taskError = task_error;
    if (!list_push(list, process)) {
      free(pids);
      snprintf(error, error_size, "process snapshot allocation failed");
      return 0;
    }
  }
  free(pids);
  return 1;
}
#else
static int collect_processes(ProcessList *list, char *error, size_t error_size) {
  (void)list;
  snprintf(error, error_size, "process sampling is unsupported on this platform");
  return 0;
}
#endif

static napi_value sample_process_tree(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return sample_failure(env, "rootPid argument is required");
  }
  int root_pid = get_int32_arg(env, argv[0]);
  if (root_pid <= 0) return sample_failure_code(env, "invalid_argument", "rootPid must be a positive integer");
  ProcessList list;
  memset(&list, 0, sizeof(list));
  char error[256];
  error[0] = '\0';
  if (!collect_processes(&list, error, sizeof(error))) {
    free(list.items);
    return sample_failure(env, error[0] == '\0' ? "process snapshot failed" : error);
  }
  char *selected = (char *)calloc(list.count == 0 ? 1 : list.count, 1);
  if (selected == NULL) {
    free(list.items);
    return sample_failure(env, "process tree selection allocation failed");
  }
  int root_index = -1;
  for (size_t index = 0; index < list.count; index++) {
    if (list.items[index].pid == root_pid) {
      root_index = (int)index;
      break;
    }
  }
  if (root_index < 0) {
    free(selected);
    free(list.items);
    return sample_failure_code(env, "root_not_found", "root process is not present in the process snapshot");
  }
  selected[root_index] = 1;
  int changed = 1;
  while (changed) {
    changed = 0;
    for (size_t index = 0; index < list.count; index++) {
      if (selected[index]) continue;
      for (size_t parent = 0; parent < list.count; parent++) {
        if (selected[parent] && list.items[parent].pid == list.items[index].ppid) {
          selected[index] = 1;
          changed = 1;
          break;
        }
      }
    }
  }
  for (size_t index = 0; index < list.count; index++) {
    if (!selected[index]) continue;
    if (!list.items[index].taskAvailable) {
      int unavailable_pid = list.items[index].pid;
      int unavailable_error = list.items[index].taskError;
      free(selected);
      free(list.items);
      snprintf(error, sizeof(error), "process task info unavailable for pid %d: %s", unavailable_pid, strerror(unavailable_error));
      return sample_failure_code(env, "accounting_unavailable", error);
    }
  }
  uint64_t rss = 0;
  double cpu = 0.0;
  int process_count = 0;
  for (size_t index = 0; index < list.count; index++) {
    if (!selected[index]) continue;
    rss += list.items[index].rssBytes;
    cpu += list.items[index].cpuMs;
    process_count++;
  }
  if (process_count == 0) {
    free(selected);
    free(list.items);
    return sample_failure_code(env, "accounting_unavailable", "process tree snapshot contained zero processes for a present root");
  }
  free(selected);
  free(list.items);

  napi_value object;
  napi_value ok;
  napi_value rss_value;
  napi_value cpu_value;
  napi_value count_value;
  if (napi_create_object(env, &object) != napi_ok) return NULL;
  napi_get_boolean(env, true, &ok);
  napi_set_named_property(env, object, "ok", ok);
  napi_create_double(env, (double)rss, &rss_value);
  napi_set_named_property(env, object, "rssBytes", rss_value);
  napi_create_double(env, cpu, &cpu_value);
  napi_set_named_property(env, object, "cpuMs", cpu_value);
  napi_create_int32(env, process_count, &count_value);
  napi_set_named_property(env, object, "processCount", count_value);
  return object;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
      {"lockFcntl", NULL, lock_fcntl, NULL, NULL, NULL, napi_default, NULL},
      {"unlockFcntl", NULL, unlock_fcntl, NULL, NULL, NULL, napi_default, NULL},
      {"lockFlock", NULL, lock_flock, NULL, NULL, NULL, napi_default, NULL},
      {"unlockFlock", NULL, unlock_flock, NULL, NULL, NULL, napi_default, NULL},
      {"sampleProcessTree", NULL, sample_process_tree, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}
