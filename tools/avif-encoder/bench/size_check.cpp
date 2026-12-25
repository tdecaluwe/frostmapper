// Encodes synthetic and real images of many sizes and checks every stream with an independent decoder.
//   size_check [--sizes WxH,...] [--rgba FILE WIDTH HEIGHT] [--q LIST] [--s LIST] [--effort] [--out DIR]
// Build with -DTINY_RECON against tiny/src and libaom's decoder (see test_sizes.sh). For every size, content, quality and
// speed: the stream is the same from a buffer and from a pull source that hands out rows in its own way; the AVIF boxes
// give the size; the decoded planes have it; and
//   lossy: with the in-loop filters off the decoder's planes equal the encoder's reconstruction (then a normal encode
//          must decode too),
//   lossless: the decoded planes equal the converted source, so RGBA is exact.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "av1.h"
#include "quality_scale.h"
#include <aom/aom_decoder.h>
#include <aom/aomdx.h>

static int subsampling;   // 0: 4:4:4, 1: 4:2:2, 2: 4:2:0
static bool effort_alone; static double with_effort = -1;
#ifdef TINY_THREE_PRICE
static void apply_effort(double speed) { tiny_effort(effort_alone ? speed : with_effort, effort_alone); }
#else
static void apply_effort(double) {}
#endif

typedef std::vector<uint8_t> Bytes;
static int failures, encodes;
static std::string label;
static bool check(bool ok, const char *what) {
  if (!ok && ++failures <= 50) printf("FAIL %s: %s\n", label.c_str(), what);
  return ok;
}

struct Image { int w, h; Bytes rgba; };
struct Pull { const Image *image; long calls; int bad; };
static void pull(void *context, int x, int y, int w, int h, uint8_t *rgba, int stride) {
  Pull &p = *(Pull *)context;
  const Image &im = *p.image;
  ++p.calls;
  if (x < 0 || y < 0 || w < 1 || h < 1 || w > 66 || h > 66 || x + w > im.w || y + h > im.h) { ++p.bad; return; }
  for (int r = h; r-- > 0;) memcpy(rgba + (size_t)r * stride, &im.rgba[4 * ((size_t)(y + r) * im.w + x)], 4 * w);
}

// ---- decoding
struct Frame { int w = 0, h = 0, depth = 0, mono = 0, sx = 0, sy = 0; std::vector<uint16_t> plane[3]; };   // subsampled planes keep the stride
static bool decode(const uint8_t *data, size_t size, Frame &f) {
  aom_codec_ctx_t codec;
  if (aom_codec_dec_init(&codec, aom_codec_av1_dx(), nullptr, 0)) return false;
  bool ok = !aom_codec_decode(&codec, data, size, nullptr);
  aom_codec_iter_t it = nullptr;
  const aom_image_t *im = ok ? aom_codec_get_frame(&codec, &it) : nullptr;
  if (!im) { printf("  libaom: %s %s\n", aom_codec_error(&codec), aom_codec_error_detail(&codec) ? aom_codec_error_detail(&codec) : ""); ok = false; }
  else {
    f.w = im->d_w; f.h = im->d_h; f.depth = im->bit_depth; f.mono = im->monochrome; f.sx = im->x_chroma_shift; f.sy = im->y_chroma_shift;
    for (int p = 0; p < (im->monochrome ? 1 : 3); ++p) {
      f.plane[p].resize((size_t)f.w * f.h);
      for (int y = 0; y < (p ? (f.h + f.sy) >> f.sy : f.h); ++y) for (int x = 0; x < (p ? (f.w + f.sx) >> f.sx : f.w); ++x) {
        const uint8_t *row = im->planes[p] + (size_t)y * im->stride[p];
        f.plane[p][(size_t)y * f.w + x] = im->fmt & AOM_IMG_FMT_HIGHBITDEPTH ? ((const uint16_t *)row)[x] : row[x];
      }
    }
  }
  aom_codec_destroy(&codec);
  return ok;
}
static uint32_t be32(const uint8_t *p) { return uint32_t(p[0]) << 24 | p[1] << 16 | p[2] << 8 | p[3]; }
static const uint8_t *find(const Bytes &f, const char *type) {
  for (size_t i = 0; i + 4 <= f.size() && i < 600; ++i) if (!memcmp(&f[i], type, 4)) return &f[i + 4];
  return nullptr;
}
struct Avif { int w, h, level, sampling; Frame colour, alpha; bool has_alpha; int matrix; };
static bool open_avif(const Bytes &f, Avif &a) {
  const uint8_t *ispe = find(f, "ispe"), *iloc = find(f, "iloc"), *av1c = find(f, "av1C"), *colr = find(f, "nclx");
  if (!ispe || !iloc || !av1c || !colr) return false;
  a.w = be32(ispe + 4); a.h = be32(ispe + 8); a.level = av1c[1] & 31; a.sampling = av1c[1] >> 5 | (av1c[2] & 28) << 1; a.matrix = colr[4] << 8 | colr[5];
  const int items = iloc[6] << 8 | iloc[7];
  a.has_alpha = items == 2;
  for (int i = 0; i < items; ++i) {
    const uint8_t *e = iloc + 8 + 14 * i;
    const uint32_t offset = be32(e + 6), size = be32(e + 10);
    if (uint64_t(offset) + size > f.size() || !decode(&f[offset], size, i ? a.alpha : a.colour)) return false;
  }
  return true;
}

