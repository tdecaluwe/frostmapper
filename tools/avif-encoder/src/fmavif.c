// Single-purpose AVIF still-image encoder for map tiles.
// libaom (all-intra) produces the AV1 payloads; the HEIF/AVIF container is
// written here directly (ftyp + meta + mdat), following ISO/IEC 23008-12 and
// the AV1 Image File Format (AVIF) v1.1 spec.
// SPDX-License-Identifier: BSD-2-Clause
#include "fmavif.h"

#include <stdlib.h>
#ifdef FMAVIF_DEBUG_Y4M
#include <stdio.h>
#endif
#include <string.h>

#include "aom/aom_encoder.h"
#include "aom/aomcx.h"
#ifdef FMAVIF_LOG
#include <stdio.h>
#define FMLOG(...) (fprintf(stderr, __VA_ARGS__), fputc(10, stderr))
#else
#define FMLOG(...) ((void)0)
#endif

void fmavif_default_params(fmavif_params *p) {
  memset(p, 0, sizeof *p);
  p->quality = 75;
  p->alpha_quality = 100;
  p->speed = 7;
  p->matrix = FMAVIF_MATRIX_BT601;
  p->subsample = 0;
  p->tune_screen = 1;
  p->intrabc = 0;
  p->palette = -1;
  p->sharpness = 0;
  p->deltaq_mode = -1;
  p->chroma_deltaq = -1;
  p->aq_mode = -1;
  p->tune = 0; // AOM_TUNE_PSNR: lower line error than libavif's SSIM default at equal bytes
  p->cdef = 1;  // less ringing at equal bytes (all-intra mode switches it off by default)
  p->nctl = 0;
  p->keep_ratio = 0;
}

// ---------------------------------------------------------------- buffers
typedef struct { uint8_t *d; size_t n, cap; int err; } buf;

