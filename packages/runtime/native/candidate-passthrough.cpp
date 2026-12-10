// Agent Driver Framework — unisolated Candidate entry point.
//
// The owner signed consent for a deployment without OS isolation, so this file
// deliberately contains no sandbox. It still enforces the properties that do not
// depend on the kernel confinement layer:
//   * the build directory is canonical and becomes the candidate's cwd;
//   * the executable is resolved from a fixed PATH and must be a real file;
//   * the candidate environment is rebuilt from scratch (no credentials, no
//     inherited ADF_* variables, fixed LANG/LC_ALL, private HOME/TMPDIR);
//   * exit codes keep the verifier contract: our own failures use 125 so an
//     infrastructure problem never looks like a candidate compile error.
//
// `ADF_CANDIDATE_MODE=none` is mandatory; without it this binary refuses, so it
// cannot silently stand in for the sandboxed runner.

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include <limits.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

namespace {

constexpr int candidate_failure = 64;
constexpr int infrastructure_failure = 125;
constexpr const char* safe_path = "/usr/bin:/bin:/usr/sbin:/sbin";

int fail(const char* message) {
    std::fprintf(stderr, "candidate passthrough refused: %s\n", message);
    return infrastructure_failure;
}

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
    return {
        std::string("PATH=") + safe_path,
        "HOME=" + temporary,
        "TMPDIR=" + temporary,
        "XDG_CONFIG_HOME=" + temporary,
        "LANG=C",
        "LC_ALL=C",
    };
}

} // namespace

int main(int argc, char** argv) {
    const char* configured = std::getenv("ADF_CANDIDATE_BUILD_DIR");
    const char* mode = std::getenv("ADF_CANDIDATE_MODE");
    if (argc < 2 || configured == nullptr) {
        return fail("Missing command or configured build directory");
    }
    if (mode == nullptr || std::strcmp(mode, "none") != 0) {
        return fail("ADF_CANDIDATE_MODE=none is required");
    }
    char* resolved_build = realpath(configured, nullptr);
    if (resolved_build == nullptr) {
        return fail("Cannot resolve build directory");
    }
    const std::string build(resolved_build);
    free(resolved_build);
    if (build != configured || chdir(build.c_str()) != 0) {
        return fail("Invalid build directory");
    }
    const std::string executable = resolve_executable(argv[1]);
    if (executable.empty()) {
        return fail("Missing or non-executable candidate command");
    }
    std::vector<std::string> values = candidate_environment(build);
    std::vector<char*> environment;
    for (auto& value : values) {
        environment.push_back(value.data());
    }
    environment.push_back(nullptr);

    std::vector<char*> arguments;
    arguments.push_back(const_cast<char*>(executable.c_str()));
    for (int index = 2; index < argc; ++index) {
        arguments.push_back(argv[index]);
    }
    arguments.push_back(nullptr);

    const pid_t child = fork();
    if (child < 0) {
        return fail("Cannot start candidate");
    }
    if (child == 0) {
        execve(arguments[0], arguments.data(), environment.data());
        _exit(fail("Cannot start candidate"));
    }
    int status = 0;
    pid_t waited;
    do {
        waited = waitpid(child, &status, 0);
    } while (waited < 0 && errno == EINTR);
    if (waited < 0) {
        return fail("Cannot wait for candidate");
    }
    if (!WIFEXITED(status)) {
        // A candidate killed by a signal (SIGSEGV, SIGABRT, ...) is an ordinary
        // candidate failure. Verifiers treat 125 as unavailable infrastructure, so
        // reporting a crash as 125 would interrupt evaluation instead of failing
        // the correctness gate, matching the sandboxed runner's contract.
        return WIFSIGNALED(status) ? candidate_failure : infrastructure_failure;
    }
    return WEXITSTATUS(status);
}
