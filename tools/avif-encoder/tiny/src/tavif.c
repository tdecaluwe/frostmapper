// Single-purpose AVIF still-image encoder for 256x256 map tiles: the hand-written AV1 intra encoder
// (av1.c) produces the payloads, the HEIF/AVIF container is written here (ISO/IEC 23008-12, AVIF v1.1).
// SPDX-License-Identifier: BSD-2-Clause
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "av1.h"
#ifdef TINY_CPP_TUNING
#include "tune.hpp"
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


typedef struct { buf data; int profile, level, tier; } av1_payload;

// Fill hidden pixels from the last visible pixel in their row (or the
// first one for a leading run), then fill empty rows from the closest row.
// In the tuned build return the number of trailing superblocks outside
// the footprint of every visible pixel.
static unsigned fill_transparent(uint8_t *dst, const uint8_t *rgba, int w, int h) {
  uint8_t row_ok[256] = {0};
  unsigned needed = 0;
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
#ifdef TINY_CPP_TUNING
    // The final visible sample in each row also bounds the reach of
    // deblocking and CDEF. Reserve 16 pixels for both filters, including
    // the 8x8 direction decision. Keep every superblock up to that point
    // in raster order so references and entropy contexts stay unchanged.
    const int edge = (int)((last - src) / 4);
    const int right = edge + 16 < w ? edge + 16 : w - 1;
    const int bottom = y + 16 < h ? y + 16 : h - 1;
    const unsigned count = (bottom / 64) * (w / 64) + right / 64 + 1;
    if (count > needed) needed = count;
#endif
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

static void write_av1c(buf *b, const av1_payload *a, int mono, int subsample) {
  size_t at = box(b, "av1C");
  u8(b, 0x81); // marker + version 1
  u8(b, (a->profile << 5) | a->level);
  // tier, high_bitdepth, twelve_bit, monochrome, subsampling_x, subsampling_y, chroma_sample_position(2)
  int ss = mono ? 1 : subsample;
  u8(b, (a->tier << 7) | (mono << 4) | (ss << 3) | (ss << 2));
  u8(b, 0); // no initial_presentation_delay
  // configOBUs left empty, as libavif does: the sequence header is in the item data.
  end(b, at);
}

static void write_ispe(buf *b, int w, int h) {
  size_t at = fullbox(b, "ispe", 0, 0); u32(b, w); u32(b, h); end(b, at);
}
static void write_pixi(buf *b, int channels) {
  size_t at = fullbox(b, "pixi", 0, 0); u8(b, channels);
  for (int i = 0; i < channels; i++) u8(b, 8);
  end(b, at);
}

static long write_avif(buf *f, int w, int h, const av1_payload *color, const av1_payload *alpha,
                       int matrix, int subsample, int cmono) {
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
  // 1 ispe, 2 pixi(3), 3 av1C(color), 4 colr, [5 pixi(1), 6 av1C(alpha), 7 auxC]
  write_ispe(f, w, h);
  write_pixi(f, cmono ? 1 : 3);
  write_av1c(f, color, cmono, subsample);
  at = box(f, "colr"); cc(f, "nclx");
  u16(f, 1); u16(f, 13); u16(f, cmono ? 2 : matrix); u8(f, 0x80);
  end(f, at);
  if (alpha) {
    write_pixi(f, 1);
    write_av1c(f, alpha, 1, 1);
    at = fullbox(f, "auxC", 0, 0);
    static const char urn[] = "urn:mpeg:mpegB:cicp:systems:auxiliary:alpha";
    put(f, urn, sizeof urn); // including NUL
    end(f, at);
  }
  end(f, ipco);
  at = fullbox(f, "ipma", 0, 0);
  u32(f, items);
  u16(f, 1); u8(f, 4); u8(f, 1); u8(f, 2); u8(f, 0x80 | 3); u8(f, 4);
  if (alpha) { u16(f, 2); u8(f, 4); u8(f, 1); u8(f, 5); u8(f, 0x80 | 6); u8(f, 7); }
  end(f, at);
  end(f, iprp);
  end(f, meta);

  at = box(f, "mdat");
  for (int i = 0; i < items; i++) {
    const av1_payload *a = i ? alpha : color;
    patch32(f, offsets[i], (uint32_t)f->n);
    put(f, a->data.d, a->data.n);
  }
  end(f, at);
  return f->err ? -1 : (long)f->n;
}


static uint8_t *g_out;
void tavif_free(void) { free(g_out); g_out = NULL; }

#ifdef TINY_CPP_TUNING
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
                         uint8_t **out, const tiny_settings *settings, const double *speed,
                         double *work) {
  uint8_t *plane = tiny_plane(0);
  for (size_t i = 0; i < pixels; ++i) plane[i] = rgba[4 * i + 3];
#ifdef TINY_CPP_TUNING
  if (speed) return tiny_encode_search(1, quality, out, speed, work);
#else
  (void)speed;
  (void)work;
#endif
  return tiny_encode_settings(1, quality, out, settings);
}

