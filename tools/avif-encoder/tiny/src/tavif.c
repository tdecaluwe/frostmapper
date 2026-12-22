// Single-purpose AVIF still-image encoder for 256x256 map tiles: the hand-written AV1 intra encoder
// (av1.c) produces the payloads, the HEIF/AVIF container is written here (ISO/IEC 23008-12, AVIF v1.1).
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "av1.h"
#include "wasm_codegen.h"
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

typedef struct { uint8_t *d; size_t n, cap; int err; } buf;

static void put(buf *b, const void *src, size_t n) {
  if (b->err) return;
  if (b->n + n > b->cap) {
    size_t cap = b->cap ? b->cap * 2 : 4096;
    while (cap < b->n + n) cap *= 2;
    uint8_t *d = (uint8_t *)realloc(b->d, cap);
    if (!d) { b->err = 1; return; }
    b->d = d; b->cap = cap;
  }
  memcpy(b->d + b->n, src, n);
  b->n += n;
}
static void u8(buf *b, unsigned v) { uint8_t c = (uint8_t)v; put(b, &c, 1); }
static void u16(buf *b, unsigned v) { u8(b, v >> 8); u8(b, v); }
static void u32(buf *b, uint32_t v) { u16(b, v >> 16); u16(b, v & 0xffff); }
static void cc(buf *b, const char *t) { put(b, t, 4); }
static size_t box(buf *b, const char *type) { size_t at = b->n; u32(b, 0); cc(b, type); return at; }
static size_t fullbox(buf *b, const char *type, int version, uint32_t flags) {
  size_t at = box(b, type); u32(b, ((uint32_t)version << 24) | flags); return at;
}
static void end(buf *b, size_t at) {
  if (b->err) return;
  uint32_t n = (uint32_t)(b->n - at);
  b->d[at] = n >> 24; b->d[at + 1] = n >> 16; b->d[at + 2] = n >> 8; b->d[at + 3] = n;
}
static void patch32(buf *b, size_t at, uint32_t v) {
  if (b->err) return;
  b->d[at] = v >> 24; b->d[at + 1] = v >> 16; b->d[at + 2] = v >> 8; b->d[at + 3] = v;
}


typedef struct { buf data; int profile, level, tier, depth; } av1_payload;

// Fill hidden pixels from the last visible pixel in their row (or the
// first one for a leading run), then fill empty rows from the closest row.
#ifdef TINY_THREE_PRICE
void tiny_tp_hidden_tail(unsigned n);
#endif
// Three-price: returns the number of trailing superblocks outside the reach of every visible pixel.
static unsigned fill_transparent(uint8_t *dst, const uint8_t *rgba, int w, int h) {
  unsigned needed = 0;
  uint8_t row_ok[256] = {0};
  const size_t row_bytes = 4 * (size_t)w;
  for (int y = 0; y < h; y++) {
    const uint8_t *src = rgba + row_bytes * y;
    uint8_t *row = dst + row_bytes * y;
    int first = 0;
    while (first < w && !src[4 * first + 3]) ++first;
    if (first == w) continue;
    row_ok[y] = 1;
    const uint8_t *last = src + 4 * first;
    for (int x = 0; x < w; ++x) {
      if (src[4 * x + 3]) last = src + 4 * x;
      memcpy(row + 4 * x, last, 4);
    }
    // The last visible sample of a row bounds what deblocking and CDEF can carry to visible pixels: 16 pixels.
    const int edge = (int)((last - src) / 4), right = edge + 16 < w ? edge + 16 : w - 1, bottom = y + 16 < h ? y + 16 : h - 1;
    const unsigned count = (bottom / 64) * (w / 64) + right / 64 + 1;
    if (count > needed) needed = count;
  }
  int prev = -1, next = 0;
  for (int y = 0; y < h; y++) {
    if (row_ok[y]) { prev = y; continue; }
    if (next <= y) {
      next = y + 1;
      while (next < h && !row_ok[next]) ++next;
    }
    const int src = prev >= 0 && (next == h || y - prev <= next - y) ? prev : next;
    uint8_t *row = dst + row_bytes * y;
    if (src < h) memcpy(row, dst + row_bytes * src, row_bytes);
    else memset(row, 255, row_bytes);
  }
  return (w / 64) * (h / 64) - needed;
}

static TINY_WASM_NARROW_SIZE void write_av1c(buf *b, const av1_payload *a, int mono, int subsample) {
  size_t at = box(b, "av1C");
  u8(b, 0x81); // marker + version 1
  u8(b, (a->profile << 5) | a->level);
  // tier, high_bitdepth, twelve_bit, monochrome, subsampling_x, subsampling_y, chroma_sample_position(2)
  int ss = mono ? 1 : subsample;
  u8(b, (a->tier << 7) | ((a->depth > 8) << 6) | (mono << 4) | (ss << 3) | (ss << 2));
  u8(b, 0); // no initial_presentation_delay
  // configOBUs left empty, as libavif does: the sequence header is in the item data.
  end(b, at);
}

