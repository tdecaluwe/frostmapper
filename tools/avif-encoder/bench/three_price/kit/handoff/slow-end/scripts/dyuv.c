#include <stdio.h>
#include <string.h>
#include "aom/aom_decoder.h"
#include "aom/aomdx.h"
int main(int n,char**v){ static unsigned char b[1<<20]; char l[1024]; /* file names on stdin, mono flag + 3 planes on stdout */
 while(fgets(l,sizeof l,stdin)){ l[strcspn(l,"\n")]=0; FILE*f=fopen(l,"rb"); size_t z=fread(b,1,sizeof b,f); fclose(f);
 size_t o=0; while(memcmp(b+o+4,"mdat",4)) o+=b[o]<<24|b[o+1]<<16|b[o+2]<<8|b[o+3]; o+=8;
 aom_codec_ctx_t c; aom_codec_dec_init(&c,aom_codec_av1_dx(),NULL,0);
 size_t e=o; int frames=0; while(e<z){ int t=b[e]>>3&15, x=1; size_t s=0; int sh=0; if(t==1&&frames)break; do{ s|=(size_t)(b[e+x]&127)<<sh; sh+=7;}while(b[e+x++]&128); e+=x+s; if(t==6)frames++; }
 if(aom_codec_decode(&c,b+o,e-o,NULL)) return 1;
 aom_codec_iter_t it=0; aom_image_t*im=aom_codec_get_frame(&c,&it); putchar(im->monochrome); static unsigned char g[256]; memset(g,128,256);
 for(int p=0;p<3;p++)for(int y=0;y<256;y++) fwrite(p&&im->monochrome?g:im->planes[p]+y*im->stride[p],1,256,stdout);
 aom_codec_destroy(&c);} return 0; }