static void put(buf *b, const void *src, size_t n) {
  if (b->err) return;
  if (b->n + n > b->cap) {
    size_t cap = b->cap ? b->cap * 2 : 4096;
    while (cap < b->n + n) cap *= 2;
    uint8_t *d = realloc(b->d, cap);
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

// ---------------------------------------------------------------- AV1 OBUs
static size_t leb128(const uint8_t *p, size_t n, uint64_t *v) {
  *v = 0;
  for (size_t i = 0; i < 8 && i < n; i++) {
    *v |= (uint64_t)(p[i] & 0x7f) << (7 * i);
    if (!(p[i] & 0x80)) return i + 1;
  }
  return 0;
}

typedef struct {
  buf data;          // temporal unit without temporal delimiters
  const uint8_t *seq; size_t seq_n; // sequence header OBU (inside data)
  int profile, level, tier;
} av1_payload;

// Copies the temporal unit, dropping OBU_TEMPORAL_DELIMITER and padding
// (AVIF: item data is an AV1 sample; samples should not contain them), and
// locates the sequence header for av1C.
static int collect_obus(av1_payload *out, const uint8_t *p, size_t n) {
  size_t off = 0;
  size_t seq_off = (size_t)-1, seq_len = 0;
  while (off < n) {
    uint8_t h = p[off];
    int type = (h >> 3) & 15, ext = (h >> 2) & 1, has_size = (h >> 1) & 1;
    if (!has_size) return -1;
    uint64_t sz; size_t lb = leb128(p + off + 1 + ext, n - off - 1 - ext, &sz);
    if (!lb) return -1;
    size_t total = 1 + ext + lb + (size_t)sz;
    if (off + total > n) return -1;
    if (type != 2 /*TD*/ && type != 15 /*padding*/) {
      if (type == 1) { seq_off = out->data.n; seq_len = total; }
      put(&out->data, p + off, total);
    }
    off += total;
  }
  if (out->data.err || seq_off == (size_t)-1) return -1;
  // Parse seq_profile, still_picture, reduced_still_picture_header, level.
  const uint8_t *s = out->data.d + seq_off;
  int ext = (s[0] >> 2) & 1;
  uint64_t sz; size_t lb = leb128(s + 1 + ext, seq_len - 1 - ext, &sz);
  const uint8_t *q = s + 1 + ext + lb;
  out->profile = q[0] >> 5;
  int reduced = (q[0] >> 3) & 1;
  if (!reduced) return -1; // we always ask libaom for a still picture
  out->level = ((q[0] & 7) << 2) | (q[1] >> 6);
  out->tier = 0;
  out->seq = s; out->seq_n = seq_len;
  return 0;
}

// ---------------------------------------------------------------- encoding
static uint8_t *g_out;

static int encode_plane_set(aom_image_t *img, int w, int h, int mono, int subsample,
                            int quantizer, int lossless, const fmavif_params *p,
                            int matrix, av1_payload *res) {
  aom_codec_iface_t *iface = aom_codec_av1_cx();
  aom_codec_enc_cfg_t cfg;
  if (aom_codec_enc_config_default(iface, &cfg, AOM_USAGE_ALL_INTRA)) { FMLOG("enc_config_default failed"); return -1; }
  cfg.g_w = w; cfg.g_h = h;
  cfg.g_bit_depth = AOM_BITS_8; cfg.g_input_bit_depth = 8;
  cfg.g_profile = (!mono && !subsample) ? 1 : 0;
  cfg.g_threads = 1;
  cfg.g_limit = 1;           // still_picture + reduced_still_picture_header
  cfg.g_lag_in_frames = 0;
  cfg.kf_mode = AOM_KF_DISABLED;
  cfg.kf_max_dist = 0;
  cfg.monochrome = mono;
  cfg.rc_end_usage = AOM_Q;
  cfg.rc_min_quantizer = 0;
  cfg.rc_max_quantizer = 63;
  aom_codec_ctx_t ctx;
  if (aom_codec_enc_init(&ctx, iface, &cfg, 0)) { FMLOG("enc_init failed: %s", aom_codec_error_detail(&ctx)); return -1; }
#define CTL(id, v) do { if (aom_codec_control(&ctx, id, v)) { FMLOG("control " #id " failed: %s", aom_codec_error_detail(&ctx)); goto fail; } } while (0)
  CTL(AOME_SET_CQ_LEVEL, quantizer);
  if (lossless) CTL(AV1E_SET_LOSSLESS, 1);
  CTL(AOME_SET_CPUUSED, p->speed);
  CTL(AV1E_SET_SKIP_POSTPROC_FILTERING, 1);
  if (mono) {
    CTL(AV1E_SET_COLOR_RANGE, AOM_CR_FULL_RANGE);
  } else {
    CTL(AV1E_SET_COLOR_PRIMARIES, AOM_CICP_CP_BT_709);
    CTL(AV1E_SET_TRANSFER_CHARACTERISTICS, AOM_CICP_TC_SRGB);
    CTL(AV1E_SET_MATRIX_COEFFICIENTS, matrix);
    CTL(AV1E_SET_COLOR_RANGE, AOM_CR_FULL_RANGE);
  }
  if (p->tune_screen && !mono) {
    CTL(AV1E_SET_TUNE_CONTENT, AOM_CONTENT_SCREEN);
    CTL(AV1E_SET_ENABLE_INTRABC, p->intrabc);
  }
  if (!mono) {
    if (p->palette >= 0) CTL(AV1E_SET_ENABLE_PALETTE, p->palette);
    if (p->sharpness) CTL(AOME_SET_SHARPNESS, p->sharpness);
    if (p->deltaq_mode >= 0) CTL(AV1E_SET_DELTAQ_MODE, p->deltaq_mode);
    if (p->chroma_deltaq >= 0) CTL(AV1E_SET_ENABLE_CHROMA_DELTAQ, p->chroma_deltaq);
    if (p->aq_mode >= 0) CTL(AV1E_SET_AQ_MODE, p->aq_mode);
    if (p->tune >= 0) CTL(AOME_SET_TUNING, p->tune);
    if (p->cdef >= 0) CTL(AV1E_SET_ENABLE_CDEF, p->cdef);
  }
#undef CTL
  for (int i = 0; i + 1 < p->nctl; i += 2) aom_codec_control(&ctx, p->ctl[i], p->ctl[i + 1]);
  if (aom_codec_encode(&ctx, img, 0, 1, AOM_EFLAG_FORCE_KF)) { FMLOG("encode failed: %s", aom_codec_error_detail(&ctx)); goto fail; }
  // Flush.
  int got = 0;
  for (int pass = 0; pass < 2; pass++) {
    if (pass && aom_codec_encode(&ctx, NULL, 0, 1, 0)) goto fail;
    aom_codec_iter_t it = NULL;
    const aom_codec_cx_pkt_t *pkt;
    while ((pkt = aom_codec_get_cx_data(&ctx, &it))) {
      if (pkt->kind == AOM_CODEC_CX_FRAME_PKT) {
        if (collect_obus(res, pkt->data.frame.buf, pkt->data.frame.sz)) goto fail;
        got = 1;
      }
    }
    if (got) break;
  }
  aom_codec_destroy(&ctx);
  return got ? 0 : -1;
fail:
  aom_codec_destroy(&ctx);
  return -1;
}

static int quality_to_quantizer(int q) {
  if (q < 0) q = 0;
  if (q > 100) q = 100;
  return ((100 - q) * 63 + 50) / 100; // libavif's mapping
}

static inline uint8_t clamp8(int v) { return v < 0 ? 0 : v > 255 ? 255 : (uint8_t)v; }

// Gives fully transparent pixels the colour of the nearest visible pixel in
// their row (else the nearest filled row), so the hidden area codes almost
// for free and does not ring into visible edge pixels.
static void fill_transparent(uint8_t *rgb, const uint8_t *rgba, int w, int h) {
  int *row_ok = calloc(h, sizeof *row_ok);
  for (int y = 0; y < h; y++) {
    const uint8_t *s = rgba + 4 * w * y;
    uint8_t *d = rgb + 3 * w * y;
    int first = -1;
    for (int x = 0; x < w; x++) if (s[4 * x + 3]) { first = x; break; }
    if (first < 0) continue;
    row_ok[y] = 1;
    const uint8_t *last = s + 4 * first;
    for (int x = 0; x < w; x++) {
      if (s[4 * x + 3]) last = s + 4 * x;
      d[3 * x] = last[0]; d[3 * x + 1] = last[1]; d[3 * x + 2] = last[2];
    }
  }
  int any = 0;
  for (int y = 0; y < h; y++) any |= row_ok[y];
  for (int y = 0; y < h; y++) {
    if (row_ok[y]) continue;
    int src = -1;
    for (int k = 1; k < h && src < 0; k++) {
      if (y - k >= 0 && row_ok[y - k]) src = y - k;
      else if (y + k < h && row_ok[y + k]) src = y + k;
    }
    if (src >= 0 && any) memcpy(rgb + 3 * w * y, rgb + 3 * w * src, 3 * w);
    else memset(rgb + 3 * w * y, 255, 3 * w);
  }
  free(row_ok);
}

// Full-range RGB -> Y'CbCr (BT.601/709) or identity (GBR), 8-bit, 4:4:4 or 4:2:0.
static void rgb_to_planes(aom_image_t *img, const uint8_t *rgb, int w, int h, int matrix, int subsample) {
  double kr = 0.299, kb = 0.114;
  if (matrix == FMAVIF_MATRIX_BT709) { kr = 0.2126; kb = 0.0722; }
  double kg = 1 - kr - kb;
  // Fixed point (16 bits) to stay bit-exact across native and wasm.
  const int R = (int)(kr * 65536 + 0.5), B = (int)(kb * 65536 + 0.5), G = 65536 - R - B;
  const int cbS = (int)(65536 / (2 * (1 - kb)) + 0.5), crS = (int)(65536 / (2 * (1 - kr)) + 0.5);
  (void)kg;
  uint8_t *Y = img->planes[0], *U = img->planes[1], *V = img->planes[2];
  int sy = img->stride[0], su = img->stride[1], sv = img->stride[2];
  if (matrix == FMAVIF_MATRIX_IDENTITY) {
    for (int y = 0; y < h; y++)
      for (int x = 0; x < w; x++) {
        const uint8_t *s = rgb + 3 * (w * y + x);
        Y[sy * y + x] = s[1]; U[su * y + x] = s[2]; V[sv * y + x] = s[0];
      }
    return;
  }
  // Luma.
  int *yv = malloc(sizeof(int) * w * h);
  for (int y = 0; y < h; y++)
    for (int x = 0; x < w; x++) {
      const uint8_t *s = rgb + 3 * (w * y + x);
      int l = R * s[0] + G * s[1] + B * s[2]; // 16.16
      yv[w * y + x] = l;
      Y[sy * y + x] = clamp8((l + 32768) >> 16);
    }
  if (!subsample) {
    for (int y = 0; y < h; y++)
      for (int x = 0; x < w; x++) {
        const uint8_t *s = rgb + 3 * (w * y + x);
        int l = yv[w * y + x];
        long long cb = ((long long)((s[2] << 16) - l) * cbS) >> 16;
        long long cr = ((long long)((s[0] << 16) - l) * crS) >> 16;
        U[su * y + x] = clamp8((int)((cb + (128 << 16) + 32768) >> 16));
        V[sv * y + x] = clamp8((int)((cr + (128 << 16) + 32768) >> 16));
      }
  } else {
    for (int y = 0; y < (h + 1) / 2; y++)
      for (int x = 0; x < (w + 1) / 2; x++) {
        long long cb = 0, cr = 0; int n = 0;
        for (int dy = 0; dy < 2; dy++)
          for (int dx = 0; dx < 2; dx++) {
            int xx = 2 * x + dx, yy = 2 * y + dy;
            if (xx >= w || yy >= h) continue;
            const uint8_t *s = rgb + 3 * (w * yy + xx);
            int l = yv[w * yy + xx];
            cb += ((long long)((s[2] << 16) - l) * cbS) >> 16;
            cr += ((long long)((s[0] << 16) - l) * crS) >> 16;
            n++;
          }
        U[su * y + x] = clamp8((int)((cb / n + (128 << 16) + 32768) >> 16));
        V[sv * y + x] = clamp8((int)((cr / n + (128 << 16) + 32768) >> 16));
      }
  }
  free(yv);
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
                       int matrix, int subsample) {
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
  write_pixi(f, 3);
  write_av1c(f, color, 0, subsample);
  at = box(f, "colr"); cc(f, "nclx");
  u16(f, 1); u16(f, 13); u16(f, matrix); u8(f, 0x80);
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

void fmavif_free(void) { free(g_out); g_out = NULL; }

long fmavif_encode(const uint8_t *rgba, int w, int h, const fmavif_params *p,
                   long original_bytes, uint8_t **out) {
  fmavif_free();
  if (w <= 0 || h <= 0 || !rgba) return -1;
  int subsample = p->subsample ? 1 : 0;
  int matrix = p->matrix;
  if (matrix == FMAVIF_MATRIX_IDENTITY) subsample = 0;
  size_t np = (size_t)w * h;
  int opaque = 1;
  for (size_t i = 0; i < np; i++) if (rgba[4 * i + 3] != 255) { opaque = 0; break; }

  uint8_t *rgb = malloc(np * 3);
  if (!rgb) return -1;
  if (opaque) {
    for (size_t i = 0; i < np; i++) memcpy(rgb + 3 * i, rgba + 4 * i, 3);
  } else {
    fill_transparent(rgb, rgba, w, h);
    for (size_t i = 0; i < np; i++) if (rgba[4 * i + 3]) memcpy(rgb + 3 * i, rgba + 4 * i, 3);
  }

  long result = -1;
  av1_payload color = {0}, alpha = {0};
  aom_image_t img;
  if (!aom_img_alloc(&img, subsample ? AOM_IMG_FMT_I420 : AOM_IMG_FMT_I444, w, h, 16)) goto done;
  img.range = AOM_CR_FULL_RANGE;
  img.mc = matrix; img.cp = AOM_CICP_CP_BT_709; img.tc = AOM_CICP_TC_SRGB;
  img.monochrome = 0;
  rgb_to_planes(&img, rgb, w, h, matrix, subsample);
#ifdef FMAVIF_DEBUG_Y4M
  { // Native debugging aid: dump the coded planes for comparison with avifenc.
    const char *path = getenv("FMAVIF_Y4M");
    FILE *y4m = path ? fopen(path, "wb") : NULL;
    if (y4m) {
      fprintf(y4m, "YUV4MPEG2 W%d H%d F25:1 Ip A0:0 C%s XCOLORRANGE=FULL\nFRAME\n", w, h, subsample ? "420jpeg" : "444");
      for (int pl = 0; pl < 3; pl++) {
        int pw = pl && subsample ? (w + 1) / 2 : w, ph = pl && subsample ? (h + 1) / 2 : h;
        for (int y = 0; y < ph; y++) fwrite(img.planes[pl] + img.stride[pl] * y, 1, pw, y4m);
      }
      fclose(y4m);
    }
  }
#endif
  int qc = quality_to_quantizer(p->quality);
  int r = encode_plane_set(&img, w, h, 0, subsample, qc, qc == 0 && p->quality >= 100, p, matrix, &color);
  aom_img_free(&img);
  if (r) goto done;

  if (!opaque) {
    aom_image_t a;
    if (!aom_img_alloc(&a, AOM_IMG_FMT_I420, w, h, 16)) goto done;
    a.range = AOM_CR_FULL_RANGE;
    a.monochrome = 1;
    for (int y = 0; y < h; y++)
      for (int x = 0; x < w; x++) a.planes[0][a.stride[0] * y + x] = rgba[4 * ((size_t)w * y + x) + 3];
    for (int y = 0; y < (h + 1) / 2; y++) {
      memset(a.planes[1] + a.stride[1] * y, 128, (w + 1) / 2);
      memset(a.planes[2] + a.stride[2] * y, 128, (w + 1) / 2);
    }
    int qa = quality_to_quantizer(p->alpha_quality);
    r = encode_plane_set(&a, w, h, 1, 1, qa, p->alpha_quality >= 100, p, 0, &alpha);
    aom_img_free(&a);
    if (r) goto done;
  }

  buf f = {0};
  result = write_avif(&f, w, h, &color, opaque ? NULL : &alpha, matrix, subsample);
  if (result < 0) { free(f.d); goto done; }
  if (p->keep_ratio > 0 && original_bytes > 0 && result * 100 > original_bytes * (long)p->keep_ratio) {
    free(f.d);
    result = 0;
    goto done;
  }
  g_out = f.d;
  *out = g_out;
done:
  free(rgb);
  free(color.data.d);
  free(alpha.data.d);
  return result;
}
