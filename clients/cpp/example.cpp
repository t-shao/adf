#include "adf_client.hpp"
#include <iostream>

int main(int argc, char** argv) {
    try {
        std::vector<std::string> command(argv + 1, argv + argc);
        auto client = adf::Client::open(command, adf::Json::Object{
            {"name", "example"}, {"version", "1"}, {"language", "cpp"}
        });
        std::cout << client->call("inspect").dump() << '\n';
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