// RGBA 256x256 -> AVIF. quality 0..100 (libavif scale); alpha_quality 100 = lossless alpha (default), lower = lossy alpha
// on the same scale. Returns size, < 0 on error.
static long encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                   uint8_t **out, const tiny_settings *settings, const double *speed) {
#ifndef TINY_CPP_TUNING
  (void)speed;
#endif
  tavif_free();
  if (w != 256 || h != 256 || !rgba) return -1;
  size_t np = (size_t)w * h;
  size_t first_alpha = 0;
  while (first_alpha < np && rgba[4 * first_alpha + 3] == 255) ++first_alpha;
  const int opaque = first_alpha == np;
  uint8_t *rgba2 = NULL;
  unsigned hidden_tail = 0;
  for (size_t i = first_alpha; i < np; ++i) {
    if (rgba[4 * i + 3]) continue;
    rgba2 = (uint8_t *)malloc(np * 4);
    if (!rgba2) return -1;
    hidden_tail = fill_transparent(rgba2, rgba, w, h);
#ifndef TINY_CPP_TUNING
    (void)hidden_tail;
#endif
    break;
  }
  long result = -1;
  int cmono;
  buf f = {0};
  av1_payload color = {0}, alpha = {0};
  uint8_t *obus = NULL;
  const uint8_t *color_pixels = rgba2 ? rgba2 : rgba;
  const int aq = alpha_quality < 0 ? 0 : alpha_quality > 100 ? 100 : alpha_quality;
#ifdef TINY_CPP_TUNING
  int color_filter_adjustment = 0;
  // A tiny visible palette can be coded exactly without lossy mode search.
  const int color_quality = speed && !opaque && quality >= 65 &&
      small_visible_palette(rgba, np) ? 100 : quality;
  double alpha_work = 0;
  if (speed && !opaque && color_quality < 100 && aq == 100 && tiny_share_alpha_budget(*speed)) {
    // Price the auxiliary frame's actual work before allocating color search.
    const long size = encode_alpha(rgba, np, aq, &obus, settings, speed, &alpha_work);
    if (size <= 0) { free(rgba2); return -1; }
    alpha.data.d = obus;
    alpha.data.n = size;
  }
  if (speed) {
    if (quality >= 54 && quality <= 66)
      color_filter_adjustment = color_deblock_adjustment(rgba, w, h);
    else if (quality >= 76 && quality <= 86 && rgba2)
      color_filter_adjustment = 3;
  }
#endif
  // Lossy alpha may make originally transparent pixels visible.
  long n =
#ifdef TINY_CPP_TUNING
      speed ? tiny_encode_rgba_search(color_pixels, color_quality, &obus, speed, color_filter_adjustment, alpha_work,
                                     !opaque ? rgba : NULL, aq == 100 && color_quality < 100 ? hidden_tail : 0) :
#endif
      tiny_encode_rgba_settings(color_pixels, quality, &obus, settings);
  free(rgba2);
  if (n <= 0) goto done;
  color.data.d = obus; color.data.n = n;
  cmono = tiny_mono();
  color.profile = cmono ? 0 : 1; color.level = 0; color.tier = 0;
  if (!opaque) {
    if (!alpha.data.d) {
      n = encode_alpha(rgba, np, aq, &obus, settings, speed, NULL);
      if (n <= 0) goto done;
      alpha.data.d = obus;
      alpha.data.n = n;
    }
    alpha.profile = 0; alpha.level = 0; alpha.tier = 0;
  }
  result = write_avif(&f, w, h, &color, opaque ? NULL : &alpha, tiny_ident() ? 0 : 6, 0, cmono);   // 0: identity (lossless)
  if (result < 0) { free(f.d); goto done; }
  g_out = f.d; *out = g_out;
done:
  free(color.data.d); free(alpha.data.d);
  return result;
}

long tavif_encode(const uint8_t *rgba, int w, int h, int quality, int alpha_quality, uint8_t **out) {
  return encode(rgba, w, h, quality, alpha_quality, out, NULL, NULL);
}

#ifdef TINY_CPP_TUNING
long tavif_encode_with_tune(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                            uint8_t **out, const tiny_tune &tune) {
  const auto settings = tiny_resolve_settings(tune);
  return encode(rgba, w, h, quality, alpha_quality, out, &settings, NULL);
}

long tavif_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                       uint8_t **out, double speed) {
  return encode(rgba, w, h, quality, alpha_quality, out, NULL, &speed);
}
#endif
