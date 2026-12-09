#include "adf_client.hpp"
#include <fcntl.h>
#include <sys/wait.h>
#include <signal.h>
#include <chrono>
#include <thread>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <unistd.h>

using adf::Client;
using adf::Json;

static std::vector<std::string> command_args(const Json& request) {
    std::vector<std::string> args;
    for (const auto& item : request.at("command").array()) args.push_back(item.string());
    return args;
}

static Json dispatch(std::unique_ptr<Client>& client, const Json& request) {
    auto operation = request.at("op").string();
    if (operation == "open") {
        client = Client::open(command_args(request), request.at("info"),
                              static_cast<int>(request.at("maxFrameBytes").integer()));
        return client->initialized;
    }
    if (operation == "spawn") {
        client = std::make_unique<Client>(command_args(request));
        return nullptr;
    }
    if (operation == "close") {
        client.reset();
        return nullptr;
    }
    if (operation == "verify") {
        auto bytes = adf::base64_decode(request.at("bytes").string());
        if (adf::sha256(bytes) != request.at("digest").string() ||
            bytes.size() != static_cast<std::uint64_t>(request.at("length").integer())) {
            throw std::runtime_error("CAS integrity verification failed");
        }
        return nullptr;
    }
    if (!client) throw std::runtime_error("No active client");
    if (operation == "initialize") {
        return client->initialize(request.at("info"), static_cast<int>(request.at("maxFrameBytes").integer()));
    }
    if (operation == "call") {
        return client->call(request.at("method").string(), request.at("params"));
    }
    if (operation == "raw") {
        return client->call_raw(request.at("method").string(), request.at("params"));
    }
    if (operation == "wire") {
        for (const auto& chunk : request.at("chunks").array()) {
            client->send(adf::base64_decode(chunk.string()));
        }
        Json::Array responses;
        for (std::int64_t index = 0; index < request.at("reads").integer(); ++index) {
            responses.push_back(client->receive());
        }
        return responses;
    }
    if (operation == "put") {
        return client->blob_put_bytes(adf::base64_decode(request.at("bytes").string()),
                                      request.contains("staged") && request.at("staged").flag());
    }
    if (operation == "putFile") {
        return client->blob_put_file(request.at("path").string());
    }
    if (operation == "get") {
        return adf::base64_encode(client->blob_get_bytes(request.at("digest").string(),
                                                        request.at("inline").flag()));
    }
    if (operation == "getFile") {
        client->blob_get_file(request.at("digest").string(), request.at("path").string());
        return nullptr;
    }
    if (operation == "resolve") return client->resolve_spill(request.at("value"));
    if (operation == "events") {
        return client->read_events(request.at("runId").string(), request.at("cursor").integer(),
                                   request.at("options"));
    }
    throw std::runtime_error("Unknown adapter operation");
}

static int adapter() {
    std::unique_ptr<Client> client;
    std::string line;
    while (std::getline(std::cin, line)) {
        Json response;
        try {
            response = Json::Object{{"result", dispatch(client, Json::parse(line))}};
        } catch (const adf::RpcError& error) {
            response = Json::Object{{"error", Json::Object{
                {"code", error.code}, {"message", error.message}, {"data", error.data}
            }}};
        } catch (const std::exception& error) {
            response = Json::Object{{"localError", error.what()}};
        }
        std::cout << response.dump() << std::endl;
    }
    return 0;
}

static void check_blob_file_inputs(const std::filesystem::path& root,
                                   const std::filesystem::path& directory) {
    const char* node = std::getenv("ADF_NODE");
    auto client = Client::open(
        {node ? node : "node", (root / "packages/cli/dist/bin.js").string(),
         "serve-stdio", "--data-dir", (directory / "data").string()},
        Json::Object{{"name", "file-input-regression"}, {"version", "1"}, {"language", "cpp"}});
    bool rejected_directory = false;
    try {
        client->blob_put_file(directory);
    } catch (const std::runtime_error& error) {
        if (std::string(error.what()) != "Expected a regular blob file") throw;
        rejected_directory = true;
    }
    if (!rejected_directory) throw std::runtime_error("blob_put_file accepted a directory");

    auto empty_path = directory / "empty.bin";
    std::ofstream empty_file(empty_path, std::ios::binary);
    empty_file.close();
    if (!empty_file) throw std::runtime_error("Could not create empty file fixture");
    auto stored = client->blob_put_file(empty_path);
    auto empty_digest = adf::sha256("");
    if (stored.at("byteLength").integer() != 0 || stored.at("digest").string() != empty_digest ||
        !client->blob_get_bytes(empty_digest).empty()) {
        throw std::runtime_error("Empty regular file did not round-trip through CAS");
    }
}