// ---- checks
static int wide(int v) { return (v * 1023 + 127) / 255; }
static bool lossless_colour(const Image &im, const Avif &a) {
  const Frame &f = a.colour;
  for (size_t i = 0; i < (size_t)im.w * im.h; ++i) {
    const int r = im.rgba[4 * i], g = im.rgba[4 * i + 1], b = im.rgba[4 * i + 2];
    int want[3] = {g, b, r};
    if (f.mono) { if (r != g || g != b) return false; want[0] = f.depth == 10 ? wide(g) : g; }
    else if (f.depth == 10 && a.matrix == 16) {
      const int co = r - b, t = b + (co >> 1), cg = g - t;
      want[0] = t + (cg >> 1); want[1] = cg + 512; want[2] = co + 512;
    } else if (f.depth == 10) for (int &v : want) v = wide(v);
    else if (a.matrix != 0) { if (r != g || g != b) return false; want[1] = want[2] = 128; }
    for (int p = 0; p < (f.mono ? 1 : 3); ++p) if (f.plane[p][i] != want[p]) return false;
  }
  return true;
}
static bool same_recon(const Frame &f, const uint8_t *recon, int superblocks = 1 << 30) {
  const size_t n = (size_t)f.w * f.h;
  for (int p = 0; p < (f.mono ? 1 : 3); ++p) {
    const int sx = p ? f.sx : 0, sy = p ? f.sy : 0;
    for (int y = 0; y << sy < f.h; ++y) for (int x = 0; x << sx < f.w; ++x) {
      const size_t i = (size_t)y * f.w + x;
      if ((y << sy) / 64 * ((f.w + 63) / 64) + (x << sx) / 64 >= superblocks || f.plane[p][i] == recon[p * n + i]) continue;
      if (failures < 50) printf("  first difference: plane %d at %d,%d: %d, encoder %d\n", p, x, y, f.plane[p][i], recon[p * n + i]);
      return false;
    }
  }
  return true;
}
// The largest mean difference of a superblock between a filtered picture and the encoder's unfiltered one: a stream read out
// of step gives another picture, the loop filters only a slightly different one.
static double worst_change;
static double filter_change(const Frame &f, const uint8_t *recon, int superblocks) {
  const size_t n = (size_t)f.w * f.h; double worst = 0;
  for (int p = 0; p < (f.mono ? 1 : 3); ++p) for (int by = 0, k = 0; by < f.h; by += 64) for (int bx = 0; bx < f.w; bx += 64) {
    if (k++ >= superblocks) break;
    double sum = 0; int count = 0;
    const int sx = p ? f.sx : 0, sy = p ? f.sy : 0;
    for (int y = by >> sy; y << sy < f.h && y << sy < by + 64; ++y) for (int x = bx >> sx; x << sx < f.w && x << sx < bx + 64; ++x, ++count) sum += abs(f.plane[p][(size_t)y * f.w + x] - recon[p * n + (size_t)y * f.w + x]);
    if (count < 64) count = 64;   // slivers at the right and bottom edge: deblocking may change every sample of one row
    if (sum / count > worst) worst = sum / count;
  }
  return worst;
}
static long run(const Image &im, int q, int aq, double speed, const char *save) {
  uint8_t *out = nullptr;
  long n = (apply_effort(speed), tavif_encode_tuned)(im.rgba.data(), im.w, im.h, quality_of(q), quality_of(aq), &out, speed);
  ++encodes;
  if (!check(n > 0, "encode")) return 0;
  const Bytes normal(out, out + n);
  Pull p = {&im, 0, 0};
  const tiny_source source = {im.w, im.h, pull, &p};
  n = tavif_encode_source(&source, quality_of(q), quality_of(aq), &out, speed);
  check(!p.bad, "read outside the image");
  check(n == (long)normal.size() && !memcmp(out, normal.data(), n), "pull source gives other bytes");
  if (save) { FILE *f = fopen(save, "wb"); fwrite(normal.data(), 1, normal.size(), f); fclose(f); }
  bool transparent = false;
  for (size_t i = 3; i < im.rgba.size(); i += 4) transparent |= im.rgba[i] != 255;
  const auto inspect = [&](const Bytes &file, bool filters) {
    Avif a;
    if (!check(open_avif(file, a), "decode")) return;
    check(a.w == im.w && a.h == im.h && a.colour.w == im.w && a.colour.h == im.h, "colour size");
    check(a.has_alpha == transparent, "alpha item");
    check(a.colour.mono || a.colour.sx + a.colour.sy == (a.matrix == 0 || q == 100 ? 0 : subsampling), "chroma subsampling");
    check(a.sampling == (a.colour.mono ? 7 << 3 : a.colour.sy ? 3 << 3 : a.colour.sx ? 2 << 3 | 2 : 1), "av1C");
    if (a.has_alpha) {
      check(a.alpha.w == im.w && a.alpha.h == im.h, "alpha size");
      if (aq == 100 || q == 100) {
        bool ok = true;
        for (size_t i = 0; i < a.alpha.plane[0].size(); ++i) ok &= a.alpha.plane[0][i] == (a.alpha.depth == 10 ? wide(im.rgba[4 * i + 3]) : im.rgba[4 * i + 3]);
        check(ok, "alpha not exact");
      } else if (!filters) check(same_recon(a.alpha, tiny_recon(1)), "alpha reconstruction");
    }
    if (q == 100) check(lossless_colour(im, a), "colour not exact");
    else if (filters && a.colour.depth == 8) {
      const double change = filter_change(a.colour, tiny_recon(0), tiny_recon_superblocks);
      if (change > worst_change) { worst_change = change; printf("  largest filter change %.2f: %s\n", change, label.c_str()); }
      check(change < 12, "filtered picture far from the reconstruction");
    }
    else if (!filters && a.colour.depth == 8) check(same_recon(a.colour, tiny_recon(0), tiny_recon_superblocks), "colour reconstruction");
  };
  inspect(normal, true);
  if (q < 100) {
    tiny_no_filters = 1;
    n = (apply_effort(speed), tavif_encode_tuned)(im.rgba.data(), im.w, im.h, quality_of(q), quality_of(aq), &out, speed);
    tiny_no_filters = 0;
    if (check(n > 0, "encode without filters")) inspect(Bytes(out, out + n), false);
  }
  return long(normal.size());
}

