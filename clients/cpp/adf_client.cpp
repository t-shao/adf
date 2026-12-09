#include "adf_client.hpp"

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#elif defined(__linux__)
#include <openssl/sha.h>
#include <pthread.h>
#include <signal.h>
#else
#error Unsupported SHA-256 platform
#endif
#include <cerrno>
#include <cstdint>
#include <fstream>
#include <fcntl.h>
#include <iomanip>
#include <limits>
#include <sstream>
#include <sys/wait.h>
#include <unistd.h>

namespace adf {

RpcError::RpcError(const Json& error)
    : std::runtime_error(error.at("message").string()), code(error.at("code").integer()),
      message(error.at("message").string()), data(error.at("data")) {}

std::string sha256(const std::string& bytes) {
    if (bytes.size() > std::numeric_limits<uint32_t>::max()) {
        throw std::runtime_error("Blob too large for one-shot SHA-256");
    }
    unsigned char digest[32];
#ifdef __APPLE__
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    CC_SHA256(bytes.data(), static_cast<CC_LONG>(bytes.size()), digest);
#pragma clang diagnostic pop
#else
    if (SHA256(reinterpret_cast<const unsigned char*>(bytes.data()), bytes.size(), digest) == nullptr) {
        throw std::runtime_error("SHA-256 failed");
    }
#endif
    std::ostringstream result;
    for (auto byte : digest) {
        result << std::hex << std::setw(2) << std::setfill('0') << int(byte);
    }
    return result.str();
}

static const std::string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

std::string base64_encode(const std::string& bytes) {
    std::string result;
    unsigned buffer = 0;
    int bits = 0;
    for (unsigned char byte : bytes) {
        buffer = (buffer << 8) | byte;
        bits += 8;
        while (bits >= 6) {
            bits -= 6;
            result += alphabet[(buffer >> bits) & 63];
        }
    }
    if (bits) result += alphabet[(buffer << (6 - bits)) & 63];
    while (result.size() % 4) result += '=';
    return result;
}

std::string base64_decode(const std::string& text) {
    std::string result;
    unsigned buffer = 0;
    int bits = 0;
    for (char byte : text) {
        if (byte == '=') break;
        auto index = alphabet.find(byte);
        if (index == std::string::npos) throw std::runtime_error("Invalid base64");
        buffer = (buffer << 6) | static_cast<unsigned>(index);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            result += char((buffer >> bits) & 255);
        }
    }
    if (base64_encode(result) != text) throw std::runtime_error("Invalid base64");
    return result;
}

static void verify(const std::string& bytes, const std::string& digest, std::int64_t length) {
    if (length < 0 || bytes.size() != static_cast<std::uint64_t>(length) || sha256(bytes) != digest) {
        throw std::runtime_error("CAS integrity verification failed");
    }
}

