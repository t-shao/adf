// Runs inside the existing Linux Agent mount namespace for the reusable login only.
// The CLI needs threads, but a shell, replacement image or child must never inherit
// its file grants. A one-shot seccomp listener permits only our own initial exec.
#include <cerrno>
#include <cstddef>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <pthread.h>
#include <sched.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(SECCOMP_USER_NOTIF_FLAG_CONTINUE) && (defined(__x86_64__) || defined(__aarch64__))
namespace {
#if defined(__x86_64__)
constexpr unsigned native_arch = AUDIT_ARCH_X86_64;
#else
constexpr unsigned native_arch = AUDIT_ARCH_AARCH64;
#endif

int restrict_process() {
    constexpr unsigned denied = SECCOMP_RET_ERRNO | EPERM;
    sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, native_arch, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(seccomp_data, nr)),
#if defined(__x86_64__)
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, __X32_SYSCALL_BIT, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_fork, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_vfork, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
#endif
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execveat, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execve, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF),
        // glibc falls back to clone, where the thread flag is directly visible.
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone3, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, denied),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    sock_fprog program{static_cast<unsigned short>(sizeof(filter) / sizeof(*filter)), filter};
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &program);
}

void* allow_initial_exec(void* data) {
    const int listener = *static_cast<int*>(data);
    seccomp_notif request{};
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_RECV, &request) != 0 ||
        request.pid != static_cast<unsigned>(getpid()) || request.data.nr != SYS_execve) {
        _exit(125);
    }
    // No untrusted code has run yet. The listener is close-on-exec. All subsequent
    // execve calls get ENOSYS from the kernel without any userspace broker.
    seccomp_notif_resp response{};
    response.id = request.id;
    response.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
    if (ioctl(listener, SECCOMP_IOCTL_NOTIF_SEND, &response) != 0) _exit(125);
    close(listener);
    return nullptr;
}
}  // namespace

int main(int argc, char** argv) {
    if (argc < 2 || argv[1][0] != '/') return 125;
    int listener = restrict_process();
    pthread_t notifier;
    if (listener < 0 || pthread_create(&notifier, nullptr, allow_initial_exec, &listener) != 0)
        return 125;
    execv(argv[1], argv + 1);
    _exit(125);
}
#else
int main() { return 125; }
#endif
