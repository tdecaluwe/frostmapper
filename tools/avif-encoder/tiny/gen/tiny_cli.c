// Dev CLI: tiny_cli in.rgba quality out.obu [recon.yuv]   (256x256 RGBA; opaque, BT.601 full-range 4:4:4)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../src/av1.h"
void tiny_print_gains(void);
int main(int argc, char **argv) {
  if (argc < 4) return 1;
  uint8_t *rgba = malloc(256 * 256 * 4);
  FILE *f = fopen(argv[1], "rb"); if (fread(rgba, 1, 256 * 256 * 4, f) != 256 * 256 * 4) return 2; fclose(f);
  { const char *e = getenv("TINY"); if (e) { char b[256]; strncpy(b, e, 255); b[255] = 0; for (char *t = strtok(b, ","); t; t = strtok(0, ",")) { char *eq = strchr(t, '='); if (eq) { *eq = 0; tiny_param(t, atof(eq + 1)); } } } }
  uint8_t *out; long n;
  if (getenv("TINY_ALPHA")) { uint8_t *pl = tiny_plane(0); for (int i = 0; i < 256 * 256; i++) pl[i] = rgba[4 * i + 3]; int aq = atoi(getenv("TINY_ALPHA")); n = tiny_encode(1, aq > 1 ? aq : 100, &out); }   // TINY_ALPHA=1: lossless, 2..100: alpha quality
  else n = tiny_encode_rgba(rgba, atoi(argv[2]), &out);
  f = fopen(argv[3], "wb"); fwrite("\x12\x00", 1, 2, f); fwrite(out, 1, n, f); fclose(f);
  if (argc > 4) tiny_dump_recon(argv[4]);
  if (getenv("TINY_GAINS")) tiny_print_gains();
  printf("%ld bytes\n", n);
  return 0;
}
