// SPDX-License-Identifier: BSD-2-Clause
#include <cassert>
#include "photo_policy.hpp"
#include "speed_policy.hpp"
#include "work_feedback.hpp"

int main() {
  using namespace tuning;
  assert(photo_marginal_price(0, .35) < photo_marginal_price(0, 50.0 / 99));
  assert(photo_marginal_price(2, .55) > photo_marginal_price(0, .55));
  PhotoTrialBudget budget;
  budget.next_superblock(100, .5, .01);
  assert(!budget.offer(60, 2));   // Too expensive for the issued work.
  assert(!budget.offer(40, .1));  // Poor return even when affordable.
  assert(budget.offer(40, 2));
  budget.spend(75);               // Measured work can exceed the estimate.
  budget.next_superblock(100, .25, .01);
  assert(!budget.available(1));
  budget.next_superblock(100, 1, .01);
  assert(budget.offer(50, 1));
  budget.next_superblock(100, 0, .01);
  assert(!budget.offer(50, 1));   // No optional trials on an inactive block.
  for (int i = 0; i < 5; ++i) budget.next_superblock(100, 1, .01);
  assert(budget.available(200) && !budget.available(201));

  static uint8_t src[3][256][256];
  LocalContent cells[16], before[16];
  // Mix flat colour and gentle variations in increasing proportions.
  unsigned intermediate = 0;
  float previous = -1;
  for (int width = 0; width <= 64; width += 8) {
    unsigned seed = 12345;
    for (auto &plane : src)
      for (auto &row : plane)
        for (int x = 0; x < 256; ++x) {
          seed = seed * 1664525u + 1013904223u;
          row[x] = x % 64 < width ? 117 + ((seed >> 24) % 10) : 128;
        }
    measure_content(src, cells);
    for (auto cell : cells) {
      assert(cell.prediction_share() >= 0 && cell.prediction_share() <= 1);
      assert(cell.pressure >= 0 && cell.pressure <= 1);
      assert(cell.sparse >= 0 && cell.sparse <= 1);
      if (cell.natural > 0 && cell.natural < 1 && cell.natural != previous)
        ++intermediate;
      previous = cell.natural;
    }
  }
  assert(intermediate >= 3 && cells[3].natural > .5);
  measure_content(src, before);
  for (auto &plane : src)
    for (auto &row : plane)
      for (int x = 192; x < 256; ++x) row[x] = 128;
  measure_content(src, cells);
  assert(cells[3].natural == 0);
  for (int i = 0; i < 16; ++i) if (i % 4 < 2) {
    assert(cells[i].natural == before[i].natural);
    assert(cells[i].texture == before[i].texture);
    assert(cells[i].relief == before[i].relief);
    assert(cells[i].pressure == before[i].pressure);
    assert(cells[i].sparse == before[i].sparse);
    assert(cells[i].active == before[i].active);
  }
  // A larger palette should gradually reduce the shortcut weight.
  for (auto &plane : src)
    for (auto &row : plane)
      for (auto &sample : row) sample = 128;
  float last = 1;
  bool partial = false;
  for (int colours = 2; colours <= 48; ++colours) {
    for (int y = 0; y < 256; ++y)
      for (int x = 0; x < 256; ++x)
        src[0][y][x] = 4 * ((x / 8 + 8 * (y / 8)) % colours);
    measure_content(src, cells);
    const float weight = cells[5].sparse;
    assert(weight <= last && weight >= 0);
    if (colours <= 8) assert(weight == 1);
    partial |= weight > 0 && weight < 1;
    last = weight;
  }
  assert(partial && last == 0);

  // Sparse chroma excursions leave continuous shading intact until the
  // neighbourhood's chroma energy points to coloured line work.
  for (int y = 0; y < 256; ++y)
    for (int x = 0; x < 256; ++x) {
      src[0][y][x] = 100 + (x + y) % 48;
      src[2][y][x] = 128;
    }
  float previous_relief = 1;
  for (unsigned chroma = 8; chroma <= 18; ++chroma) {
    for (int y = 0; y < 256; ++y)
      for (int x = 0; x < 256; ++x)
        src[1][y][x] = (x % 64 < 8) ? 128 + chroma : 128;
    measure_content(src, cells);
    const float weight = cells[5].relief;
    if (chroma == 8) assert(weight > .99f);
    assert(weight <= previous_relief);
    previous_relief = weight;
  }
  assert(previous_relief < .3f);

  // The relief curve retains fractional strength up to syntax rounding.
  const auto relief_primary = [](double strength) {
    PhotoFilters screen{}, result{};
    screen.primary = strength;
    result.add(screen, {}, {0, 0, 0, 1, 0, 0});
    return result.primary / LocalContent{}.filter_weight();
  };
  assert(LocalContent{}.filter_weight() > 0);
  const LocalContent detailed{0, 0, 0, 0, 0, 1};
  assert(detailed.filter_weight() > LocalContent{}.filter_weight());
  assert(relief_primary(10) == 0);
  assert(relief_primary(11.5) == .5);
  assert(relief_primary(12) == 1);
  assert(relief_primary(15) == 1.25);
  assert(photo_search(152, .5, .5, .375).share == .375);
  assert(photo_filters(152, 0).loop == 18);
  for (int q = 0; q <= 255; ++q) {
    PhotoFilters f{};
    f.add(screen_filters(q, .5, .5), photo_filters(q, .5), {.5, .5, 0, .25, 0});
    assert(f.loop >= 0 && f.loop <= 63 && f.chroma_loop >= 0 && f.chroma_loop <= 63);
    assert(f.primary >= 0 && f.primary <= 15 && f.chroma_primary >= 0 && f.chroma_primary <= 15);
    assert(f.secondary >= 0 && f.secondary <= 3 && f.chroma_secondary >= 0 && f.chroma_secondary <= 3);
    assert(f.damping_minus_3 >= 0 && f.damping_minus_3 <= 3);
  }
}
