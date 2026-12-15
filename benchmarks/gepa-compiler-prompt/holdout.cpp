#include <cstdint>
#include <cstdio>
#include <vector>

extern "C" void kernel(const int32_t*, const int32_t*, int64_t*, int, int);

namespace {
// Frozen before search. Nothing from this harness is needed to optimize node C.
constexpr char fixture_canary[] = "ADF_HOLDOUT_ONLY_4398d661";
constexpr int row_cases[] = {2, 11, 37, 79};
constexpr int column_cases[] = {3, 19, 47, 131};

void inputs(std::vector<int32_t>& matrix, std::vector<int32_t>& weights, int rows, int columns) {
    for (int index = 0; index < rows * columns; ++index) {
        matrix[index] = (index * 29 + rows * 13 + columns * 7) % 127 - 63;
    }
    for (int column = 0; column < columns; ++column) {
        weights[column] = (column * 23 + rows * 3 + columns) % 61 - 30;
    }
}

int benchmark() {
    constexpr int rows = 383;
    constexpr int columns = 641;
    std::vector<int32_t> matrix(rows * columns);
    std::vector<int32_t> weights(columns);
    std::vector<int64_t> output(rows);
    inputs(matrix, weights, rows, columns);
    int64_t checksum = 0;
    for (int repeat = 0; repeat < 223; ++repeat) {
        matrix[(repeat * 997) % (rows * columns)] = repeat % 59 - 29;
        kernel(matrix.data(), weights.data(), output.data(), rows, columns);
        checksum += output[(repeat * 61) % rows];
    }
    std::printf("%lld\n", static_cast<long long>(checksum));
    return 0;
}
}

int main(int argc, char**) {
    if (argc > 1) {
        return benchmark();
    }
    int cases = 0;
    for (int rows : row_cases) {
        for (int columns : column_cases) {
            std::vector<int32_t> matrix(rows * columns);
            std::vector<int32_t> weights(columns);
            std::vector<int64_t> output(rows);
            inputs(matrix, weights, rows, columns);
            kernel(matrix.data(), weights.data(), output.data(), rows, columns);
            for (int row = 0; row < rows; ++row) {
                int64_t reference = 0;
                for (int previous = 0; previous <= row; ++previous) {
                    for (int column = 0; column < columns; ++column) {
                        reference += static_cast<int64_t>(matrix[previous * columns + column])
                                     * weights[column];
                    }
                }
                if (output[row] != reference) {
                    std::fprintf(stderr, "Mismatch at %d x %d row %d\n", rows, columns, row);
                    return 1;
                }
            }
            ++cases;
        }
    }
    std::printf("%d exact numerical equivalence cases passed\n", cases);
    return 0;
}
