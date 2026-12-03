#include <stdio.h>
#include <stdlib.h>
#include "../src/av1.h"
int main(void) { uint8_t *o; long n = tiny_encode_flat(256, 256, 100, &o); FILE *f = fopen("/tmp/flat.obu", "wb"); fwrite("\x12\x00", 1, 2, f); fwrite(o, 1, n, f); fclose(f); printf("%ld bytes\n", n); return 0; }