// ---- content
static uint32_t state;
static uint32_t rnd() { state = state * 1664525u + 1013904223u; return state >> 8; }
static const char *const contents[] = {"noise", "photo", "palette", "grey", "alpha", "hidden", "flat", "mask"};
static Image make(int w, int h, int kind, const Image *photo) {
  Image im = {w, h, Bytes((size_t)w * h * 4)};
  state = w * 31 + h * 17 + kind;
  static const uint8_t colours[6][3] = {{250, 248, 240}, {180, 210, 230}, {200, 225, 170}, {90, 90, 90}, {230, 120, 40}, {255, 255, 255}};
  for (int y = 0; y < h; ++y) for (int x = 0; x < w; ++x) {
    uint8_t *p = &im.rgba[4 * ((size_t)y * w + x)];
    const uint8_t *s = photo ? &photo->rgba[4 * ((size_t)(y % photo->h) * photo->w + x % photo->w)] : nullptr;
    const int smooth = 128 + (x * 3 + y * 2) % 100 - 50 + int(rnd() % 5);
    p[3] = 255;
    switch (kind) {
      case 0: p[0] = rnd(); p[1] = rnd(); p[2] = rnd(); break;
      case 1: for (int c = 0; c < 3; ++c) p[c] = s ? s[c] : smooth + 10 * c; break;
      case 2: { const int k = (x / 11 + y / 7) % 5 == 0 ? 3 : (x * x + y * 3) / 300 % 3; memcpy(p, colours[(x + y) % 37 == 0 ? 4 : k], 3); break; }
      case 3: p[0] = p[1] = p[2] = s ? s[1] : smooth; break;
      case 4: for (int c = 0; c < 3; ++c) p[c] = s ? s[c] : smooth; p[3] = (x * 5 + y * 3) % 256; break;
      case 5: for (int c = 0; c < 3; ++c) p[c] = s ? s[c] : rnd(); p[3] = y > h / 2 || (x / 9 + y / 9) % 3 == 0 ? 0 : 255; break;
      case 7: for (int c = 0; c < 3; ++c) p[c] = s ? s[c] : smooth; p[3] = (const uint8_t[]){255, 255, 128, 0, 255}[(x / 40 + y / 24) % 5]; break;
      default: p[0] = 200; p[1] = 220; p[2] = 240;
    }
  }
  return im;
}

