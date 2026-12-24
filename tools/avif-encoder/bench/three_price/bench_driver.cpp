// In-process encode benchmark: bench_driver LIST QUALITIES SPEEDS REPS OUTDIR [ALPHA_Q]
//   LIST: one "id path.rgba [WIDTHxHEIGHT]" per line (RGBA, 256x256 without a size). QUALITIES/SPEEDS: comma-separated.
//   Encodes every tile x quality x speed REPS times (interleaved by rep), keeps the minimum CPU time, and writes
//   OUTDIR/<id>_<q>_<speed>.avif plus one JSON line per encode on stdout.
//   Link against the encoder built with or without -DTINY_STATS (work counters only in the stats build).
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <string>
#include <vector>
#include "av1.h"
#include "../quality_scale.h"
#ifdef TINY_THREE_PRICE
extern "C" void tiny_tp_force(int config);
extern "C" void tiny_tp_force_mask(uint32_t mask);
extern "C" double tiny_tp_last_work(void);
extern "C" int tiny_tp_last_class(void);
extern "C" const int32_t *tiny_tp_features(void);
extern "C" int tiny_tp_feature_count(void);
extern "C" void tiny_tp_block_features(int x, int y, int n, int32_t *out);
extern "C" const int64_t *tiny_tp_sb_stats(void);
#ifdef TINY_WK_PROFILE
extern "C" uint64_t *tiny_wk_profile(void);
extern "C" int tiny_wk_profile_count(void);
#endif
#endif

// Forgets prices kept from earlier images, so an encode costs the same whatever ran before it. Absent in old sources.
extern "C" __attribute__((weak)) void tiny_bench_cold_start(void);

// TP_DB=1: the qualities are tenths of a dB (not in older sources).
static auto setting(double q) {
#ifdef TINY_DB_QUALITY
  if (getenv("TP_DB")) return tiny_quality{q / 10, 0};
#endif
  return quality_of(q);
}

static double cpu_ms() {
  timespec t;
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
  return t.tv_sec * 1e3 + t.tv_nsec * 1e-6;
}

static std::vector<double> split(const char *s) {
  std::vector<double> v;
  for (const char *p = s; *p;) {
    char *end;
    v.push_back(strtod(p, &end));
    p = *end ? end + 1 : end;
  }
  return v;
}

