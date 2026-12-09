#pragma once

#include <cstdint>
#include <map>
#include <stdexcept>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace adf {

struct Json {
    using Array = std::vector<Json>;
    using Object = std::map<std::string, Json>;
    struct Number { std::string text; };
    std::variant<std::nullptr_t, bool, Number, std::string, Array, Object> value = nullptr;

    Json() = default;
    Json(std::nullptr_t) {}
    Json(bool input) : value(input) {}
    Json(int input) : value(Number{std::to_string(input)}) {}
    Json(std::int64_t input) : value(Number{std::to_string(input)}) {}
    Json(const char* input) : value(std::string(input)) {}
    Json(std::string input) : value(std::move(input)) {}
    Json(Array input) : value(std::move(input)) {}
    Json(Object input) : value(std::move(input)) {}
    Json(Number input) : value(std::move(input)) {}

    const Object& object() const { return std::get<Object>(value); }
    const Array& array() const { return std::get<Array>(value); }
    const std::string& string() const { return std::get<std::string>(value); }
    std::int64_t integer() const;
    bool contains(const std::string& key) const;
    bool flag() const { return std::holds_alternative<bool>(value) && std::get<bool>(value); }
    const Json& at(const std::string& key) const { return object().at(key); }
    Json& operator[](const std::string& key) { return std::get<Object>(value)[key]; }
    std::string dump() const;
    static Json parse(const std::string& input);
};

} // namespace adf
