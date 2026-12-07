// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_TUNE_SETTINGS_H
#define TINY_TUNE_SETTINGS_H

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
#define TINY_SETTING(type, field, storage) type field;
#include "tune_fields.inc"
#undef TINY_SETTING
} tiny_settings;

tiny_settings tiny_read_settings(void);
void tiny_write_settings(const tiny_settings *settings);
void tiny_mode_trial_budget(float budget);
long tiny_encode_with_speed(const unsigned char *rgba, int w, int h, int quality,
                            int alpha_quality, double speed, unsigned char **out);

#ifdef __cplusplus
}
#endif
#endif
