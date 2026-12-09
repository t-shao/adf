#pragma once

#include "json.hpp"
#include <cstdio>
#include <filesystem>
#include <memory>
#include <sys/types.h>

namespace adf {

constexpr int default_frame_bytes = 4 * 1024 * 1024;

struct RpcError : std::runtime_error {
    std::int64_t code;
    std::string message;
    Json data;
    explicit RpcError(const Json& error);
};

std::string sha256(const std::string& bytes);
std::string base64_encode(const std::string& bytes);
std::string base64_decode(const std::string& text);

class Client {
    pid_t child = -1;
    FILE* input = nullptr;
    FILE* output = nullptr;
    std::int64_t sequence = 0;
    std::filesystem::path staging;
    Json request(const std::string& method, const Json& params, std::int64_t id) const;

public:
    int max_frame_bytes = default_frame_bytes;
    Json initialized;
    explicit Client(const std::vector<std::string>& command);
    Client(const Client&) = delete;
    Client& operator=(const Client&) = delete;
    ~Client();
    static std::unique_ptr<Client> open(const std::vector<std::string>& command,
                                       const Json& client_info, int max_frame = default_frame_bytes);
    Json initialize(const Json& client_info, int max_frame = default_frame_bytes);
    Json call_raw(const std::string& method, const Json& params = Json::Object{});
    Json call(const std::string& method, const Json& params = Json::Object{});
    Json blob_put_bytes(const std::string& bytes, bool staged = false,
                        const std::string& expected_digest = "");
    Json blob_put_file(const std::filesystem::path& path, const std::string& expected_digest = "");
    std::string blob_get_bytes(const std::string& digest, bool inline_base64 = true);
    void blob_get_file(const std::string& digest, const std::filesystem::path& path);
    Json resolve_spill(const Json& result);
    Json read_events(const std::string& run_id, std::int64_t cursor,
                     Json options = Json::Object{});
    void close();

    // Raw transport access for portable wire conformance tests.
    void send(const std::string& bytes);
    Json receive();
};

} // namespace adf
