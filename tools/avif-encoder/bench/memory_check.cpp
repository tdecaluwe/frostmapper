// memory_check: the compressed output's block (output.hpp) against its limit, for the inputs that compress worst.
//   build: c++ -std=gnu++20 -O2 -DTINY_THREE_PRICE -I tiny/src bench/memory_check.cpp -x c++ tiny/src/av1.c tiny/src/tavif.c
//   usage: memory_check WxH,WxH... [quality,quality...] [speed]
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "output.hpp"
#include "quality_scale.h"

enum Kind { Noise, Extremes, Speckle, Switching, Smooth, Kinds };
static const char *const names[] = {"noise", "0 or 255", "speckle", "switching", "smooth"};
struct Image { Kind kind; bool alpha; };
static uint32_t draw(int x, int y) {
  uint32_t h = uint32_t(x) * 73856093u ^ uint32_t(y) * 19349663u;
  h ^= h >> 15; h *= 0x2C1B3C6Du; h ^= h >> 12; h *= 0x297A2D39u; h ^= h >> 15;
  return h;
}
static void read(void *context, int left, int top, int w, int h, uint8_t *rgba, int stride) {
  const Image &image = *(const Image *)context;
  for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) {
    const int x = left + c, y = top + r;
    const uint32_t v = draw(x, y);
    uint8_t *p = rgba + r * stride + 4 * c;
    for (int k = 0; k < 4; ++k) {
      const int n = v >> 8 * k & 255;
      p[k] = image.kind == Noise ? n : image.kind == Extremes ? (n & 1 ? 255 : 0) : image.kind == Speckle ? (n < 32 ? 255 - n : n >> 3) :
             image.kind == Switching ? 128 + ((n - 128) >> (draw(x >> 2, (y >> 2) + 9999) & 7) * (k + 5) % 8) :   // another amplitude in every 4x4 block and channel
              (x + y * (k + 1)) >> 2 & 255;
    }
    if (!image.alpha) p[3] = 255;
  }
}
int main(int argc, char **argv) {
  if (argc < 2) return 1;
  const double speed = argc > 3 ? atof(argv[3]) : 1;
  double worst = 0;
  int failures = 0;
  for (char *size = argv[1]; size && *size; size = strchr(size, ',') ? strchr(size, ',') + 1 : nullptr) {
    int w, h;
    if (sscanf(size, "%dx%d", &w, &h) != 2) return 1;
    for (const char *q = argc > 2 ? argv[2] : "60,99,100"; q; q = strchr(q, ',') ? strchr(q, ',') + 1 : nullptr)
      for (int kind = 0; kind < Kinds; ++kind) for (int alpha = 0; alpha < 2; ++alpha) for (int aq = 100; aq > 50; aq -= 49) {
        if (aq < 100 && (!alpha || atoi(q) == 100)) continue;
        Image image = {Kind(kind), alpha != 0};
        const tiny_source source = {w, h, read, &image};
        uint8_t *out;
#ifdef TINY_WIDE_LOSSLESS
        for (int color = TINY_LOSSLESS_AUTO; color <= (atoi(q) == 100 ? TINY_LOSSLESS_GBR10 : TINY_LOSSLESS_AUTO); ++color) {
        const long n = color ? tavif_encode_lossless_source(&source, &out, speed, color) : tavif_encode_source(&source, quality_of(atoi(q)), quality_of(aq), &out, speed);
#else
        {
        const int color = 0;
        const long n = tavif_encode_source(&source, quality_of(atoi(q)), quality_of(aq), &out, speed);
#endif
        const double pixels = double(w) * h, limit = tiny_output_limit(w, h, atoi(q) < 100 ? TINY_OUTPUT_LOSSY : color == 3 ? TINY_OUTPUT_LOSSLESS_GBR10 : TINY_OUTPUT_LOSSLESS, !alpha);
        const double peak = double(tiny_output.fresh) * TINY_CHUNK, use = peak / limit;
        printf("%dx%d q%d a%d c%d %s%s: file %.3f B/px, peak %.0f KB (%.3f B/px) of %.0f KB\n", w, h, atoi(q), aq, color, names[kind], alpha ? "+alpha" : "",
               n / pixels, peak / 1024, peak / pixels, limit / 1024);
        fflush(stdout);
        if (n <= 0) { ++failures; printf("FAIL %ld\n", n); }
        if (use > worst) worst = use;
        tavif_free();
        }
      }
  }
  printf("largest use of a limit %.1f %%, %d failures\n", 100 * worst, failures);
  return failures != 0;
}
