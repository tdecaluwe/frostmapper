// Single-purpose AVIF still-image encoder for 256x256 map tiles: the hand-written AV1 intra encoder
// (av1.c) produces the payloads, the HEIF/AVIF container is written here (ISO/IEC 23008-12, AVIF v1.1).
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "av1.h"
#include "source.hpp"
#include "output.hpp"
#include "wasm_codegen.h"

typedef struct { uint8_t d[1024]; size_t n; int err; } buf;   // everything before the coded data

static TINY_WASM_SIZE TINY_WASM_NOINLINE void put(buf *b, const void *src, size_t n) {
  if (b->err || b->n + n > sizeof b->d) { b->err = 1; return; }
  memcpy(b->d + b->n, src, n);
  b->n += n;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void u8(buf *b, unsigned v) { uint8_t c = (uint8_t)v; put(b, &c, 1); }
static TINY_WASM_SIZE TINY_WASM_NOINLINE void u16(buf *b, unsigned v) { u8(b, v >> 8); u8(b, v); }
static TINY_WASM_SIZE TINY_WASM_NOINLINE void u32(buf *b, uint32_t v) { u16(b, v >> 16); u16(b, v & 0xffff); }
static TINY_WASM_SIZE void cc(buf *b, const char *t) { put(b, t, 4); }
static TINY_WASM_SIZE TINY_WASM_NOINLINE size_t box(buf *b, const char *type) { size_t at = b->n; u32(b, 0); cc(b, type); return at; }
static TINY_WASM_SIZE TINY_WASM_NOINLINE size_t fullbox(buf *b, const char *type, int version, uint32_t flags) {
  size_t at = box(b, type); u32(b, ((uint32_t)version << 24) | flags); return at;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void end(buf *b, size_t at) {
  if (b->err) return;
  uint32_t n = (uint32_t)(b->n - at);
  b->d[at] = n >> 24; b->d[at + 1] = n >> 16; b->d[at + 2] = n >> 8; b->d[at + 3] = n;
}
static void patch32(buf *b, size_t at, uint32_t v) {
  if (b->err) return;
  b->d[at] = v >> 24; b->d[at + 1] = v >> 16; b->d[at + 2] = v >> 8; b->d[at + 3] = v;
}


typedef struct { tiny_frame data; int profile, level, tier, depth; } av1_payload;

#ifdef TINY_THREE_PRICE
void tiny_tp_hidden_tail(unsigned n);
void tiny_lossy_gbr(int on);
void tiny_tp_plan(const tiny_source *source, int opaque, int fill_hidden, tiny_quality quality, tiny_quality alpha_quality, const double *speed);
int tiny_qindex(tiny_quality quality);
#endif

static void read_buffer(void *context, int x, int y, int w, int h, uint8_t *rgba, int stride);
struct BufferSource {
  tiny_source source;
  const uint8_t *rgba;
  BufferSource(const uint8_t *pixels, int w, int h) : source{w, h, read_buffer, this}, rgba(pixels) {}
};
static void read_buffer(void *context, int x, int y, int w, int h, uint8_t *rgba, int stride) {
  const auto *buffer = (const BufferSource *)context;
  const size_t row = 4 * (size_t)buffer->source.width;
  for (int r = 0; r < h; ++r) memcpy(rgba + (size_t)r * stride, buffer->rgba + (y + r) * row + 4 * (size_t)x, 4 * (size_t)w);
}

struct Opacity {
  bool opaque, hidden;   // every pixel at 255; some pixel at 0
  unsigned hidden_tail;  // trailing superblocks outside the reach of every visible pixel
};
static TINY_WASM_NOINLINE bool all_opaque(const uint8_t *pixel, int stride, int width, int height) {
  uint32_t all = ~0u;
  for (int r = 0; r < height; ++r, pixel += stride)
#pragma clang loop interleave(disable)
    for (int c = 0; c < width; ++c) all &= ((const uint32_t *)pixel)[c];
  return all >> 24 == 255;
}
static Opacity measure_opacity(const tiny_source *source) {
  Opacity o = {true, false, 0};
  const int w = source->width, h = source->height, columns = (w + 63) / 64;
  unsigned needed = 0;
  tuning::visit_blocks(source, [&](const uint8_t *pixel, int stride, int x, int y, int width, int height) TINY_WASM_SIZE {
    // What deblocking and CDEF can carry from a visible pixel: 16 pixels.
    const auto visible = [&](int px, int py) {
      const int right = px + 16 < w ? px + 16 : w - 1, bottom = py + 16 < h ? py + 16 : h - 1;
      const unsigned count = (bottom / 64) * columns + right / 64 + 1;
      if (count > needed) needed = count;
    };
    if (all_opaque(pixel, stride, width, height)) { visible(x + width - 1, y + height - 1); return true; }
    o.opaque = false;
    for (int r = 0; r < height; ++r) {
      int last = -1;
      for (int c = 0; c < width; ++c) if (pixel[r * stride + 4 * c + 3]) last = c; else o.hidden = true;
      if (last >= 0) visible(x + last, y + r);
    }
    return true;
  });
  o.hidden_tail = columns * ((h + 63) / 64) - needed;
  return o;
}

static TINY_WASM_SIZE void write_av1c(buf *b, const av1_payload *a, int mono, int subsample) {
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

static TINY_WASM_SIZE void write_ispe(buf *b, int w, int h) {
  size_t at = fullbox(b, "ispe", 0, 0); u32(b, w); u32(b, h); end(b, at);
}
static TINY_WASM_SIZE void write_pixi(buf *b, int channels, int depth) {
  size_t at = fullbox(b, "pixi", 0, 0); u8(b, channels);
  for (int i = 0; i < channels; i++) u8(b, depth);
  end(b, at);
}

static TINY_WASM_SIZE TINY_WASM_NOINLINE long write_avif(buf *f, uint8_t **out, int w, int h, const av1_payload *color, const av1_payload *alpha,
                       int matrix, int subsample, int cmono, int exact) {
  // Monochrome color and alpha can share descriptions and, when their
  // AV1 samples match, the same extent in mdat.
  const int shared_format = exact && alpha && cmono && color->profile == alpha->profile &&
      color->level == alpha->level && color->tier == alpha->tier && color->depth == alpha->depth;
  const int shared_sample = shared_format && tiny_output_same(color->data, alpha->data);
  size_t at;
  // ftyp
  at = box(f, "ftyp");
  cc(f, "avif"); u32(f, 0);
  cc(f, "avif"); cc(f, "mif1"); cc(f, "miaf");
  // The profile brands also bound the level: 5.1 and 6.0.
  if (color->profile == 0 && (!alpha || alpha->profile == 0) && color->level <= 13) cc(f, "MA1B");
  else if (color->profile <= 1 && (!alpha || alpha->profile <= 1) && color->level <= 16) cc(f, "MA1A");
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
    offsets[i] = f->n; u32(f, 0); u32(f, (uint32_t)a->data.size());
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
  uint32_t end_offset = color_offset + (uint32_t)color->data.size();
  if (alpha) {
    patch32(f, offsets[1], shared_sample ? color_offset : end_offset);
    if (!shared_sample) end_offset += (uint32_t)alpha->data.size();
  }
  patch32(f, at, end_offset - (uint32_t)at);
  if (f->err) return -1;
  const tiny_frame *const frames[2] = {&color->data, alpha ? &alpha->data : NULL};
  size_t size;
  *out = tiny_output_finish(f->d, f->n, frames, alpha && !shared_sample ? 2 : 1, &size);
  return (long)size;
}


static uint8_t *g_out;
#ifndef TP_EXACT_PALETTE_QINDEX
#define TP_EXACT_PALETTE_QINDEX 88
#endif
void tavif_free(void) { free(g_out); g_out = NULL; }

#ifdef TINY_THREE_PRICE
// Colour coordinates belong to the whole image. Flat maps are coded as palettes, one index map for the first plane and
// one for the other two: count the neighbours each map would tell apart as G|BR and as Y|UV. RGB wins clearly where
// two common colours share green or both others (yellow and orange differ in green alone). Images with more colours than
// this leave after a few rows.
struct ImageColours { unsigned count; bool gbr; };
static TINY_WASM_SIZE ImageColours image_colours(const tiny_source *source) {
  enum { MOST = 64 };
  struct Colour { uint32_t rgb; uint8_t luma; uint16_t chroma; } colours[MOST];
  unsigned count = 0, gbr = 0, ycc = 0;
  const auto find = [&](const uint8_t *p) TINY_WASM_SIZE -> unsigned {
    const int r = p[0], g = p[1], b = p[2];
    const uint32_t rgb = uint32_t(r << 16 | g << 8 | b);
    unsigned j = 0;
    while (j < count && colours[j].rgb != rgb) ++j;
    if (j == count && count < MOST) {   // as the frame reader converts them
      const int y = (19595 * r + 38470 * g + 7471 * b + 32768) >> 16;
      const int u = (-11059 * r - 21709 * g + 32768 * b + 32768) >> 16, v = (32768 * r - 27439 * g - 5329 * b + 32768) >> 16;
      colours[count++] = {rgb, uint8_t(y), uint16_t((u + 128) << 8 | ((v + 128) & 255))};
    }
    return j;
  };
  bool few = true;
  tuning::visit_blocks(source, [&](const uint8_t *pixel, int stride, int x, int y, int w, int h) TINY_WASM_SIZE {
    for (int r = 0; r < h; ++r, pixel += stride) for (int c = 0; c < w; ++c) {
      const uint32_t *const p = (const uint32_t *)pixel + c;
      const uint32_t *const near[2] = {x + c ? p - 1 : p, y + r ? p - stride / 4 : p};
      if (*p == *near[0] && *p == *near[1]) continue;
      for (const uint32_t *q : near) {
        if (*q == *p || !(*q >> 24) || !(*p >> 24)) continue;
        const unsigned here = find((const uint8_t *)p), there = find((const uint8_t *)q);
        if (here == MOST || there == MOST) return few = false;
        const Colour &a = colours[here], &b = colours[there];
        const uint32_t change = a.rgb ^ b.rgb;
        gbr += ((change & 0xff00) != 0) + ((change & 0xff00ff) != 0);
        ycc += (a.luma != b.luma) + (a.chroma != b.chroma);
      }
    }
    return true;
  });
  return {few ? count : MOST + 1, few && gbr * 16 < ycc * 15};
}
#else
static TINY_WASM_SIZE bool small_visible_palette(const tiny_source *source) {
  uint32_t colors[5];
  unsigned count = 0;
  bool small = true;
  tuning::visit_blocks(source, [&](const uint8_t *pixel, int stride, int, int, int w, int h) TINY_WASM_SIZE {
    for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) {
      const uint8_t *rgba = pixel + y * stride + 4 * x;
      if (!rgba[3]) continue;
      const uint32_t color = (uint32_t(rgba[0]) << 16) | (uint32_t(rgba[1]) << 8) | rgba[2];
      unsigned j = 0;
      while (j < count && colors[j] != color) ++j;
      if (j < count) continue;
      if (count == sizeof colors / sizeof colors[0]) return small = false;
      colors[count++] = color;
    }
    return true;
  });
  return small;
}

static int filter_luma(const uint8_t *pixel) {
  return (77 * pixel[0] + 150 * pixel[1] + 29 * pixel[2] + 128) >> 8;
}

static TINY_WASM_SIZE int color_deblock_adjustment(const tiny_source *source) {
  int64_t visible = 0, strong_edges = 0, aligned_edges = 0;
  tuning::visit_blocks(source, [&](const uint8_t *block, int stride, int, int, int w, int h) TINY_WASM_SIZE {
  for (int y = 1; y < h; y += 4) for (int x = 1; x < w; x += 4) {
    const uint8_t *pixel = block + y * stride + 4 * x;
    const uint8_t *left = pixel - 4, *top = pixel - stride;
    if (!pixel[3] || !left[3] || !top[3]) continue;
    const int light = filter_luma(pixel);
    const int dx = abs(light - filter_luma(left));
    const int dy = abs(light - filter_luma(top));
    strong_edges += dx >= 28 || dy >= 28;
    aligned_edges += (dx == 0 && dy > 4) || (dy == 0 && dx > 4);
    ++visible;
  }
  return true;
  });
  if (!visible) return 0;

  // Raise the level on hard edges, and lower it when the edge follows one axis.
  // All ratios share this denominator. Round the signed level to even.
  int64_t edge_mix = 100 * strong_edges - 4 * visible;
  if (edge_mix < 0) edge_mix = 0;
  if (edge_mix > 26 * visible) edge_mix = 26 * visible;
  int64_t aligned = 85 * (100 * aligned_edges - 6 * visible);
  if (aligned < 0) aligned = 0;
  if (aligned > 700 * visible) aligned = 700 * visible;
  const int64_t denominator = 2600 * visible;
  int64_t offset = 3 * denominator + 600 * edge_mix - 17 * aligned;
  if (offset < 0) offset = 0;
  const int level = int(offset / denominator) - 6;
  const int64_t remainder = offset % denominator;
  return level + (2 * remainder > denominator ||
                  (2 * remainder == denominator && level % 2 != 0));
}
#endif

// One AV1 tile holds at most 4096 pixels across and 4096x2304 in all; AV1 frames are at most 65536 high.
TINY_WASM_SIZE int tavif_size_supported(int w, int h) {
  return w >= 1 && h >= 1 && w <= 4096 && h <= 65536 && ((w + 63) / 64) * ((h + 63) / 64) <= 2304;
}

// RGBA -> AVIF. Returns size, < 0 on error.
static TINY_WASM_SIZE long encode(const tiny_source *source, tiny_quality quality, tiny_quality alpha_quality,
                   uint8_t **out, const double *speed, int lossless_color) {
#ifdef TINY_WIDE_LOSSLESS
  const int depth = lossless_color > TINY_LOSSLESS_GBR8 ? 10 : 8;
#else
  const int depth = 8;
  (void)lossless_color;
#endif
  tavif_free();
  if (!source || !source->read) return -1;
  if (!tavif_size_supported(source->width, source->height)) return TAVIF_BAD_SIZE;
  const int w = source->width, h = source->height;
  const Opacity opacity = measure_opacity(source);
  const bool opaque = opacity.opaque, fill_hidden = opacity.hidden && tiny_lossy(quality);
  int cmono, matrix;
  buf f = {0};
  av1_payload color = {0}, alpha = {0};
#ifdef TINY_THREE_PRICE
  const tiny_quality aq = alpha_quality;
#else
  const int aq = alpha_quality < 0 ? 0 : alpha_quality > 100 ? 100 : alpha_quality;
#endif
  int color_filter_adjustment = 0;
  // A tiny visible palette can be coded exactly without lossy mode search.
#ifdef TINY_THREE_PRICE
  const ImageColours colours = tiny_lossy(quality) ? image_colours(source) : ImageColours{};
  tiny_quality color_quality = quality;
  if (!opaque && tiny_qindex(quality) <= TP_EXACT_PALETTE_QINDEX && colours.count <= 5) color_quality.lossless = 1;
  tiny_lossy_gbr(colours.gbr);
#else
  const int color_quality = !opaque && quality >= 65 &&
      small_visible_palette(source) ? 100 : quality;
#endif
  double alpha_work = 0;
  bool alpha_done = false;
  tiny_output_mode mode = tiny_exact(quality) ? TINY_OUTPUT_LOSSLESS : TINY_OUTPUT_LOSSY;
#ifdef TINY_WIDE_LOSSLESS
  if (lossless_color == TINY_LOSSLESS_GBR10) mode = TINY_OUTPUT_LOSSLESS_GBR10;
#endif
  if (!tiny_output_begin(tiny_output_limit(w, h, mode, opaque))) return TAVIF_OVER_LIMIT;
#ifdef TINY_THREE_PRICE
  tiny_tp_plan(source, opaque, fill_hidden, color_quality, aq, speed);
#endif
  if (!opaque && tiny_lossy(color_quality) && tiny_exact_100(aq) && tiny_share_alpha_budget(*speed)) {
    // Price the auxiliary frame's actual work before allocating color search.
    const long size = tiny_encode_alpha(source, aq, &alpha.data, speed, &alpha_work);
    if (size <= 0) { tiny_output_abort(); return size; }
    alpha_done = true;
  }
#ifndef TINY_THREE_PRICE   // there the filters follow from the quality alone
  if (quality >= 54 && quality <= 66)
    color_filter_adjustment = color_deblock_adjustment(source);
  else if (quality >= 76 && quality <= 86 && fill_hidden)
    color_filter_adjustment = 3;
#else
  tiny_tp_hidden_tail(tiny_exact_100(aq) && tiny_lossy(color_quality) && fill_hidden ? opacity.hidden_tail : 0);
#endif
  long n =
#ifdef TINY_WIDE_LOSSLESS
      depth == 10 ? tiny_encode_wide_lossless(source, 0, lossless_color, &color.data, speed) :
#endif
      tiny_encode_rgba_search(source, !opaque && (tiny_exact(color_quality) || alpha_work > 0), fill_hidden, color_quality,
                              &color.data, speed, color_filter_adjustment, alpha_work);
  if (n <= 0) { tiny_output_abort(); return n; }
  cmono = tiny_mono();
  color.profile = cmono ? 0 : 1; color.level = tiny_level(w, h); color.tier = 0;
  if (!opaque) {
    if (!alpha_done) {
#ifdef TINY_WIDE_LOSSLESS
      if (depth == 10) n = tiny_encode_wide_lossless(source, 1, lossless_color, &alpha.data, speed);
      else
#endif
        n = tiny_encode_alpha(source, aq, &alpha.data, speed, NULL);
      if (n <= 0) { tiny_output_abort(); return n; }
    }
    alpha.profile = 0; alpha.level = color.level; alpha.tier = 0;
  }
  color.depth = alpha.depth = depth;
  matrix = tiny_ident() ? 0 : 6;
#ifdef TINY_WIDE_LOSSLESS
  if (depth == 10) matrix = lossless_color == TINY_LOSSLESS_GBR10 ? 0 : 16;
#endif
  const long result = write_avif(&f, &g_out, w, h, &color, opaque ? NULL : &alpha, matrix, 0, cmono, tiny_exact_100(quality));
  if (result < 0) tiny_output_abort();
  *out = g_out;
  return result;
}

long tavif_encode_source(const tiny_source *source, tiny_quality quality, tiny_quality alpha_quality, uint8_t **out, double speed) {
#ifdef TINY_WIDE_LOSSLESS
  if (tiny_exact_100(quality)) return tavif_encode_lossless_source(source, out, speed, TINY_LOSSLESS_AUTO);
#endif
  return encode(source, quality, tiny_exact_100(quality) ? quality : alpha_quality, out, &speed, 0);
}
long tavif_encode_tuned(const uint8_t *rgba, int w, int h, tiny_quality quality, tiny_quality alpha_quality,
                       uint8_t **out, double speed) {
  if (!rgba) return -1;
  BufferSource buffer(rgba, w, h);
  return tavif_encode_source(&buffer.source, quality, alpha_quality, out, speed);
}

#ifdef TINY_WIDE_LOSSLESS
TINY_WASM_SIZE long tavif_encode_lossless_source(const tiny_source *source, uint8_t **out, double speed, int color) {
  if (!source || !source->read || !(speed >= 0 && speed <= 1) || color < TINY_LOSSLESS_AUTO || color > TINY_LOSSLESS_GBR10)
    return -1;
  if (!tavif_size_supported(source->width, source->height)) return TAVIF_BAD_SIZE;
  if (color == TINY_LOSSLESS_AUTO) color = tiny_choose_lossless_color(source);
  tiny_enable_lossless_search(1);
#ifdef TINY_THREE_PRICE
  constexpr tiny_quality exact = {0, 1};
#else
  constexpr tiny_quality exact = 100;
#endif
  const long result = encode(source, exact, exact, out, &speed, color);
  tiny_enable_lossless_search(0);
  return result;
}
long tavif_encode_lossless(const uint8_t *rgba, int w, int h, uint8_t **out, double speed, int color) {
  if (!rgba) return -1;
  BufferSource buffer(rgba, w, h);
  return tavif_encode_lossless_source(&buffer.source, out, speed, color);
}
#endif