static void test_blob_file_inputs(const std::filesystem::path& root) {
    auto pattern = (std::filesystem::temp_directory_path() / "adf-cpp-file-XXXXXX").string();
    if (!mkdtemp(pattern.data())) throw std::runtime_error("Could not create file test directory");
    const std::filesystem::path directory(pattern);
    try {
        check_blob_file_inputs(root, directory);
    } catch (...) {
        std::filesystem::remove_all(directory);
        throw;
    }
    std::filesystem::remove_all(directory);
    std::cout << "PASS blob_put_file directory rejection and empty regular file round-trip" << std::endl;
}

static void test_closed_stdio_transport(const std::filesystem::path& root) {
    auto pattern = (std::filesystem::temp_directory_path() / "adf-cpp-stdio-XXXXXX").string();
    if (!mkdtemp(pattern.data())) throw std::runtime_error("Could not create stdio test directory");
    const std::filesystem::path directory(pattern);
    try {
        pid_t child = fork();
        if (child < 0) throw std::runtime_error("Could not fork closed-stdio transport test");
        if (child == 0) {
            ::close(STDIN_FILENO);
            ::close(STDOUT_FILENO);
            try {
                const char* node = std::getenv("ADF_NODE");
                auto client = Client::open(
                    {node ? node : "node", (root / "packages/cli/dist/bin.js").string(),
                     "serve-stdio", "--data-dir", (directory / "data").string()},
                    Json::Object{{"name", "closed-stdio"}, {"version", "1"}, {"language", "cpp"}});
                client->call("inspect", Json::Object{});
                int devnull = ::open("/dev/null", O_WRONLY);
                if (devnull < 0 || dup2(devnull, STDOUT_FILENO) < 0) _exit(2);
                if (devnull > STDOUT_FILENO) ::close(devnull);
                client->call("inspect", Json::Object{});
                client->close();
                _exit(0);
            } catch (const std::exception& error) {
                std::cerr << "Closed-stdio child failed: " << error.what() << std::endl;
                _exit(1);
            }
        }
        int status = 0;
        if (waitpid(child, &status, 0) < 0 || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
            throw std::runtime_error("Closed-stdio transport child failed");
        }
    } catch (...) {
        std::filesystem::remove_all(directory);
        throw;
    }
    std::filesystem::remove_all(directory);
    std::cout << "PASS closed-stdio pipe transport regression" << std::endl;
}

static void test_dead_driver_transport() {
    struct sigaction before = {};
    sigaction(SIGPIPE, nullptr, &before);
    Client client({"/bin/sh", "-c", "exit 0"});
    // Wait for the child's input pipe to close before attempting a large frame.
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    bool failed = false;
    try {
        client.call("inspect", Json::Object{{"padding", std::string(65536, 'x')}});
    } catch (const std::exception&) {
        failed = true;
    }
    struct sigaction after = {};
    sigaction(SIGPIPE, nullptr, &after);
    if (!failed || before.sa_handler != after.sa_handler) {
        throw std::runtime_error("Dead driver transport must fail without altering SIGPIPE handler");
    }
    std::cout << "PASS dead-driver transport regression" << std::endl;
}

int main(int argc, char** argv) {
    if (argc == 2 && std::string(argv[1]) == "--adapter") {
        return adapter();
    }
    // Direct invocation runs the same matrix as the Python and Cargo runners.
    auto executable = std::filesystem::canonical(argv[0]);
    auto clients = executable.parent_path().parent_path().parent_path();
    try {
        test_blob_file_inputs(clients.parent_path());
        test_closed_stdio_transport(clients.parent_path());
        test_dead_driver_transport();
    } catch (const std::exception& error) {
        std::cerr << "Regression failed: " << error.what() << std::endl;
        return 1;
    }
    auto matrix = clients / "conformance" / "matrix.py";
    const char* python = std::getenv("ADF_PYTHON");
    std::vector<std::string> command{
        python ? python : "python3", matrix.string(), "--language", "cpp",
        "--adapter", executable.string(), "--adapter-mode"
    };
    std::vector<char*> args;
    for (auto& item : command) args.push_back(item.data());
    args.push_back(nullptr);
    execvp(args[0], args.data());
    std::cerr << "Could not start shared matrix\n";
    return 1;
}
