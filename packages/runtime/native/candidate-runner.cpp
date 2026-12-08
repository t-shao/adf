#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/wait.h>

#if defined(__linux__) && __has_include(<linux/landlock.h>)
#define ADF_HAS_LANDLOCK 1
#include <fcntl.h>
#include <linux/landlock.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#endif

namespace {
int fail(const char* message) {
    std::fprintf(stderr, "candidate isolation refused: %s\n", message);
    return 125;
}

bool strict_read_isolation() {
    const char* configured = std::getenv("ADF_CANDIDATE_STRICT_READ");
    return configured != nullptr && std::strcmp(configured, "1") == 0;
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
            if (access(developer, X_OK) == 0) {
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
        for (const char* root : {"/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/dev"}) {
            added = added && add_landlock_path(ruleset_fd, root, reads);
        }
    }
    if (!added || prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        syscall(SYS_landlock_restrict_self, ruleset_fd, 0) != 0) {
        close(ruleset_fd);
        return fail("Cannot apply Landlock ruleset");
    }
    close(ruleset_fd);
    execve(argv[1], &argv[1], environment);
    return fail("Cannot start candidate");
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
