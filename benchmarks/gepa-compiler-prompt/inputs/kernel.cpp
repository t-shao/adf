#include <cstdint>

extern "C" void kernel(const int32_t* matrix, const int32_t* vector,
                       int64_t* output, int rows, int columns) {
    int64_t prefix = 0;
    for (int row = 0; row < rows; ++row) {
        int64_t dot = 0;
        for (int column = 0; column < columns; ++column) {
            const int64_t product =
                static_cast<int64_t>(matrix[row * columns + column]) * vector[column];
            dot += product;
        }
        prefix += dot;
        output[row] = prefix;
    }
}