static void write_ispe(buf *b, int w, int h) {
  size_t at = fullbox(b, "ispe", 0, 0); u32(b, w); u32(b, h); end(b, at);
}
static void write_pixi(buf *b, int channels, int depth) {
  size_t at = fullbox(b, "pixi", 0, 0); u8(b, channels);
  for (int i = 0; i < channels; i++) u8(b, depth);
  end(b, at);
}

static TINY_WASM_NARROW_SIZE long write_avif(buf *f, int w, int h, const av1_payload *color, const av1_payload *alpha,
                       int matrix, int subsample, int cmono, int exact) {
  // Monochrome color and alpha can share descriptions and, when their
  // AV1 samples match, the same extent in mdat.
  const int shared_format = exact && alpha && cmono && color->profile == alpha->profile &&
      color->level == alpha->level && color->tier == alpha->tier && color->depth == alpha->depth;
  int shared_sample = shared_format && color->data.n == alpha->data.n;
  for (size_t i = 0; shared_sample && i < color->data.n; ++i)
    shared_sample = color->data.d[i] == alpha->data.d[i];
  size_t at;
  // ftyp
  at = box(f, "ftyp");
  cc(f, "avif"); u32(f, 0);
  cc(f, "avif"); cc(f, "mif1"); cc(f, "miaf");
  if (color->profile == 0 && (!alpha || alpha->profile == 0)) cc(f, "MA1B");
  else if (color->profile <= 1 && (!alpha || alpha->profile <= 1)) cc(f, "MA1A");
  end(f, at);

  size_t meta = fullbox(f, "meta", 0, 0);
  at = fullbox(f, "hdlr", 0, 0);
  u32(f, 0); cc(f, "pict"); u32(f, 0); u32(f, 0); u32(f, 0); u8(f, 0);
  end(f, at);
  at = fullbox(f, "pitm", 0, 0); u16(f, 1); end(f, at);

  int items = alpha ? 2 : 1;
  size_t offsets[2];
  at = fullbox(f, "iloc", 0, 0);
  u8(f, (4 << 4) | 4); // offset_size 4, length_size 4
  u8(f, 0);            // base_offset_size 0, reserved
  u16(f, items);
  for (int i = 0; i < items; i++) {
    const av1_payload *a = i ? alpha : color;
    u16(f, i + 1); u16(f, 0); u16(f, 1);
    offsets[i] = f->n; u32(f, 0); u32(f, (uint32_t)a->data.n);
  }
  end(f, at);

  at = fullbox(f, "iinf", 0, 0);
  u16(f, items);
  for (int i = 0; i < items; i++) {
    size_t e = fullbox(f, "infe", 2, 0);
    u16(f, i + 1); u16(f, 0); cc(f, "av01"); u8(f, 0);
    end(f, e);
  }
  end(f, at);

  if (alpha) {
    at = fullbox(f, "iref", 0, 0);
    size_t r = box(f, "auxl"); u16(f, 2); u16(f, 1); u16(f, 1); end(f, r);
    end(f, at);
  }

  size_t iprp = box(f, "iprp");
  size_t ipco = box(f, "ipco");
  // The alpha item always shares ispe and can also share pixi and av1C.
  // auxC is property 5 with sharing and property 7 otherwise.
  write_ispe(f, w, h);
  write_pixi(f, cmono ? 1 : 3, color->depth);
  write_av1c(f, color, cmono, subsample);
  at = box(f, "colr"); cc(f, "nclx");
  u16(f, 1); u16(f, 13); u16(f, cmono ? 2 : matrix); u8(f, 0x80);
  end(f, at);
  if (alpha) {
    if (!shared_format) {
      write_pixi(f, 1, alpha->depth);
      write_av1c(f, alpha, 1, 1);
    }
    at = fullbox(f, "auxC", 0, 0);
    static const char urn[] = "urn:mpeg:mpegB:cicp:systems:auxiliary:alpha";
    put(f, urn, sizeof urn); // including NUL
    end(f, at);
  }
  end(f, ipco);
  at = fullbox(f, "ipma", 0, 0);
  u32(f, items);
  u16(f, 1); u8(f, 4); u8(f, 1); u8(f, 2); u8(f, 0x80 | 3); u8(f, 4);
  if (alpha) {
    u16(f, 2); u8(f, 4); u8(f, 1);
    u8(f, shared_format ? 2 : 5);
    u8(f, 0x80 | (shared_format ? 3 : 6));
    u8(f, shared_format ? 5 : 7);
  }
  end(f, at);
  end(f, iprp);
  end(f, meta);

  at = box(f, "mdat");
  const uint32_t color_offset = (uint32_t)f->n;
  patch32(f, offsets[0], color_offset);
  put(f, color->data.d, color->data.n);
  if (alpha) {
    patch32(f, offsets[1], shared_sample ? color_offset : (uint32_t)f->n);
    if (!shared_sample) put(f, alpha->data.d, alpha->data.n);
  }
  end(f, at);
  return f->err ? -1 : (long)f->n;
}


