#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

// The verifier builds the harness separately with each translation unit.
extern "C" void kernel(const uint8_t*, const uint8_t*, uint32_t*, int, int);

namespace {
uint32_t next(uint32_t& state) {
    state = state * 1664525u + 1013904223u;
    return state;
}

bool exercise(int rows, int width, int pattern, int repeats, bool measure) {
    uint32_t state = 12345u + rows * 17 + width * 73 + pattern;
    const int columns = IS_SAME_SHAPE ? width : PARAMETER;
    const int count = rows * columns;
    const int guard = 16;
    const uint32_t sentinel = 0xfefefefeu;
    std::vector<uint32_t> result(count + 2 * guard, sentinel);
    // Shift both inputs to exercise unaligned reads even on vector-sized rows.
    std::vector<uint8_t> image(rows * width + 1);
    std::vector<uint8_t> weights(IS_PRODUCT ? width * columns + 1 : 2);
    for (auto& value : image) {
        const uint32_t bits = next(state);
        value = bits >> 24;
        if (pattern == 0) value = 0;
        if (pattern == 1) value = 255;
        if (pattern == 2 && (bits & 7u)) value = 0;
    }
    for (auto& value : weights) value = pattern == 1 ? 255 : next(state) >> 24;
    const auto original = image;
    const auto factors = weights;
    uint32_t* output = result.data() + guard;
    uint64_t checksum = 0;
    for (int round = 0; round < repeats; ++round) {
        const auto index = 1 + (round * 67) % (rows * width);
        if (measure) image[index] ^= uint8_t(round + 1);
        kernel(image.data() + 1, weights.data() + 1, output, rows, width);
        if (measure) image[index] ^= uint8_t(round + 1);
        checksum += output[(round * 113) % count];
    }
    if (image != original || weights != factors) return false;
    for (int index = 0; index < guard; ++index) {
        if (result[index] != sentinel || output[count + index] != sentinel) return false;
    }
    if (measure) {
        for (int index = 0; index < count; ++index) checksum = checksum * 257u + output[index];
        return std::printf("%llu\n", static_cast<unsigned long long>(checksum)) > 0;
    }
    return std::fwrite(output, sizeof(*output), count, stdout) == size_t(count);
}
}  // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::strcmp(argv[1], "measure") == 0) {
        return exercise(ROWS, WIDTH, IS_HISTOGRAM ? 2 : 3, REPEATS, true) ? 0 : 1;
    }
    // The verifier owns both the fixed suite and any smaller diagnostic probes.
    if (argc < 2) return 2;
    for (int index = 1; index < argc; ++index) {
        int rows, width, pattern;
        if (std::sscanf(argv[index], "%d,%d,%d", &rows, &width, &pattern) != 3) return 2;
        if (!exercise(rows, width, pattern, 1, false)) return 1;
    }
    return 0;
}