int main(int argc, char **argv) {
  std::vector<std::pair<int, int>> sizes;
  std::vector<double> qualities = {30, 60, 80, 100}, speeds = {0, 0.5, 1};
  std::string only, out;
  Image photo = {0, 0, {}};
  const auto numbers = [](const char *s) { std::vector<double> v; for (char *e; *s; s = *e ? e + 1 : e) v.push_back(strtod(s, &e)); return v; };
  for (int i = 1; i < argc; ++i) {
    const std::string a = argv[i];
    if (a == "--sizes") for (const char *s = argv[++i]; s && *s;) { int w, h; if (sscanf(s, "%dx%d", &w, &h) != 2) return 2; sizes.push_back({w, h}); s = strchr(s, ','); if (s) ++s; }
    else if (a == "--rgba") {
      FILE *f = fopen(argv[i + 1], "rb"); photo.w = atoi(argv[i + 2]); photo.h = atoi(argv[i + 3]); i += 3;
      photo.rgba.resize((size_t)photo.w * photo.h * 4);
      if (!f || fread(photo.rgba.data(), 1, photo.rgba.size(), f) != photo.rgba.size()) return 2;
      fclose(f);
    } else if (a == "--q") qualities = numbers(argv[++i]);
    else if (a == "--s") speeds = numbers(argv[++i]);
#ifdef TINY_THREE_PRICE
    else if (a == "--effort") effort_alone = true;   // the settings are effort
    else if (a == "--subsample") tiny_subsample(subsampling = atoi(argv[++i]));   // 0: 4:4:4, 1: 4:2:2, 2: 4:2:0
    else if (a == "--with-effort") with_effort = atof(argv[++i]);   // beside the speeds
#endif
    else if (a == "--content") only = argv[++i];
    else if (a == "--out") out = argv[++i];
    else return 2;
  }
  uint8_t dot[4] = {0}, *o;
  for (const auto [w, h] : {std::pair{0, 5}, {5, 0}, {-1, 5}, {4097, 1}, {1, 65537}, {4096, 2305}}) {
    label = "size " + std::to_string(w) + "x" + std::to_string(h);
    check(tavif_encode_tuned(dot, w, h, quality_of(60), quality_of(100), &o, 0.5) == TAVIF_BAD_SIZE, "not rejected");
  }
  for (const auto [w, h] : sizes) for (int k = 0; k < 8; ++k) {
    if (!only.empty() && ("," + only + ",").find(std::string(",") + contents[k] + ",") == std::string::npos) continue;
    const Image im = make(w, h, k, photo.w ? &photo : nullptr);
    for (const double q : qualities) for (const double s : speeds) for (const int aq : {100, 60}) {
      if (aq != 100 && (k < 4 || k == 6 || q == 100)) continue;
      char name[256];
      snprintf(name, sizeof name, "%dx%d_%s_q%g_s%g_a%d", w, h, contents[k], q, s, aq);
      label = name;
      run(im, int(q), aq, s, out.empty() ? nullptr : (out + "/" + name + ".avif").c_str());
    }
  }
  printf("%d encodes, %d failures\n", encodes, failures);
  return failures != 0;
}
