// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_OUTPUT_HPP
#define TINY_OUTPUT_HPP

#include <stddef.h>
#include <stdint.h>
#include "av1.h"

// The compressed bytes in progress. An encode reserves one block for all of them at its start (tiny_output_begin) and never
// asks for more. Every coder's bytes are a chain of chunks from that block, so several can grow side by side without
// copying, and the file is put together inside the block (tiny_output_finish).
enum { TINY_CHUNK = 16384, TINY_CHUNKS = 6144 };
struct OutputSpace {
  uint8_t *base;
  unsigned count, fresh, used;   // chunks: for streams, ever handed out, in use
  uint16_t released;             // first of the returned ones
  bool exceeded;                 // a stream needed more than the block holds
  uint16_t next[TINY_CHUNKS];
};
extern OutputSpace tiny_output;
struct ByteStream {
  uint8_t *at, *end;             // place of the next byte, end of its chunk
  size_t n;
  uint16_t first, last;
  bool lost;                     // only counts from here on
};
struct tiny_frame {              // the OBUs of an image item
  uint8_t head[192];             // up to the end of the frame header
  size_t head_size;
  ByteStream data;
  size_t size() const { return head_size + data.n; }
};
bool tiny_output_begin(size_t bytes);
void tiny_output_drop(ByteStream &s);
bool tiny_output_same(const tiny_frame &a, const tiny_frame &b);
// The file: `head`, then the frames. Returns its address and size; free() it.
uint8_t *tiny_output_finish(const uint8_t *head, size_t head_size, const tiny_frame *const *frames, int count, size_t *size);
void tiny_output_abort(void);

#endif