int main(int argc, char **argv) {
  if (argc < 6) return 1;
  struct Tile { std::string id; int w, h; std::vector<uint8_t> rgba; };
  std::vector<Tile> tiles;
  {
    FILE *list = fopen(argv[1], "r");
    char line[2048], id[512], path[1024];
    while (list && fgets(line, sizeof line, list)) {
      int w = 256, h = 256;
      if (sscanf(line, "%511s %1023s %dx%d", id, path, &w, &h) < 2) continue;
      Tile t{id, w, h, std::vector<uint8_t>(size_t(w) * h * 4)};
      FILE *f = fopen(path, "rb");
      if (!f || fread(t.rgba.data(), 1, t.rgba.size(), f) != t.rgba.size()) return 2;
      fclose(f);
      tiles.push_back(std::move(t));
    }
  }
  const auto qualities = split(argv[2]), speeds = split(argv[3]);
#ifdef TINY_THREE_PRICE
  // TP_EFFORT=1: the settings are effort instead of speed. TP_WITH_EFFORT=x: this effort beside the speeds.
  const bool effort_alone = std::getenv("TP_EFFORT"); const char *with_effort = std::getenv("TP_WITH_EFFORT");
  if (with_effort) tiny_effort(atof(with_effort), 0);
  // TP_SUBSAMPLE=422|420: chroma subsampling, 444 without it.
  if (const char *mode = std::getenv("TP_SUBSAMPLE")) tiny_subsample(!strcmp(mode, "420") ? TINY_420 : !strcmp(mode, "422") ? TINY_422 : TINY_444);
#endif
  const int reps = atoi(argv[4]);
  const std::string out = argv[5];
  const int alpha_q = argc > 6 ? atoi(argv[6]) : 0;   // 0: alpha quality follows colour quality
  const auto alpha_quality = [&](double q) { return alpha_q == 100 ? quality_of(100) : setting(alpha_q ? alpha_q : q); };
  // Warm the one-time tables so the first measured encode is not charged for them.
  { uint8_t *o; tavif_encode_tuned(tiles[0].rgba.data(), tiles[0].w, tiles[0].h, quality_of(70), quality_of(100), &o, 0.75); }
#ifdef TINY_THREE_PRICE
  // Calibration: TP_CONFIGS=N encodes configs 0..N-1 forced on every superblock (speeds then lists one speed).
  // TP_LIST="c:mask,c:mask,..." instead encodes exactly those (configuration, proposal mask) pairs.
  std::vector<std::pair<int, unsigned>> pairs;
  if (getenv("TP_CONFIGS")) for (int c = 0; c < atoi(getenv("TP_CONFIGS")); ++c) pairs.push_back({c, 0});
  // TP_FEATURES=1: one forced reference encode per tile at the first quality, printing the tile's feature sums.
  if (getenv("TP_FEATURES")) {
    for (const auto &t : tiles) {
      uint8_t *o = nullptr;
      tiny_tp_force(0);
      tavif_encode_tuned(t.rgba.data(), t.w, t.h, setting(qualities[0]), alpha_quality(qualities[0]), &o, speeds[0]);
      printf("{\"id\":\"%s\",\"f\":[", t.id.c_str());
      for (int i = 0; i < tiny_tp_feature_count(); ++i) printf("%s%d", i ? "," : "", tiny_tp_features()[i]);
      printf("]}\n");
      // TP_FEATURES=2: also each 32x32 cell's features, row by row ("cells": 64 lists).
      if (atoi(getenv("TP_FEATURES")) == 2) {
        int32_t f[64];
        printf("{\"id\":\"%s\",\"cells\":[", t.id.c_str());
        for (int c = 0; c < 64; ++c) {
          tiny_tp_block_features((c % 8) * 32, (c / 8) * 32, 32, f);
          printf("%s[", c ? "," : "");
          for (int i = 0; i < tiny_tp_feature_count(); ++i) printf("%s%d", i ? "," : "", f[i]);
          printf("]");
        }
        printf("]}\n");
      }
    }
    tiny_tp_force(-1);
    return 0;
  }
  if (getenv("TP_LIST")) for (const char *p = getenv("TP_LIST"); *p;) {
    char *end; const int c = strtol(p, &end, 10); unsigned m = 0;
    if (*end == ':') m = strtoul(end + 1, &end, 10);
    pairs.push_back({c, m}); p = *end ? end + 1 : end;
  }
  if (!pairs.empty()) {
    for (const auto &t : tiles) for (double q : qualities) for (const auto &[c, mask] : pairs) {
      uint8_t *o = nullptr;
      tiny_tp_force(c);
      tiny_tp_force_mask(mask);
      long n = 0; double ms = 1e30;
      for (int r = 0; r < (reps > 0 ? reps : 1); ++r) {
#ifdef TINY_WK_PROFILE
        memset(tiny_wk_profile(), 0, sizeof(uint64_t) * tiny_wk_profile_count());
#endif
        const double t0 = cpu_ms();
        n = tavif_encode_tuned(t.rgba.data(), t.w, t.h, setting(q), alpha_quality(q), &o, speeds[0]);
        if (cpu_ms() - t0 < ms) ms = cpu_ms() - t0;
      }
      if (n <= 0) return 3;
      char name[1024];
      snprintf(name, sizeof name, "%s/%s_%d_c%d_m%u.avif", out.c_str(), t.id.c_str(), int(q), c, mask);
      FILE *f = fopen(name, "wb"); fwrite(o, 1, n, f); fclose(f);
      printf("{\"id\":\"%s\",\"q\":%d,\"c\":%d,\"mask\":%u,\"bytes\":%ld,\"ms\":%.4f,\"work\":%.1f,\"cls\":%d,\"file\":\"%s\"",
             t.id.c_str(), int(q), c, mask, n, ms, tiny_tp_last_work(), tiny_tp_last_class(), name);
#ifdef TINY_WK_PROFILE
      printf(",\"wk\":[");
      for (int i = 0; i < tiny_wk_profile_count(); ++i) printf("%s%llu", i ? "," : "", (unsigned long long)tiny_wk_profile()[i]);
      printf("]");
#endif
#ifdef TINY_TP_SB_STATS
      printf(",\"sb\":[");
      for (int b = 0; b < 16; ++b) {
        printf("%s[", b ? "," : "");
        for (int k = 0; k < 3 + tiny_tp_feature_count(); ++k) printf("%s%lld", k ? "," : "", (long long)tiny_tp_sb_stats()[b * (3 + tiny_tp_feature_count()) + k]);
        printf("]");
      }
      printf("]");
#endif
      printf("}\n");
      fflush(stdout);
    }
    tiny_tp_force(-1);
    tiny_tp_force_mask(0);
    return 0;
  }
#endif
  for (const auto &t : tiles) for (double q : qualities) for (double s : speeds) {
    double best = 1e30;
    long n = 0;
    std::vector<uint8_t> bytes;
    for (int r = 0; r < reps; ++r) {
      uint8_t *o = nullptr;
#ifdef TINY_STATS
      tiny_stats_reset();
#endif
      if (tiny_bench_cold_start) tiny_bench_cold_start();
      const double t0 = cpu_ms();
#ifdef TINY_THREE_PRICE
      if (effort_alone) tiny_effort(s, 1);
#endif
      n = tavif_encode_tuned(t.rgba.data(), t.w, t.h, setting(q), alpha_quality(q), &o, s);
      const double dt = cpu_ms() - t0;
      if (n <= 0) { fprintf(stderr, "encode failed %s q%g s%g\n", t.id.c_str(), q, s); return 3; }
      if (dt < best) best = dt;
      if (!r) bytes.assign(o, o + n);
    }
    char name[1024];
    snprintf(name, sizeof name, "%s/%s_%d_%.4f.avif", out.c_str(), t.id.c_str(), int(q), s);
    FILE *f = fopen(name, "wb");
    fwrite(bytes.data(), 1, bytes.size(), f);
    fclose(f);
    printf("{\"id\":\"%s\",\"q\":%d,\"s\":%.4f,\"ms\":%.4f,\"bytes\":%ld,\"file\":\"%s\"", t.id.c_str(), int(q), s, best, n, name);
#ifdef TINY_THREE_PRICE
    printf(",\"work\":%.1f", tiny_tp_last_work());   // deterministic work units of the last encode
#ifdef TINY_TP_SB_STATS
    printf(",\"sb\":[");   // per superblock: work, bytes, squared error
    for (int b = 0; b < 16; ++b) {
      const auto *v = tiny_tp_sb_stats() + b * (3 + tiny_tp_feature_count());
      printf("%s[%lld,%lld,%lld]", b ? "," : "", (long long)v[0], (long long)v[1], (long long)v[2]);
    }
    printf("]");
#endif
#endif
#ifdef TINY_STATS
    const uint64_t *w = tiny_work();
    printf(",\"work\":[");
    for (int i = 0; i < tiny_work_count(); ++i) printf("%s%llu", i ? "," : "", (unsigned long long)w[i]);
    printf("]");
#endif
    printf("}\n");
    fflush(stdout);
  }
  return 0;
}
