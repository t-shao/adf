#include "json.hpp"

#include <cctype>
#include <iomanip>
#include <sstream>

namespace adf {

std::int64_t Json::integer() const {
    const auto& number = std::get<Number>(value).text;
    std::size_t end = 0;
    auto result = std::stoll(number, &end);
    if (end != number.size()) throw std::runtime_error("Expected integer");
    return result;
}

bool Json::contains(const std::string& key) const {
    return std::holds_alternative<Object>(value) && object().count(key) != 0;
}

static std::string quote(const std::string& input) {
    std::ostringstream output;
    output << '"';
    for (unsigned char byte : input) {
        switch (byte) {
        case '"':
            output << "\\\"";
            break;
        case '\\':
            output << "\\\\";
            break;
        default:
            if (byte < 32) {
                output << "\\u" << std::hex << std::setw(4) << std::setfill('0') << int(byte);
            } else {
                output << byte;
            }
        }
    }
    output << '"';
    return output.str();
}

std::string Json::dump() const {
    if (std::holds_alternative<std::nullptr_t>(value)) return "null";
    if (std::holds_alternative<bool>(value)) return flag() ? "true" : "false";
    if (auto number = std::get_if<Number>(&value)) return number->text;
    if (auto input = std::get_if<std::string>(&value)) return quote(*input);
    std::string result;
    std::string separator;
    if (auto items = std::get_if<Array>(&value)) {
        result = "[";
        for (const auto& item : *items) {
            result += separator + item.dump();
            separator = ",";
        }
        return result + "]";
    }
    result = "{";
    for (const auto& [key, item] : object()) {
        result += separator + quote(key) + ":" + item.dump();
        separator = ",";
    }
    return result + "}";
}

static void append_utf8(std::string& output, unsigned code) {
    if (code <= 0x7f) {
        output += char(code);
    } else if (code <= 0x7ff) {
        output += char(0xc0 | (code >> 6));
        output += char(0x80 | (code & 63));
    } else if (code <= 0xffff) {
        output += char(0xe0 | (code >> 12));
        output += char(0x80 | ((code >> 6) & 63));
        output += char(0x80 | (code & 63));
    } else {
        output += char(0xf0 | (code >> 18));
        output += char(0x80 | ((code >> 12) & 63));
        output += char(0x80 | ((code >> 6) & 63));
        output += char(0x80 | (code & 63));
    }
}

class Parser {
    const std::string& input;
    std::size_t position = 0;

    [[noreturn]] void fail() const { throw std::runtime_error("Invalid JSON"); }
    char peek() const { return position < input.size() ? input[position] : '\0'; }
    char take() {
        if (position == input.size()) fail();
        return input[position++];
    }
    void space() {
        while (peek() == ' ' || peek() == '\t' || peek() == '\r' || peek() == '\n') ++position;
    }
    bool consume(char expected) {
        space();
        if (peek() != expected) return false;
        ++position;
        return true;
    }
    void require(char expected) {
        if (!consume(expected)) fail();
    }
    unsigned hex() {
        unsigned result = 0;
        for (int index = 0; index < 4; ++index) {
            char digit = take();
            result *= 16;
            if (digit >= '0' && digit <= '9') result += digit - '0';
            else if (digit >= 'a' && digit <= 'f') result += digit - 'a' + 10;
            else if (digit >= 'A' && digit <= 'F') result += digit - 'A' + 10;
            else fail();
        }
        return result;
    }
    unsigned unicode() {
        unsigned code = hex();
        if (code >= 0xd800 && code <= 0xdbff) {
            if (take() != '\\' || take() != 'u') fail();
            unsigned low = hex();
            if (low < 0xdc00 || low > 0xdfff) fail();
            return 0x10000 + ((code - 0xd800) << 10) + low - 0xdc00;
        }
        if (code >= 0xdc00 && code <= 0xdfff) fail();
        return code;
    }
    std::string string() {
        require('"');
        std::string result;
        for (;;) {
            unsigned char byte = take();
            if (byte == '"') return result;
            if (byte < 32) fail();
            if (byte != '\\') {
                result += char(byte);
                continue;
            }
            switch (take()) {
            case '"':
                result += '"';
                break;
            case '\\':
                result += '\\';
                break;
            case '/':
                result += '/';
                break;
            case 'b':
                result += '\b';
                break;
            case 'f':
                result += '\f';
                break;
            case 'n':
                result += '\n';
                break;
            case 'r':
                result += '\r';
                break;
            case 't':
                result += '\t';
                break;
            case 'u':
                append_utf8(result, unicode());
                break;
            default: fail();
            }
        }
    }
    void digits() {
        if (!std::isdigit(static_cast<unsigned char>(peek()))) fail();
        while (std::isdigit(static_cast<unsigned char>(peek()))) ++position;
    }
    Json number() {
        auto start = position;
        if (peek() == '-') ++position;
        if (peek() == '0') ++position;
        else digits();
        if (peek() == '.') {
            ++position;
            digits();
        }
        if (peek() == 'e' || peek() == 'E') {
            ++position;
            if (peek() == '+' || peek() == '-') ++position;
            digits();
        }
        return Json::Number{input.substr(start, position - start)};
    }
    void literal(const std::string& word) {
        for (char byte : word) {
            if (take() != byte) fail();
        }
    }
    Json value(unsigned depth) {
        if (depth > 256) fail();
        space();
        switch (peek()) {
        case '"': return string();
        case 'n':
            literal("null");
            return nullptr;
        case 't':
            literal("true");
            return true;
        case 'f':
            literal("false");
            return false;
        case '[': {
            ++position;
            Json::Array items;
            if (!consume(']')) {
                do {
                    items.push_back(value(depth + 1));
                } while (consume(','));
                require(']');
            }
            return items;
        }
        case '{': {
            ++position;
            Json::Object items;
            if (!consume('}')) {
                do {
                    auto key = string();
                    require(':');
                    items.emplace(key, value(depth + 1));
                } while (consume(','));
                require('}');
            }
            return items;
        }
        default: return number();
        }
    }
public:
    explicit Parser(const std::string& text) : input(text) {}
    Json parse() {
        auto result = value(0);
        space();
        if (position != input.size()) fail();
        return result;
    }
};

static void validate_utf8(const std::string& input) {
    std::size_t position = 0;
    while (position < input.size()) {
        unsigned first = static_cast<unsigned char>(input[position++]);
        if (first < 0x80) continue;
        unsigned code;
        unsigned remaining;
        unsigned minimum;
        if (first >= 0xc2 && first <= 0xdf) {
            code = first & 0x1f;
            remaining = 1;
            minimum = 0x80;
        } else if (first >= 0xe0 && first <= 0xef) {
            code = first & 0x0f;
            remaining = 2;
            minimum = 0x800;
        } else if (first >= 0xf0 && first <= 0xf4) {
            code = first & 0x07;
            remaining = 3;
            minimum = 0x10000;
        } else {
            throw std::runtime_error("Invalid UTF-8");
        }
        while (remaining--) {
            if (position == input.size()) throw std::runtime_error("Truncated UTF-8");
            unsigned byte = static_cast<unsigned char>(input[position++]);
            if ((byte & 0xc0) != 0x80) throw std::runtime_error("Invalid UTF-8");
            code = (code << 6) | (byte & 0x3f);
        }
        if (code < minimum || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
            throw std::runtime_error("Invalid UTF-8");
        }
    }
}

Json Json::parse(const std::string& input) {
    validate_utf8(input);
    return Parser(input).parse();
}

} // namespace adf
