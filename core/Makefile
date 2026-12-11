# Build the C++ fast-charge solver core.
CXX ?= g++
CXXFLAGS ?= -O2 -std=c++17 -Wall -Wextra -Wpedantic
# Statically link the C++ runtime so the binary runs on any bookworm-era
# image (only glibc remains dynamic). Memory footprint is unchanged in scale.
LDFLAGS ?= -static-libgcc -static-libstdc++
BUILD_DIR := build
BIN := $(BUILD_DIR)/solver

.PHONY: all clean selftest

all: $(BIN)

$(BUILD_DIR):
	mkdir -p $(BUILD_DIR)

$(BIN): solver.cpp | $(BUILD_DIR)
	$(CXX) $(CXXFLAGS) $(LDFLAGS) -o $@ solver.cpp

selftest: $(BIN)
	./$(BIN) --selftest

clean:
	rm -rf $(BUILD_DIR)