static uint8_t *g_out;
void tavif_free(void) { free(g_out); g_out = NULL; }

static bool small_visible_palette(const uint8_t *rgba, size_t pixels) {
  uint32_t colors[5];
  unsigned count = 0;
  for (size_t i = 0; i < pixels; ++i, rgba += 4) {
    if (!rgba[3]) continue;
    const uint32_t color = (uint32_t(rgba[0]) << 16) | (uint32_t(rgba[1]) << 8) | rgba[2];
    unsigned j = 0;
    while (j < count && colors[j] != color) ++j;
    if (j < count) continue;
    if (count == sizeof colors / sizeof colors[0]) return false;
    colors[count++] = color;
  }
  return true;
}

#ifndef TINY_THREE_PRICE
static int filter_luma(const uint8_t *pixel) {
  return (77 * pixel[0] + 150 * pixel[1] + 29 * pixel[2] + 128) >> 8;
}

static int color_deblock_adjustment(const uint8_t *rgba, int w, int h) {
  int visible = 0, strong_edges = 0, aligned_edges = 0;
  for (int y = 1; y < h; y += 4) for (int x = 1; x < w; x += 4) {
    const uint8_t *pixel = rgba + 4 * (y * w + x);
    const uint8_t *left = pixel - 4, *top = pixel - 4 * w;
    if (!pixel[3] || !left[3] || !top[3]) continue;
    const int light = filter_luma(pixel);
    const int dx = abs(light - filter_luma(left));
    const int dy = abs(light - filter_luma(top));
    strong_edges += dx >= 28 || dy >= 28;
    aligned_edges += (dx == 0 && dy > 4) || (dy == 0 && dx > 4);
    ++visible;
  }
  if (!visible) return 0;

  // Raise the level on hard edges, and lower it when the edge follows one axis.
  // All ratios share this denominator. Round the signed level to even.
  int edge_mix = 100 * strong_edges - 4 * visible;
  if (edge_mix < 0) edge_mix = 0;
  if (edge_mix > 26 * visible) edge_mix = 26 * visible;
  int aligned = 85 * (100 * aligned_edges - 6 * visible);
  if (aligned < 0) aligned = 0;
  if (aligned > 700 * visible) aligned = 700 * visible;
  const int denominator = 2600 * visible;
  int offset = 3 * denominator + 600 * edge_mix - 17 * aligned;
  if (offset < 0) offset = 0;
  const int level = offset / denominator - 6;
  const int remainder = offset % denominator;
  return level + (2 * remainder > denominator ||
                  (2 * remainder == denominator && level % 2 != 0));
}
#endif

static long encode_alpha(const uint8_t *rgba, size_t pixels, int quality,
                         uint8_t **out, const double *speed,
                         double *work) {
  uint8_t *plane = tiny_plane(0);
  for (size_t i = 0; i < pixels; ++i) plane[i] = rgba[4 * i + 3];
  return tiny_encode_search(1, quality, out, speed, work);
}

