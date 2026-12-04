
// ================================================================ intra prediction
static const uint8_t sm_w[] = {  // smooth weights: bs 4 | 8 | 16 | 32 | 64 at offsets 0 | 4 | 12 | 28 | 60
  255, 149, 85, 64, 255, 197, 146, 105, 73, 50, 37, 32,
  255, 225, 196, 170, 145, 123, 102, 84, 68, 54, 43, 33, 26, 20, 17, 16,
  255, 240, 225, 210, 196, 182, 169, 157, 145, 133, 122, 111, 101, 92, 83, 74, 66, 59, 52, 45, 39, 34, 29, 25, 21, 17, 14, 12, 10, 9, 8, 8,
  255, 248, 240, 233, 225, 218, 210, 203, 196, 189, 182, 176, 169, 163, 156, 150, 144, 138, 133, 127, 121, 116, 111, 106, 101, 96, 91, 86, 82, 77, 73, 69,
  65, 61, 57, 54, 50, 47, 44, 41, 38, 35, 32, 29, 27, 25, 22, 20, 18, 16, 15, 13, 12, 10, 9, 8, 7, 6, 6, 5, 5, 4, 4, 4};

// Is the pixel at (px,py) already decoded when the block at (bx,by) of size s starts? (z-order, 64x64 superblocks)
static int decoded(int px, int py, int bx, int by) {
  if (px < 0 || py < 0 || px >= FW || py >= FH) return 0;
  int sbr = py >> 6, cbr = by >> 6;
  if (sbr != cbr) return sbr < cbr;
  int sbc = px >> 6, cbc = bx >> 6;
  if (sbc != cbc) return sbc < cbc;
  return morton((px & 63) >> 2, (py & 63) >> 2) < morton((bx & 63) >> 2, (by & 63) >> 2);
}

// edge samples: above[-1..2n-1], left[-1..2n-1] (index +1)
static void get_edges(int p, int x, int y, int n, int above[130], int left[130], int *have_a, int *have_l) {
  uint8_t (*r)[FW] = E.rec[p];
  int ha = y > 0, hl = x > 0;
  int har = ha && decoded(x + n, y - 1, x, y), hbl = hl && decoded(x - 1, y + n, x, y);
  *have_a = ha; *have_l = hl;
  int base = 128;
  for (int i = 0; i < n; i++) above[1 + i] = ha ? r[y - 1][x + i] : hl ? r[y][x - 1] : base - 1;
  for (int i = n; i < 2 * n; i++)
    above[1 + i] = (ha && har) ? r[y - 1][x + i] : ha ? r[y - 1][x + n - 1] : hl ? r[y][x - 1] : base - 1;
  for (int i = 0; i < n; i++) left[1 + i] = hl ? r[y + i][x - 1] : ha ? r[y - 1][x] : base + 1;
  for (int i = n; i < 2 * n; i++)
    left[1 + i] = (hl && hbl) ? r[y + i][x - 1] : hl ? r[y + n - 1][x - 1] : ha ? r[y - 1][x] : base + 1;
  int tl = (ha && hl) ? r[y - 1][x - 1] : ha ? r[y - 1][x] : hl ? r[y][x - 1] : base;
  above[0] = left[0] = tl;
}

static const int dr_deriv[90] = {0,0,0,1023,0,0,547,0,0,372,0,0,0,0,273,0,0,215,0,0,178,0,0,151,0,0,132,0,0,116,0,0,102,0,0,0,90,0,0,80,0,0,71,0,0,64,0,0,57,0,0,51,0,0,45,0,0,0,40,0,0,35,0,0,31,0,0,27,0,0,23,0,0,19,0,0,15,0,0,0,0,11,0,0,7,0,0,3,0,0};
static const int mode_angle[13] = {0, 90, 180, 45, 135, 113, 157, 203, 67, 0, 0, 0, 0};

static int is_directional(int m) { return m >= V_PRED && m <= D67_PRED; }

