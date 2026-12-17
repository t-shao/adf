#include <cstdint>
#include <cstdio>
#include <vector>

extern "C" void kernel(const int32_t*, const int32_t*, int64_t*, int, int);

int main(int argc, char**) {
    if (argc > 1) {
        const int rows = 512;
        const int columns = 512;
        std::vector<int32_t> matrix(rows * columns, 3);
        std::vector<int32_t> vector(columns, 2);
        std::vector<int64_t> output(rows);
        int64_t checksum = 0;
        for (int repeat = 0; repeat < 200; ++repeat) {
            matrix[repeat] = repeat;
            kernel(matrix.data(), vector.data(), output.data(), rows, columns);
            checksum += output[repeat % rows];
        }
        std::printf("%lld\n", static_cast<long long>(checksum));
        return 0;
    }
    int cases = 0;
    for (int rows : {1, 3, 17, 64}) {
        for (int columns : {1, 7, 32, 65}) {
            std::vector<int32_t> matrix(rows * columns);
            std::vector<int32_t> vector(columns);
            std::vector<int64_t> output(rows);
            for (int index = 0; index < rows * columns; ++index) {
                matrix[index] = (index * 13 + rows) % 31 - 15;
            }
            for (int column = 0; column < columns; ++column) {
                vector[column] = (column * 7 + columns) % 17 - 8;
            }
            kernel(matrix.data(), vector.data(), output.data(), rows, columns);
            for (int row = 0; row < rows; ++row) {
                int64_t reference = 0;
                for (int previous = 0; previous <= row; ++previous) {
                    for (int column = 0; column < columns; ++column) {
                        reference += static_cast<int64_t>(matrix[previous * columns + column])
                                     * vector[column];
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