static std::string read_file(const std::filesystem::path& path) {
    std::error_code error;
    if (!std::filesystem::is_regular_file(path, error) || error) {
        throw std::runtime_error("Expected a regular blob file");
    }
    std::ifstream file(path, std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open blob file");
    std::string bytes;
    char buffer[8192];
    while (file.read(buffer, sizeof(buffer))) {
        bytes.append(buffer, sizeof(buffer));
    }
    if (file.bad() || !file.eof()) throw std::runtime_error("Cannot read blob file");
    bytes.append(buffer, static_cast<std::size_t>(file.gcount()));
    return bytes;
}

struct StagedFile {
    std::filesystem::path path;
    void cleanup() {
        std::filesystem::remove(path);
        path.clear();
    }
    ~StagedFile() {
        if (!path.empty()) {
            std::error_code error;
            std::filesystem::remove(path, error);
        }
    }
};

static int lift_above_stdio(int fd) {
    if (fd > STDERR_FILENO) return fd;
    int moved = fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
    int saved = errno;
    ::close(fd);
    errno = saved;
    return moved;
}

static bool open_pipe_cloexec(int ends[2]) {
    if (pipe(ends) != 0) return false;
    for (int index = 0; index < 2; ++index) {
        if (fcntl(ends[index], F_SETFD, FD_CLOEXEC) < 0 ||
            (ends[index] = lift_above_stdio(ends[index])) < 0) {
            if (ends[0] >= 0) ::close(ends[0]);
            if (ends[1] >= 0 && ends[1] != ends[0]) ::close(ends[1]);
            return false;
        }
    }
    return true;
}

Client::Client(const std::vector<std::string>& command) {
    if (command.empty()) throw std::invalid_argument("Empty driver command");
    std::vector<char*> args;
    for (const auto& item : command) args.push_back(const_cast<char*>(item.c_str()));
    args.push_back(nullptr);
    int to_child[2];
    int from_child[2];
    if (!open_pipe_cloexec(to_child)) throw std::runtime_error("pipe failed");
    if (!open_pipe_cloexec(from_child)) {
        ::close(to_child[0]);
        ::close(to_child[1]);
        throw std::runtime_error("pipe failed");
    }
    child = fork();
    if (child == 0) {
        if (dup2(to_child[0], STDIN_FILENO) < 0 || dup2(from_child[1], STDOUT_FILENO) < 0) _exit(126);
        for (int fd : {to_child[0], to_child[1], from_child[0], from_child[1]}) ::close(fd);
        execvp(args[0], args.data());
        _exit(127);
    }
    ::close(to_child[0]);
    ::close(from_child[1]);
    if (child < 0) {
        ::close(to_child[1]);
        ::close(from_child[0]);
        throw std::runtime_error("fork failed");
    }
    // A dead driver is a transport error, not grounds to terminate the host.
#ifdef __APPLE__
    if (fcntl(to_child[1], F_SETNOSIGPIPE, 1) < 0) {
        ::close(to_child[1]);
        ::close(from_child[0]);
        close();
        throw std::runtime_error("Cannot suppress SIGPIPE");
    }
#endif
    input = fdopen(to_child[1], "wb");
    output = fdopen(from_child[0], "rb");
    if (!input || !output) {
        if (!input) ::close(to_child[1]);
        if (!output) ::close(from_child[0]);
        close();
        throw std::runtime_error("fdopen failed");
    }
}

Client::~Client() { close(); }

std::unique_ptr<Client> Client::open(const std::vector<std::string>& command,
                                    const Json& client_info, int max_frame) {
    auto client = std::make_unique<Client>(command);
    client->initialize(client_info, max_frame);
    return client;
}

Json Client::initialize(const Json& info, int max_frame) {
    initialized = call_raw("initialize", Json::Object{
        {"protocolVersion", "adf.rpc/v1"}, {"irVersions", Json::Array{"wf.ir/v1"}},
        {"clientInfo", info}, {"maxFrameBytes", max_frame}
    });
    auto negotiated = initialized.at("maxFrameBytes").integer();
    if (initialized.at("protocolVersion").string() != "adf.rpc/v1" ||
        negotiated < 512 || negotiated > max_frame || negotiated > default_frame_bytes) {
        throw std::runtime_error("Incompatible initialization response");
    }
    max_frame_bytes = static_cast<int>(negotiated);
    staging = std::filesystem::path(initialized.at("dataDir").string()) / "staging";
    return initialized;
}

#ifdef __linux__
// Block SIGPIPE on this calling thread only. Preserve any signal that was
// already pending and do not change the embedding application's handler.
static bool write_without_sigpipe(int fd, const std::string& bytes) {
    sigset_t mask, original, pending;
    sigemptyset(&mask);
    sigaddset(&mask, SIGPIPE);
    if (pthread_sigmask(SIG_BLOCK, &mask, &original) != 0) {
        return false;
    }
    if (sigpending(&pending) != 0) {
        pthread_sigmask(SIG_SETMASK, &original, nullptr);
        return false;
    }
    const bool already_pending = sigismember(&pending, SIGPIPE) == 1;
    std::size_t offset = 0;
    bool broken_pipe = false;
    while (offset < bytes.size()) {
        ssize_t written = ::write(fd, bytes.data() + offset, bytes.size() - offset);
        if (written < 0 && errno == EINTR) {
            continue;
        }
        if (written <= 0) {
            broken_pipe = written < 0 && errno == EPIPE;
            break;
        }
        offset += static_cast<std::size_t>(written);
    }
    if (broken_pipe && !already_pending) {
        timespec timeout = {0, 0};
        while (sigtimedwait(&mask, nullptr, &timeout) < 0 && errno == EINTR) {}
    }
    return pthread_sigmask(SIG_SETMASK, &original, nullptr) == 0 && offset == bytes.size();
}
#endif

void Client::send(const std::string& bytes) {
#ifdef __linux__
    if (!input || !write_without_sigpipe(fileno(input), bytes)) {
#else
    if (!input || fwrite(bytes.data(), 1, bytes.size(), input) != bytes.size() || fflush(input)) {
#endif
        throw std::runtime_error("Driver write failed");
    }
}

Json Client::receive() {
    if (!output) throw std::runtime_error("Closed connection");
    std::string frame;
    while (frame.size() < static_cast<std::size_t>(max_frame_bytes)) {
        int byte = fgetc(output);
        if (byte == EOF) throw std::runtime_error("Missing or truncated response frame");
        if (byte == '\n') return Json::parse(frame);
        frame += char(byte);
    }
    throw std::runtime_error("Oversized response frame");
}

Json Client::request(const std::string& method, const Json& params, std::int64_t id) const {
    return Json::Object{{"jsonrpc", "2.0"}, {"id", id}, {"method", method}, {"params", params}};
}

Json Client::call_raw(const std::string& method, const Json& params) {
    auto frame = request(method, params, ++sequence).dump() + "\n";
    if (frame.size() > static_cast<std::size_t>(max_frame_bytes)) {
        throw std::runtime_error("frame_too_large");
    }
    send(frame);
    auto response = receive();
    if (response.at("jsonrpc").string() != "2.0" || response.at("id").integer() != sequence) {
        throw std::runtime_error("Unexpected RPC response");
    }
    if (response.contains("error") == response.contains("result")) {
        throw std::runtime_error("Invalid RPC response envelope");
    }
    if (response.contains("error")) throw RpcError(response.at("error"));
    return response.at("result");
}

Json Client::call(const std::string& method, const Json& params) {
    return resolve_spill(call_raw(method, params));
}

Json Client::blob_put_bytes(const std::string& bytes, bool staged, const std::string& expected) {
    auto digest = sha256(bytes);
    if (!expected.empty() && digest != expected) throw std::runtime_error("Unexpected input digest");
    Json params = Json::Object{{"contentBase64", base64_encode(bytes)}, {"expectedDigest", digest}};
    auto frame = request("blob.put", params, sequence + 1).dump() + "\n";
    Json result;
    if (staged || bytes.size() > 1024 * 1024 || frame.size() > static_cast<std::size_t>(max_frame_bytes)) {
        std::string name = (staging / "client-XXXXXX").string();
        int fd = mkstemp(name.data());
        if (fd < 0) throw std::runtime_error("Cannot create staging file");
        StagedFile temporary{name};
        FILE* file = fdopen(fd, "wb");
        if (!file) {
            ::close(fd);
            throw std::runtime_error("Cannot open staging file");
        }
        auto written = fwrite(bytes.data(), 1, bytes.size(), file);
        int status = fclose(file);
        if (written != bytes.size() || status) throw std::runtime_error("Staging write failed");
        result = call_raw("blob.put", Json::Object{{"sourcePath", name}, {"expectedDigest", digest}});
        temporary.cleanup();
    } else {
        result = call_raw("blob.put", params);
    }
    if (result.at("digest").string() != digest) throw std::runtime_error("Unexpected blob.put digest");
    verify(bytes, digest, result.at("byteLength").integer());
    return result;
}

Json Client::blob_put_file(const std::filesystem::path& path, const std::string& expected) {
    return blob_put_bytes(read_file(path), true, expected);
}

std::string Client::blob_get_bytes(const std::string& digest, bool inline_base64) {
    auto result = call_raw("blob.get", Json::Object{{"digest", digest}, {"inlineBase64", inline_base64}});
    std::string bytes;
    if (result.contains("stagedPath")) {
        std::filesystem::path path = result.at("stagedPath").string();
        if (path.parent_path() != staging || std::filesystem::is_symlink(path)) {
            throw std::runtime_error("Invalid staging path");
        }
        StagedFile temporary{path};
        bytes = read_file(path);
        temporary.cleanup();
    } else {
        bytes = base64_decode(result.at("contentBase64").string());
    }
    if (result.at("digest").string() != digest) throw std::runtime_error("Unexpected blob.get digest");
    verify(bytes, digest, result.at("byteLength").integer());
    return bytes;
}

void Client::blob_get_file(const std::string& digest, const std::filesystem::path& path) {
    auto bytes = blob_get_bytes(digest, false);
    std::ofstream file(path, std::ios::binary);
    file.write(bytes.data(), bytes.size());
    file.close();
    if (!file) throw std::runtime_error("Blob output failed");
}

Json Client::resolve_spill(const Json& result) {
    if (!result.contains("oversized") || !result.at("oversized").flag()) return result;
    auto digest = result.at("blobDigest").string();
    auto bytes = blob_get_bytes(digest, false);
    verify(bytes, digest, result.at("byteLength").integer());
    auto resolved = Json::parse(bytes);
    for (const auto* key : {"eventSeq", "kind"}) {
        if (result.contains(key) && result.at(key).dump() != resolved.at(key).dump()) {
            throw std::runtime_error("Spill event identity mismatch");
        }
    }
    return resolved;
}

Json Client::read_events(const std::string& run_id, std::int64_t cursor, Json options) {
    options["runId"] = run_id;
    options["afterEventSeq"] = cursor;
    auto page = call("events", options);
    Json::Array events;
    for (const auto& item : page.at("events").array()) {
        auto event = resolve_spill(item);
        if (event.at("eventSeq").integer() != ++cursor || (event.contains("runId") && event.at("runId").string() != run_id)) {
            throw std::runtime_error("Event stream discontinuity");
        }
        events.push_back(std::move(event));
    }
    if (page.at("nextCursor").integer() != cursor) throw std::runtime_error("Invalid nextCursor");
    page["events"] = std::move(events);
    return page;
}

void Client::close() {
    if (input) {
        fclose(input);
        input = nullptr;
    }
    if (output) {
        fclose(output);
        output = nullptr;
    }
    if (child > 0) {
        while (waitpid(child, nullptr, 0) < 0 && errno == EINTR) {}
        child = -1;
    }
}

} // namespace adf