// Predicts an n x n block into dst (stride n).
typedef struct { int above[130], left[130], ha, hl; } edges_t;
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst);
static void predict(int p, int x, int y, int n, int mode, int ad, uint8_t *dst) {
  edges_t ed;
  get_edges(p, x, y, n, ed.above, ed.left, &ed.ha, &ed.hl);
  predict_e(&ed, n, mode, ad, dst);
}
// Same prediction from edge samples gathered once for the block (they lie outside it, so they do not change while its modes are tried).
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst) {
  const int *above = ed->above, *left = ed->left;
  int ha = ed->ha, hl = ed->hl;
  const int *A = above + 1, *L = left + 1;
  int lg = ilog2(n);
  if (mode == DC_PRED) {
    int v;
    if (ha && hl) { int s = n; for (int i = 0; i < n; i++) s += A[i] + L[i]; v = s >> (lg + 1); }
    else if (ha) { int s = n >> 1; for (int i = 0; i < n; i++) s += A[i]; v = s >> lg; }
    else if (hl) { int s = n >> 1; for (int i = 0; i < n; i++) s += L[i]; v = s >> lg; }
    else v = 128;
    memset(dst, v, n * n);
  } else if (mode == V_PRED && ad == 0) {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c];
  } else if (mode == H_PRED && ad == 0) {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r];
  } else if (mode == PAETH_PRED) {
    int tl = above[0];
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      int base = A[c] + L[r] - tl;
      int pl = abs(base - L[r]), pa = abs(base - A[c]), pt = abs(base - tl);
      dst[r * n + c] = (pl <= pa && pl <= pt) ? L[r] : (pa <= pt) ? A[c] : tl;
    }
  } else if (mode >= SMOOTH_PRED && mode <= SMOOTH_H_PRED) {
    const uint8_t *w = sm_w + (n - 4), *h = w;
    int bl = L[n - 1], tr = A[n - 1];
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      int v;
      if (mode == SMOOTH_PRED) {
        int s = h[r] * A[c] + (256 - h[r]) * bl + w[c] * L[r] + (256 - w[c]) * tr;
        v = (s + 256) >> 9;
      } else if (mode == SMOOTH_V_PRED) {
        v = (h[r] * A[c] + (256 - h[r]) * bl + 128) >> 8;
      } else {
        v = (w[c] * L[r] + (256 - w[c]) * tr + 128) >> 8;
      }
      dst[r * n + c] = (uint8_t)v;
    }
  } else {  // directional (no edge filter / upsampling: disabled in the sequence header)
    int angle = mode_angle[mode] + 3 * ad;
    int dx = 0, dy = 0;
    if (angle < 90) dx = dr_deriv[angle];
    else if (angle > 90 && angle < 180) { dx = dr_deriv[180 - angle]; dy = dr_deriv[angle - 90]; }
    else if (angle > 180) dy = dr_deriv[270 - angle];
    if (angle == 90) { for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c]; return; }
    if (angle == 180) { for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r]; return; }
    int maxbx = n + n - 1;
    if (angle < 90) {                     // z1: above row, going right
      for (int r = 0; r < n; r++) {
        int pos = (r + 1) * dx, base = pos >> 6, sh = (pos & 63) >> 1;
        for (int c = 0; c < n; c++, base++) {
          if (base < maxbx) dst[r * n + c] = (uint8_t)((A[base] * (32 - sh) + A[base + 1] * sh + 16) >> 5);
          else dst[r * n + c] = A[maxbx];
        }
      }
    } else if (angle < 180) {             // z2: both edges
      for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
        int posx = (c << 6) - (r + 1) * dx;
        int base_x = posx >> 6;
        int v;
        if (base_x >= -1) {
          int sh = (posx & 63) >> 1;
          v = (above[base_x + 1] * (32 - sh) + above[base_x + 2] * sh + 16) >> 5;
        } else {
          int posy = (r << 6) - (c + 1) * dy;
          int base_y = posy >> 6, sh = (posy & 63) >> 1;
          v = (left[base_y + 1] * (32 - sh) + left[base_y + 2] * sh + 16) >> 5;
        }
        dst[r * n + c] = (uint8_t)v;
      }
    } else {                              // z3: left column, going down
      for (int c = 0; c < n; c++) {
        int pos = (c + 1) * dy, base = pos >> 6, sh = (pos & 63) >> 1;
        for (int r = 0; r < n; r++, base++) {
          if (base < maxbx) dst[r * n + c] = (uint8_t)((L[base] * (32 - sh) + L[base + 1] * sh + 16) >> 5);
          else dst[r * n + c] = L[maxbx];
        }
      }
    }
  }
}
