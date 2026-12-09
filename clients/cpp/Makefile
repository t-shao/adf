CXX := /usr/bin/clang++
CXXFLAGS := -std=c++17 -Wall -Wextra -O2
SOURCES := adf_client.cpp json.cpp
HEADERS := adf_client.hpp json.hpp

all: build/example build/test_conformance

build/%: %.cpp $(SOURCES) $(HEADERS)
	mkdir -p build
	$(CXX) $(CXXFLAGS) $(SOURCES) $< -o $@

test: build/test_conformance
	./build/test_conformance

clean:
	rm -rf build

.PHONY: all test clean
