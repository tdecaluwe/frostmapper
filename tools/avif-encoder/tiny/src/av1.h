#ifndef TINY_AV1_H
#define TINY_AV1_H
#include <stddef.h>
#include <stdint.h>

#ifndef TINY_NO_WIDE_LOSSLESS
#define TINY_WIDE_LOSSLESS 1
#endif

#ifdef __cplusplus
extern "C" {
#endif
// Where the encoder gets its pixels. read() copies the rectangle (x, y, w, h), at most 66x66 pixels and always inside the
// image, as RGBA with straight alpha to `rgba`, whose rows are `stride` bytes apart. The encoder makes several passes
// over the image, each from top to bottom, so a rectangle can be asked for more than once and must stay the same.
typedef struct tiny_source {
  int width, height;
  void (*read)(void *context, int x, int y, int w, int h, uint8_t *rgba, int stride);
  void *context;
} tiny_source;
// How closely a frame follows its source.
#ifdef TINY_THREE_PRICE
// `db` is a price of error, not a target: the same number makes every image pay the same for a bit, in squared error over
// all stored samples; 2.5 dB more halve the error a bit has to save. Most images reach that PSNR, but it is no guarantee:
// of the test tiles nine in ten do, flat maps by far, while of dense text maps two in five miss it and of photos one in
// four, mostly by about 1 dB, noise by up to 5. Any number works, but 8-bit Y'CbCr itself is only 53 dB from the usual RGB
// photo: above 48 to 50 dB little is gained, and from 53 on the finest quantizer stays. It never turns into lossless,
// which is asked for with `lossless`.
#define TINY_DB_QUALITY 1   // for the benchmarks, which also build older sources
typedef struct tiny_quality { double db; int lossless; } tiny_quality;
#define tiny_exact(q) ((q).lossless)
#define tiny_lossy(q) (!(q).lossless)
#define tiny_exact_100 tiny_exact
#else
typedef int tiny_quality;   // 0 to 100, 100: lossless
#define tiny_exact(q) ((q) >= 100)
#define tiny_lossy(q) ((q) < 100)
#define tiny_exact_100(q) ((q) == 100)
#endif
int tiny_share_alpha_budget(double speed);
// The compressed frame stays in the encoder's output block (output.hpp).
struct tiny_frame;
long tiny_encode_alpha(const tiny_source *source, tiny_quality quality, struct tiny_frame *out, const double *speed, double *frame_work);
// fill_hidden: colours under fully transparent pixels may be replaced.
long tiny_encode_rgba_search(const tiny_source *source, int translucent, int fill_hidden, tiny_quality quality, struct tiny_frame *out,
                             const double *speed, int color_filter_adjustment, double alpha_work);
int tiny_level(int w, int h);   // seq_level_idx of a frame
int tiny_ident(void);                      // last colour encode used the identity matrix (lossless colour)
int tiny_mono(void);                       // last encode was monochrome (alpha frame, or grey colour frame with gmono=1)
void tiny_dump_recon(const char *path);
#if defined(TINY_DEV) || defined(TINY_RECON)
extern int tiny_recon_superblocks;         // tiny_recon() holds this many superblocks
extern int tiny_no_filters;                // checks: signal no in-loop filters; 2: CDEF alone
// The colour frame before CDEF, in whole 8x8 cells of rows of `stride` samples, and what CDEF was told: per superblock the index
// of its strengths (luma, chroma; primary, secondary code), and per 4x4 cell of `stride` / 4 whether its block is skipped.
struct tiny_cdef_check { int stride, rows, damping; uint8_t strengths[4][4], *plane[3], *index, *skip; };
extern struct tiny_cdef_check tiny_cdef;
const uint8_t *tiny_recon(int alpha);      // the last lossy frame before the in-loop filters
#endif
void tiny_param(const char *name, double v);
void tiny_reset_search(void);
void tiny_grey_mono(int on);
// Three-price build, for the next encodes: effort 0 to 1 (one price for work) beside their speed (one amount of it), so work is
// bought when either would buy it, or `alone`, in place of it. Below 0: speed alone.
void tiny_effort(double effort, int alone);

// Three-price build, for the next encodes: chroma samples per 4x2 pixels, as the caller chooses; nothing is decided from the
// image. TINY_420 is the only one every AVIF decoder must read (AV1 profile 0). Applies to lossy colour: lossless colour (and
// translucent images of at most five colours from quality 65, which are coded without loss) stays 4:4:4, grey images code no chroma.
enum tiny_subsampling { TINY_444, TINY_422, TINY_420 };
void tiny_subsample(int mode);
int tiny_subsampled(void);                 // the last colour encode's mode

int *tiny_stats(void);
int tiny_stats_count(void);
const char *tiny_stats_names(void);
void tiny_stats_reset(void);
uint64_t *tiny_work(void);
int tiny_work_count(void);
const char *tiny_work_names(void);
void tiny_print_gains(void);

long tavif_encode_tuned(const uint8_t *rgba, int w, int h, tiny_quality quality, tiny_quality alpha_quality,
                       uint8_t **out, double speed);
// The frame is one AV1 tile: at most 4096 pixels wide, 65536 high and 2304 superblocks of 64x64 (4096x2304, 256x36864).
// Other sizes return TAVIF_BAD_SIZE. An encode that would need more than its memory limit returns TAVIF_OVER_LIMIT.
enum { TAVIF_BAD_SIZE = -2, TAVIF_OVER_LIMIT = -3 };
// Memory of one encode: a fixed part plus a part per pixel. The parts for the compressed output hold for the worst input,
// noise at the finest quantizer or without loss, with a tenth to spare (bench/memory_check.cpp).
enum {
#ifdef TINY_WIDE_LOSSLESS
  TINY_FIXED_MEMORY = 11 << 19,              // WASM: code data, stack, working state and TINY_OUTPUT_FIXED
#else
  TINY_FIXED_MEMORY = 4 << 20,
#endif
  TINY_OUTPUT_FIXED = 5 << 18,               // side by side: three codings of 16 superblocks and what the next 16 can take
  // Sixteenths of a byte per pixel.
  TINY_INPUT_RATE = 64,                      // the RGBA buffer; none with a pull source
  TINY_LOSSY_RATE = 52, TINY_LOSSY_ALPHA_RATE = 22,           // alpha: on top, for images that are not opaque
  TINY_LOSSLESS_RATE = 76, TINY_LOSSLESS_ALPHA_RATE = 30,
  TINY_LOSSLESS_GBR10_RATE = 104,                             // only where the caller asks for this representation
};
enum tiny_output_mode { TINY_OUTPUT_LOSSY, TINY_OUTPUT_LOSSLESS, TINY_OUTPUT_LOSSLESS_GBR10 };
static inline size_t tiny_output_limit(int w, int h, enum tiny_output_mode mode, int opaque) {
  const int rate = mode == TINY_OUTPUT_LOSSY ? TINY_LOSSY_RATE : mode == TINY_OUTPUT_LOSSLESS ? TINY_LOSSLESS_RATE : TINY_LOSSLESS_GBR10_RATE;
  const int alpha = opaque ? 0 : mode == TINY_OUTPUT_LOSSY ? TINY_LOSSY_ALPHA_RATE : TINY_LOSSLESS_ALPHA_RATE;
  return TINY_OUTPUT_FIXED + (size_t)w * h * (rate + alpha) / 16;
}
// What a WASM instance needs in all, input included.
static inline size_t tiny_memory_limit(int w, int h, enum tiny_output_mode mode, int opaque) {
  return TINY_FIXED_MEMORY - TINY_OUTPUT_FIXED + (size_t)w * h * TINY_INPUT_RATE / 16 + tiny_output_limit(w, h, mode, opaque);
}
int tavif_size_supported(int w, int h);
long tavif_encode_source(const tiny_source *source, tiny_quality quality, tiny_quality alpha_quality, uint8_t **out, double speed);
#ifdef TINY_WIDE_LOSSLESS
enum tiny_lossless_color {
  TINY_LOSSLESS_AUTO,
  TINY_LOSSLESS_GBR8,
  TINY_LOSSLESS_YCGCO_RE10,
  TINY_LOSSLESS_GBR10,
};
int tiny_choose_lossless_color(const tiny_source *source);
void tiny_enable_lossless_search(int enabled);
long tiny_encode_wide_lossless(const tiny_source *source, int alpha, int color, struct tiny_frame *out, const double *speed);
long tavif_encode_lossless(const uint8_t *rgba, int w, int h, uint8_t **out, double speed, int color);
long tavif_encode_lossless_source(const tiny_source *source, uint8_t **out, double speed, int color);
#endif
void tavif_free(void);
#ifdef __cplusplus
}
#endif
#endif
