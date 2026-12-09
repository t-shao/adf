#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <array>
#include <limits.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/wait.h>

#if defined(__linux__) && __has_include(<linux/landlock.h>)
#define ADF_HAS_LANDLOCK 1
#include <fcntl.h>
#include <linux/landlock.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/types.h>
#endif

namespace {
constexpr int linux_candidate_failure = 64;

int fail(const char* message) {
    std::fprintf(stderr, "candidate isolation refused: %s\n", message);
    return 125;
}

bool strict_read_isolation() {
#ifdef ADF_LANDLOCK_INNER
    return true;
#else
    const char* configured = std::getenv("ADF_CANDIDATE_STRICT_READ");
    return configured != nullptr && std::strcmp(configured, "1") == 0;
#endif
}

constexpr const char* safe_path = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin";

bool executable_file(const std::string& path) {
    struct stat info = {};
    return stat(path.c_str(), &info) == 0 && S_ISREG(info.st_mode) &&
        access(path.c_str(), X_OK) == 0;
}

std::string resolve_executable(const std::string& name) {
    if (name.find('/') != std::string::npos) {
        return executable_file(name) ? name : "";
    }
    const std::string directories(safe_path);
    size_t begin = 0;
    while (begin < directories.size()) {
        const size_t end = directories.find(':', begin);
        const std::string path = directories.substr(begin, end - begin) + "/" + name;
        if (executable_file(path)) {
            return path;
        }
        if (end == std::string::npos) {
            break;
        }
        begin = end + 1;
    }
    return "";
}

#ifdef __APPLE__
// Only select the real system toolchain directories already covered by the
// strict Seatbelt policy. In particular, a versioned Xcode.app symlink must
// not cause us to grant access to its target or inherit an arbitrary SDK root.
bool canonical_developer_directory(const char* directory) {
    char* resolved = realpath(directory, nullptr);
    if (resolved == nullptr) return false;
    const bool exact_path = std::strcmp(resolved, directory) == 0;
    free(resolved);
    struct stat info = {};
    return exact_path && stat(directory, &info) == 0 && S_ISDIR(info.st_mode) &&
        access(directory, X_OK) == 0;
}
#endif

std::vector<std::string> candidate_environment(const std::string& build) {
    const std::string temporary = build + "/.tmp";
    std::vector<std::string> environment = {
        std::string("PATH=") + safe_path,
        "HOME=" + temporary,
        "TMPDIR=" + temporary,
        "XDG_CONFIG_HOME=" + temporary,
        "LANG=C",
        "LC_ALL=C",
    };
#ifdef __APPLE__
    if (strict_read_isolation()) {
        for (const char* developer : {"/Applications/Xcode.app/Contents/Developer",
                                      "/Library/Developer/CommandLineTools"}) {
            if (canonical_developer_directory(developer)) {
                environment.push_back(std::string("DEVELOPER_DIR=") + developer);
                break;
            }
        }
    }
#endif
    return environment;
}

#ifdef __APPLE__
std::string quote_profile_path(const std::string& path) {
    std::string escaped;
    for (char character : path) {
        if (character == '\\' || character == '"') {
            escaped += '\\';
        }
        escaped += character;
    }
    return escaped;
}

int execute_isolated(const std::string& build, int argc, char** argv, char** environment) {
    std::string profile = "(version 1)(allow default)(deny file-write*)"
        "(allow file-write* (subpath \"" + quote_profile_path(build) +
        "\") (literal \"/dev/null\"))";
    if (strict_read_isolation()) {
        // A freshly generated Debug candidate must not read the host user's files.
        profile += "(deny file-read*)(deny network*)"
            "(allow file-read-metadata)(allow file-read* (literal \"/\")"
            " (subpath \"/System/Library\") (subpath \"/System/Cryptexes/OS\")"
            " (subpath \"/System/Volumes/Preboot/Cryptexes/OS\")"
            " (subpath \"/Library/Apple\") (subpath \"/Library/Developer/CommandLineTools\")"
            " (literal \"/Library/Preferences/com.apple.dt.Xcode.plist\")"
            " (subpath \"/Applications/Xcode.app/Contents\")"
            " (literal \"/private/var/db/xcode_select_link\") (subpath \"/private/var/select\")"
            " (subpath \"/private/etc\") (subpath \"/private/var/db/timezone\")"
            " (subpath \"/usr\") (subpath \"/bin\") (subpath \"/sbin\")"
            " (subpath \"/dev\") (subpath \"" + quote_profile_path(build) + "\"))";
    }
    std::vector<char*> arguments = {
        const_cast<char*>("/usr/bin/sandbox-exec"),
        const_cast<char*>("-p"),
        const_cast<char*>(profile.c_str())
    };
    for (int index = 1; index < argc; ++index) {
        arguments.push_back(argv[index]);
    }
    arguments.push_back(nullptr);
    const pid_t child = fork();
    if (child < 0) {
        return fail("Cannot start sandbox-exec");
    }
    if (child == 0) {
        execve(arguments[0], arguments.data(), environment);
        _exit(fail("sandbox-exec unavailable"));
    }
    int status;
    pid_t waited;
    do {
        waited = waitpid(child, &status, 0);
    } while (waited < 0 && errno == EINTR);
    if (waited < 0) {
        return fail("Cannot wait for sandbox-exec");
    }
    if (!WIFEXITED(status)) {
        return WIFSIGNALED(status) ? 128 + WTERMSIG(status) : 125;
    }
    const int code = WEXITSTATUS(status);
    return code == 71 || code == 126 || code == 127 ? 125 : code;
}
#elif defined(ADF_HAS_LANDLOCK) && defined(SYS_landlock_create_ruleset) && defined(LANDLOCK_ACCESS_FS_TRUNCATE) && !defined(ADF_LANDLOCK_INNER)
constexpr const char* bubblewrap = "/usr/bin/bwrap";

bool trusted_bubblewrap() {
    struct stat info = {};
    return geteuid() != 0 && lstat(bubblewrap, &info) == 0 &&
        S_ISREG(info.st_mode) && info.st_uid == 0 &&
        (info.st_mode & (S_ISUID | S_ISGID | S_IWGRP | S_IWOTH)) == 0 &&
        access(bubblewrap, X_OK) == 0;
}

bool within(const std::string& root, const std::string& path) {
    return path == root || (path.size() > root.size() &&
        path.compare(0, root.size(), root) == 0 && path[root.size()] == '/');
}

std::string inner_executable() {
    std::array<char, PATH_MAX> path{};
    const ssize_t size = readlink("/proc/self/exe", path.data(), path.size() - 1);
    if (size <= 0 || static_cast<size_t>(size) >= path.size() - 1) {
        return "";
    }
    const std::string current(path.data(), static_cast<size_t>(size));
    return current.substr(0, current.rfind('/') + 1) + "candidate-landlock";
}

/** The status fd belongs to bubblewrap itself, not the isolated command.
 * Setup failures (including a failed mount or privilege drop) never masquerade
 * as ordinary compiler exit status 1.
 */
int run_namespace(std::vector<std::string>& args, char** environment) {
    int status_pipe[2];
    if (pipe2(status_pipe, O_CLOEXEC) != 0) return fail("Cannot establish namespace status channel");
    args.insert(args.begin() + 1, {"--json-status-fd", std::to_string(status_pipe[1])});
    std::vector<char*> arguments;
    for (auto& arg : args) arguments.push_back(arg.data());
    arguments.push_back(nullptr);
    const pid_t child = fork();
    if (child == 0) {
        close(status_pipe[0]);
        if (fcntl(status_pipe[1], F_SETFD, 0) != 0) _exit(fail("Cannot pass namespace status fd"));
        execve(bubblewrap, arguments.data(), environment);
        _exit(fail("Cannot start bubblewrap"));
    }
    close(status_pipe[1]);
    if (child < 0) {
        close(status_pipe[0]);
        return fail("Cannot launch namespace");
    }
    int status = 0;
    pid_t waited;
    do {
        waited = waitpid(child, &status, 0);
    } while (waited < 0 && errno == EINTR);
    // Bwrap emits only a small fixed number of status records.
    // Do not read an unbounded stream or trust stdout/stderr as status.
    std::array<char, 8192> bytes{};
    std::string report;
    if (fcntl(status_pipe[0], F_SETFL, O_NONBLOCK) != 0) {
        close(status_pipe[0]);
        return fail("Cannot read namespace status");
    }
    for (;;) {
        const ssize_t count = read(status_pipe[0], bytes.data(), bytes.size());
        if (count > 0) {
            report.append(bytes.data(), static_cast<size_t>(count));
            if (report.size() > bytes.size()) {
                close(status_pipe[0]);
                return fail("Namespace status exceeded bound");
            }
        } else if (count == 0) {
            break;
        } else if (errno == EINTR) {
            continue;
        } else {
            close(status_pipe[0]);
            return fail("Incomplete namespace status");
        }
    }
    close(status_pipe[0]);
    if (waited < 0 || !WIFEXITED(status) || report.empty()) {
        return fail("Namespace did not produce a terminal status");
    }
    const auto field = report.rfind("\"exit-code\"");
    if (field == std::string::npos) return fail("Bubblewrap setup failed");
    const auto colon = report.find(':', field);
    if (colon == std::string::npos) return fail("Invalid namespace status");
    char* end = nullptr;
    const long code = std::strtol(report.c_str() + colon + 1, &end, 10);
    if (end == report.c_str() + colon + 1 || code < 0 || code > 255 || code != WEXITSTATUS(status)) {
        return fail("Namespace terminal status mismatch");
    }
    // The inner entry uses 64 for a candidate failure, 125 for infrastructure.
    // A bubblewrap setup/exec failure must never look like a compiler failure.
    if (code == 0) return 0;
    if (code == linux_candidate_failure) return 1;
    return fail("Linux candidate infrastructure failed");
}

int execute_isolated(const std::string& build, int argc, char** argv, char** environment) {
    const int abi = syscall(SYS_landlock_create_ruleset, nullptr, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 0) {
        std::fprintf(stderr, "candidate isolation refused: Landlock ABI probe failed: %s\n", std::strerror(errno));
        return 125;
    }
    if (abi < 3) return fail("Landlock ABI 3 required");
    if (!trusted_bubblewrap()) {
        return fail("Linux isolation requires a non-root owner and root-owned non-setuid /usr/bin/bwrap");
    }
    const std::string inner = inner_executable();
    if (inner.empty() || !executable_file(inner)) return fail("Missing candidate Landlock entry");

    // A private mount/PID/user/network namespace is mandatory in both modes.
    // Production candidates no longer receive the host's general read view.
    // Only the build directory and administrator-provided system tools are visible.
    const char* roots[] = {
        "/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32",
        "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d",
        "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/localtime"
    };
    std::vector<std::string> args = {
        bubblewrap, "--unshare-user", "--disable-userns", "--unshare-pid",
        "--unshare-ipc", "--unshare-uts", "--unshare-net", "--cap-drop", "ALL",
        "--die-with-parent", "--new-session", "--proc", "/proc", "--dev", "/dev",
        "--dir", "/tmp"
    };
    if (build == "/" || within(build, "/tmp") || within("/proc", build) ||
        within("/dev", build) || within("/sys", build) || within("/run", build)) {
        return fail("Invalid candidate build mount");
    }
    for (const char* root : roots) {
        if (within(root, build) || within(build, root)) return fail("Candidate build overlaps system toolchain");
        if (access(root, F_OK) == 0) args.insert(args.end(), {"--ro-bind", root, root});
    }
    args.insert(args.end(), {
        "--ro-bind", inner, "/adf-candidate-entry",
        "--bind", build, build,
        "--remount-ro", "/", "--chdir", build,
        // The inner entry receives no credentials; it removes these settings
        // again before executing the actual candidate.
        "--setenv", "ADF_CANDIDATE_BUILD_DIR", build,
        "--setenv", "ADF_CANDIDATE_STRICT_READ", "1",
        "--", "/adf-candidate-entry"
    });
    for (int index = 1; index < argc; ++index) args.push_back(argv[index]);
    return run_namespace(args, environment);
}
#elif defined(ADF_HAS_LANDLOCK) && defined(SYS_landlock_create_ruleset) && defined(LANDLOCK_ACCESS_FS_TRUNCATE)
bool add_landlock_path(int ruleset_fd, const char* path, uint64_t rights) {
    const int path_fd = open(path, O_PATH | O_CLOEXEC);
    if (path_fd < 0) {
        return errno == ENOENT;
    }
    landlock_path_beneath_attr rule = {};
    rule.allowed_access = rights;
    rule.parent_fd = path_fd;
    const int added = syscall(SYS_landlock_add_rule, ruleset_fd,
                              LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(path_fd);
    return added == 0;
}

int execute_isolated(const std::string& build, int argc, char** argv, char** environment) {
    (void)argc;
    const int abi = syscall(SYS_landlock_create_ruleset, nullptr, 0,
                            LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 0) {
        std::fprintf(stderr, "candidate isolation refused: Landlock ABI probe failed: %s\n",
                     std::strerror(errno));
        return 125;
    }
    if (abi < 3) {
        return fail("Landlock ABI 3 required");
    }
    const uint64_t writes = LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
        LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
        LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM |
        LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_TRUNCATE;
    const uint64_t reads = strict_read_isolation()
        ? LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_EXECUTE
        : 0;
    landlock_ruleset_attr ruleset = {};
    ruleset.handled_access_fs = writes | reads;
    const int ruleset_fd = syscall(SYS_landlock_create_ruleset, &ruleset, sizeof(ruleset), 0);
    if (ruleset_fd < 0) {
        return fail("Cannot create Landlock ruleset");
    }
    bool added = add_landlock_path(ruleset_fd, build.c_str(), writes | reads);
    if (reads != 0) {
        for (const char* root : {"/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/etc", "/dev"}) {
            added = added && add_landlock_path(ruleset_fd, root, reads);
        }
    }
    added = added && add_landlock_path(ruleset_fd, "/dev/null", LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE);
    if (!added || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        syscall(SYS_landlock_restrict_self, ruleset_fd, 0) != 0) {
        close(ruleset_fd);
        return fail("Cannot apply Landlock ruleset");
    }
    close(ruleset_fd);
    // No ordinary candidate status can be mistaken for an outer setup failure.
    // Only the trusted inner wrapper emits the private status protocol.
    const pid_t child = fork();
    if (child < 0) return fail("Cannot launch confined candidate");
    if (child == 0) {
        execve(argv[1], &argv[1], environment);
        _exit(fail("Cannot start candidate"));
    }
    int status = 0;
    pid_t waited;
    do {
        waited = waitpid(child, &status, 0);
    } while (waited < 0 && errno == EINTR);
    if (waited < 0) return fail("Cannot wait for confined candidate");
    if (!WIFEXITED(status)) return WIFSIGNALED(status) ? linux_candidate_failure : 125;
    const int code = WEXITSTATUS(status);
    if (code == 0) return 0;
    if (code == 71 || code == 125 || code == 126 || code == 127) return 125;
    return linux_candidate_failure;
}
#else
int execute_isolated(const std::string&, int, char**, char**) {
    return fail("Unsupported operating system");
}
#endif
}

int main(int argc, char** argv) {
    const char* configured = std::getenv("ADF_CANDIDATE_BUILD_DIR");
    if (argc < 2 || configured == nullptr) {
        return fail("Missing command or configured build directory");
    }
    char* resolved = realpath(configured, nullptr);
    if (resolved == nullptr) {
        return fail("Cannot resolve build directory");
    }
    const std::string build(resolved);
    free(resolved);
    if (build != configured || chdir(build.c_str()) != 0) {
        return fail("Invalid build directory");
    }
    const std::string executable = resolve_executable(argv[1]);
    if (executable.empty()) {
        return fail("Missing or non-executable candidate command");
    }
    argv[1] = const_cast<char*>(executable.c_str());
    auto values = candidate_environment(build);
    std::vector<char*> environment;
    for (auto& value : values) {
        environment.push_back(value.data());
    }
    environment.push_back(nullptr);
    return execute_isolated(build, argc, argv, environment.data());
}
