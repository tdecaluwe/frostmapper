// The 0 to 100 scale of older versions and of libaom, for comparisons with them: the dB that give the same quantizer.
// 100 is lossless. The encoder itself knows nothing of this scale. quality_scale.inc is read by scripts too.
#ifdef TINY_DB_QUALITY
static inline tiny_quality quality_of(double q) {
  static const double db[] = {
#include "quality_scale.inc"
  };
  tiny_quality out = {q < 100 ? db[q < 0 ? 0 : (int)q] : 0, q >= 100};
  return out;
}
#else
static inline int quality_of(double q) { return (int)q; }
#endif