// RGBA 256x256 -> AVIF. quality 0..100 (libavif scale); alpha_quality 100 = lossless alpha (default), lower = lossy alpha
// on the same scale. Returns size, < 0 on error.
static TINY_WASM_SIZE long encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                   uint8_t **out, const double *speed, int lossless_color) {
#ifdef TINY_WIDE_LOSSLESS
  const int depth = lossless_color > TINY_LOSSLESS_GBR8 ? 10 : 8;
#else
  const int depth = 8;
  (void)lossless_color;
#endif
  tavif_free();
  if (w != 256 || h != 256 || !rgba) return -1;
  size_t np = (size_t)w * h;
  size_t first_alpha = 0;
#ifdef __wasm_simd128__
  // Each 32-bit lane represents one RGBA pixel. Skip fully opaque groups.
  const v128_t alpha_mask = wasm_i32x4_splat(0xff000000);
  for (; first_alpha + 4 <= np; first_alpha += 4) {
    const v128_t pixels = wasm_v128_load(rgba + 4 * first_alpha);
    if (wasm_v128_any_true(wasm_v128_andnot(alpha_mask, pixels))) break;
  }
#endif
  while (first_alpha < np && rgba[4 * first_alpha + 3] == 255) ++first_alpha;
  const int opaque = first_alpha == np;
  unsigned hidden_tail = 0;
  uint8_t *rgba2 = NULL;
  for (size_t i = first_alpha; quality < 100 && i < np; ++i) {
    if (rgba[4 * i + 3]) continue;
    rgba2 = (uint8_t *)malloc(np * 4);
    if (!rgba2) return -1;
    hidden_tail = fill_transparent(rgba2, rgba, w, h);
    break;
  }
  long result = -1;
  int cmono, matrix;
  buf f = {0};
  av1_payload color = {0}, alpha = {0};
  uint8_t *obus = NULL;
  const uint8_t *color_pixels = rgba2 ? rgba2 : rgba;
  const int aq = alpha_quality < 0 ? 0 : alpha_quality > 100 ? 100 : alpha_quality;
  int color_filter_adjustment = 0;
  // A tiny visible palette can be coded exactly without lossy mode search.
  const int color_quality = !opaque && quality >= 65 &&
      small_visible_palette(rgba, np) ? 100 : quality;
  double alpha_work = 0;
  if (!opaque && color_quality < 100 && aq == 100 && tiny_share_alpha_budget(*speed)) {
    // Price the auxiliary frame's actual work before allocating color search.
    const long size = encode_alpha(rgba, np, aq, &obus, speed, &alpha_work);
    if (size <= 0) { free(rgba2); return -1; }
    alpha.data.d = obus;
    alpha.data.n = size;
  }
#ifndef TINY_THREE_PRICE   // there the filters follow from the quality alone
  if (quality >= 54 && quality <= 66)
    color_filter_adjustment = color_deblock_adjustment(rgba, w, h);
  else if (quality >= 76 && quality <= 86 && rgba2)
    color_filter_adjustment = 3;
#else
  tiny_tp_hidden_tail(aq == 100 && color_quality < 100 ? hidden_tail : 0);
#endif
  (void)hidden_tail;
  long n =
#ifdef TINY_WIDE_LOSSLESS
      depth == 10 ? tiny_encode_wide_lossless(rgba, 0, lossless_color, &obus, speed) :
#endif
      tiny_encode_rgba_search(color_pixels, color_quality, &obus, speed, color_filter_adjustment, alpha_work,
                                     !opaque && (color_quality >= 100 || alpha_work > 0) ? rgba : NULL);
  free(rgba2);
  if (n <= 0) goto done;
  color.data.d = obus; color.data.n = n;
  cmono = tiny_mono();
  color.profile = cmono ? 0 : 1; color.level = 0; color.tier = 0;
  if (!opaque) {
    if (!alpha.data.d) {
#ifdef TINY_WIDE_LOSSLESS
      if (depth == 10) n = tiny_encode_wide_lossless(rgba, 1, lossless_color, &obus, speed);
      else
#endif
        n = encode_alpha(rgba, np, aq, &obus, speed, NULL);
      if (n <= 0) goto done;
      alpha.data.d = obus;
      alpha.data.n = n;
    }
    alpha.profile = 0; alpha.level = 0; alpha.tier = 0;
  }
  color.depth = alpha.depth = depth;
  matrix = tiny_ident() ? 0 : 6;
#ifdef TINY_WIDE_LOSSLESS
  if (depth == 10) matrix = lossless_color == TINY_LOSSLESS_GBR10 ? 0 : 16;
#endif
  result = write_avif(&f, w, h, &color, opaque ? NULL : &alpha, matrix, 0, cmono, quality == 100);
  if (result < 0) { free(f.d); goto done; }
  g_out = f.d; *out = g_out;
done:
  free(color.data.d); free(alpha.data.d);
  return result;
}

long tavif_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                       uint8_t **out, double speed) {
#ifdef TINY_WIDE_LOSSLESS
  if (quality == 100) return tavif_encode_lossless(rgba, w, h, out, speed, TINY_LOSSLESS_AUTO);
#endif
  return encode(rgba, w, h, quality, quality == 100 ? 100 : alpha_quality, out, &speed, 0);
}

#ifdef TINY_WIDE_LOSSLESS
long tavif_encode_lossless(const uint8_t *rgba, int w, int h, uint8_t **out, double speed, int color) {
  if (!rgba || w != 256 || h != 256 ||
      !(speed >= 0 && speed <= 1) || color < TINY_LOSSLESS_AUTO || color > TINY_LOSSLESS_GBR10)
    return -1;
  if (color == TINY_LOSSLESS_AUTO) color = tiny_choose_lossless_color(rgba);
  tiny_enable_lossless_search(1);
  const long result = encode(rgba, w, h, 100, 100, out, &speed, color);
  tiny_enable_lossless_search(0);
  return result;
}
#endif
