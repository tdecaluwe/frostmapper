// SPDX-License-Identifier: BSD-2-Clause
// Implementation of output.hpp, part of av1.c.
#ifndef TINY_OUTPUT_SPACE_HPP
#define TINY_OUTPUT_SPACE_HPP

#include <string.h>
#include "output.hpp"
#include "wasm_codegen.h"

OutputSpace tiny_output;
enum { NO_CHUNK = 0xffff };
TINY_WASM_SIZE bool tiny_output_begin(size_t bytes) {
  OutputSpace &o = tiny_output;
  const size_t count = bytes / TINY_CHUNK - 1;
  o.count = unsigned(count);
  o.fresh = o.used = 0; o.released = NO_CHUNK; o.exceeded = false;
  // The last one is room for the headers when the file is put together.
  o.base = count >= TINY_CHUNKS ? nullptr : (uint8_t *)malloc((count + 1) * TINY_CHUNK);
  return o.base != nullptr;
}
void tiny_output_abort(void) { free(tiny_output.base); tiny_output.base = nullptr; }
static TINY_WASM_SIZE TINY_WASM_NOINLINE bool stream_grow(ByteStream &s) {
  OutputSpace &o = tiny_output;
  if (s.lost) return false;
  unsigned chunk = o.released;
  if (chunk != NO_CHUNK) o.released = o.next[chunk];
  else if (o.fresh < o.count) chunk = o.fresh++;
  else { o.exceeded = s.lost = true; return false; }
  ++o.used;
  if (s.first == NO_CHUNK) s.first = uint16_t(chunk); else o.next[s.last] = uint16_t(chunk);
  s.last = uint16_t(chunk);
  s.at = o.base + size_t(chunk) * TINY_CHUNK; s.end = s.at + TINY_CHUNK;
  return true;
}
// Adds one to the bytes before s.at.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void stream_carry(const ByteStream &s) {
  const OutputSpace &o = tiny_output;
  unsigned chunk = s.last;
  uint8_t *p = s.at;
  for (;;) {
    if (p == o.base + size_t(chunk) * TINY_CHUNK) {
      unsigned before = s.first;
      while (o.next[before] != chunk) before = o.next[before];
      chunk = before;
      p = o.base + size_t(chunk + 1) * TINY_CHUNK;
    }
    if (++*--p) return;
  }
}
TINY_TP_APART TINY_WASM_SIZE void tiny_output_drop(ByteStream &s) {
  if (s.lost) return;
  if (s.first != NO_CHUNK) {
    tiny_output.next[s.last] = tiny_output.released;
    tiny_output.released = s.first;
    tiny_output.used -= unsigned((s.n + TINY_CHUNK - 1) / TINY_CHUNK);
  }
  s.at = s.end = nullptr;
  s.lost = true;
}
TINY_WASM_SIZE bool tiny_output_same(const tiny_frame &a, const tiny_frame &b) {
  const auto same = [](const uint8_t *p, const uint8_t *q, size_t n) { for (size_t i = 0; i < n; ++i) if (p[i] != q[i]) return false; return true; };
  if (a.head_size != b.head_size || a.data.n != b.data.n || !same(a.head, b.head, a.head_size)) return false;
  unsigned i = a.data.first, j = b.data.first;
  for (size_t left = a.data.n; left;) {
    const size_t n = left < TINY_CHUNK ? left : size_t(TINY_CHUNK);
    if (!same(tiny_output.base + size_t(i) * TINY_CHUNK, tiny_output.base + size_t(j) * TINY_CHUNK, n)) return false;
    left -= n; i = tiny_output.next[i]; j = tiny_output.next[j];
  }
  return true;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void swap_bytes(uint8_t *p, uint8_t *q, size_t size) {
  for (size_t i = 0; i < size;) {
    uint8_t t[256];
    const size_t n = size - i < sizeof t ? size - i : sizeof t;
    memcpy(t, p + i, n); memcpy(p + i, q + i, n); memcpy(q + i, t, n);
    i += n;
  }
}
template<typename T>
static inline void swap_state(T &a, T &b) { swap_bytes((uint8_t *)&a, (uint8_t *)&b, sizeof(T)); }
TINY_WASM_SIZE uint8_t *tiny_output_finish(const uint8_t *head, size_t head_size, const tiny_frame *const *frames, int count, size_t *size) {
  static uint16_t place[TINY_CHUNKS];   // where the content of a chunk before the current one went
  typedef uint8_t Chunk[TINY_CHUNK];
  Chunk *const chunks = (Chunk *)tiny_output.base;
  // Bring the chunks into file order by swapping.
  unsigned index = 0;
  size_t from[2] = {}, to[2] = {}, end = head_size;
  for (int f = 0; f < count; ++f) {
    from[f] = size_t(index) * TINY_CHUNK;
    to[f] = end + frames[f]->head_size;
    end += frames[f]->size();
    unsigned chunk = frames[f]->data.first;
    for (size_t left = frames[f]->data.n; left; ++index) {
      unsigned now = chunk;
      while (now < index) now = place[now];
      if (now != index) swap_state(chunks[now], chunks[index]);
      place[index] = uint16_t(now);
      left -= left < TINY_CHUNK ? left : size_t(TINY_CHUNK);
      chunk = tiny_output.next[chunk];
    }
  }
  // Then close the gaps: a frame moves up past the headers or down over the rest of the previous frame's last chunk.
  uint8_t *const base = tiny_output.base;
  const bool last_first = count == 2 && to[1] >= from[1];
  for (int i = 0; i < count; ++i) {
    const int f = last_first ? 1 - i : i;
    memmove(base + to[f], base + from[f], frames[f]->data.n);
  }
  for (int f = 0; f < count; ++f) memcpy(base + to[f] - frames[f]->head_size, frames[f]->head, frames[f]->head_size);
  memcpy(base, head, head_size);
  tiny_output.base = nullptr;
  *size = end;
  return base;
}

#endif
