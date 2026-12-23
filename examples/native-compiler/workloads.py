"""Small integer CPU kernels. Shape parameters are part of the source and evaluation identity."""
from dataclasses import dataclass
from hashlib import sha256

HEADER = """#include <cstdint>

// row-major, non-overlapping buffers. rows 1..2048. Inputs can be unaligned.
extern "C" void kernel(const uint8_t* input, const uint8_t* weights,
                       uint32_t* output, int rows, int width) {
"""

KERNELS = {
    "histogram": """    // One histogram per row. width 1..16384. Often >= 85% of the bytes are zero.
    // Use the high bits of each byte. weights is unused.
    constexpr int bins = @size@;
    for (int row = 0; row < rows; ++row) {
        uint32_t* counts = output + row * bins;
        for (int bin = 0; bin < bins; ++bin) counts[bin] = 0;
        for (int col = 0; col < width; ++col) {
            const unsigned bin = (input[row * width + col] * bins) >> 8;
            ++counts[bin];
        }
    }
""",
    "matmul": """    // Dense uint8 product (rows x width) by (width x columns). width 1..1024.
    // Every input byte is in [0,255]. All exact sums fit uint32_t.
    constexpr int columns = @size@;
    for (int row = 0; row < rows; ++row) {
        for (int col = 0; col < columns; ++col) {
            uint32_t total = 0;
            for (int inner = 0; inner < width; ++inner) {
                total += input[row * width + inner] * weights[inner * columns + col];
            }
            output[row * columns + col] = total;
        }
    }
""",
    "boxfilter": """    // Square box average with replicated edges and floor rounding.
    // width 1..2048. One output per input pixel. weights is unused.
    constexpr int side = @size@;
    constexpr int radius = side / 2;
    for (int row = 0; row < rows; ++row) {
        for (int col = 0; col < width; ++col) {
            uint32_t sum = 0;
            for (int dy = -radius; dy <= radius; ++dy) {
                int y = row + dy;
                if (y < 0) y = 0;
                if (y >= rows) y = rows - 1;
                for (int dx = -radius; dx <= radius; ++dx) {
                    int x = col + dx;
                    if (x < 0) x = 0;
                    if (x >= width) x = width - 1;
                    sum += input[y * width + x];
                }
            }
            output[row * width + col] = sum / (side * side);
        }
    }
""",
}

TITLES = {"histogram": "热点直方图", "matmul": "整数矩阵乘法", "boxfilter": "图像均值滤波"}


@dataclass(frozen=True)
class Workload:
    family: str
    size: int
    rows: int
    width: int
    repeats: int

    @property
    def key(self):
        return f"{self.family}-{self.size}"

    @property
    def name(self):
        return {"histogram": f"{self.size} 桶", "matmul": f"{self.size} 列",
                "boxfilter": f"{self.size} × {self.size}"}[self.family]

    @property
    def source(self):
        return HEADER + KERNELS[self.family].replace("@size@", str(self.size)) + "}\n"

    @property
    def digest(self):
        return sha256(self.source.encode()).hexdigest()


# In each family, seed the bank first. Then compare two new inputs at equal budgets.
SEEDS = (
    Workload("histogram", 64, 1024, 8192, 8),
    Workload("matmul", 64, 160, 192, 64),
    Workload("boxfilter", 3, 512, 512, 40),
)
PAIRS = (
    Workload("histogram", 32, 1024, 8192, 8),
    Workload("matmul", 96, 160, 192, 48),
    Workload("boxfilter", 5, 512, 512, 18),
    Workload("histogram", 128, 1024, 8192, 8),
    Workload("matmul", 128, 160, 192, 32),
    Workload("boxfilter", 7, 512, 512, 10),
)
INTERACTIVE = Workload("histogram", 16, 768, 7168, 10)
HOLDOUTS = (
    Workload("histogram", 48, 640, 8197, 10),
    Workload("histogram", 96, 384, 4099, 24),
    Workload("matmul", 80, 144, 193, 56),
    Workload("matmul", 144, 172, 224, 30),
)
