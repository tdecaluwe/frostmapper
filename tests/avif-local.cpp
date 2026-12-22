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
      if (cell.gradient_weight > 0 && cell.gradient_weight < 1 && cell.gradient_weight != previous)
        ++intermediate;
      previous = cell.gradient_weight;
    }
  }
  assert(intermediate >= 3 && cells[3].gradient_weight > .5);
  measure_content(src, before);
  for (auto &plane : src)
    for (auto &row : plane)
      for (int x = 192; x < 256; ++x) row[x] = 128;
  measure_content(src, cells);
  assert(cells[3].gradient_weight == 0);
  for (int i = 0; i < 16; ++i) if (i % 4 < 2) {
    assert(cells[i].gradient_weight == before[i].gradient_weight);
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
    FilterTargets screen{}, result{};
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
  // An additive x/y ramp and repeated padding have zero mixed
  // differences. A diagonal perturbation of a single plane should
  // affect only that plane's measurements.
  for (int pattern = 0; pattern <= 3; ++pattern) {
    for (int y = 0; y < 256; ++y)
      for (int x = 0; x < 256; ++x) {
        const int luma = (x % 8 == 4 && y % 8 == 4);
        const int chroma = (x % 8 == 5 && y % 8 == 5);
        src[0][y][x] = 100 + x % 32 + y % 32 + ((pattern & 1) ? luma : 0);
        src[1][y][x] = 105 + y % 32 + ((pattern & 2) ? chroma : 0);
        src[2][y][x] = 128;
      }
    measure_content(src, cells);
    for (const auto &cell : cells) {
      assert(cell.fine_y == (pattern & 1));
      assert(cell.fine_uv == (pattern >> 1));
      assert(cell.exact == (pattern == 0));
      assert(cell.uv_floor == cell.fine_uv && cell.exact_rate == cell.exact);
      assert(cell.chroma_cost() == (pattern >= 2));
      assert((cell.cfl_ac_price(56) > 0) == (pattern == 3));
      assert(cell.merge_share() == (pattern == 3));
    }
  }

  // A distant two-colour corner cannot suppress the opposite block.
  // Nor can its surroundings give the corner fine diagonal detail.
  measure_content(src, before);
  for (int y = 192; y < 256; ++y)
    for (int x = 192; x < 256; ++x) {
      src[0][y][x] = (x + 3 * y) % 43 < 3 ? 32 : 208;
      src[1][y][x] = src[2][y][x] = 128;
    }
  measure_content(src, cells);
  assert(cells[15].merge_share() == 0 && cells[15].chroma_cost() == 0);
  assert(cells[10].uv_floor > 0 && cells[10].uv_floor < 1);
  assert(cells[10].cfl_ac_price(80) == before[10].cfl_ac_price(80));
  assert(cells[15].cfl_ac_price(80) == 0);
  for (int i = 0; i < 16; ++i) if (i % 4 < 2 || i / 4 < 2) {
    assert(cells[i].merge_share() == before[i].merge_share());
    assert(cells[i].chroma_cost() == before[i].chroma_cost());
  }

  LocalContent precision{};
  assert(precision.precision_share(1, 40) == 0);
  assert(precision.precision_share(64, 48) == .9375f);
  precision.exact = .125f;
  assert(precision.precision_share(64, 48) == 0);
  assert(precision.precision_share(64, 64) == 1);
  assert(precision.precision_share(88, 64) == .5f);
  assert(precision.precision_share(112, 64) == 0);
  for (int q = 64; q < 112; ++q)
    assert(precision.precision_share(q, 64) > precision.precision_share(q + 1, 64));
  for (unsigned i = 48; i < 64; ++i)
    assert(precision.precision_share(64, i) < precision.precision_share(64, i + 1));

  // At fine quantization the charge for the fitted chroma slope
  // depends only on the two local residual rates and exact predictions.
  LocalContent residuals{};
  residuals.fine_uv = 1;
  residuals.fine_y = .75f;
  const float full = residuals.cfl_ac_price(56);
  assert(full > 0 && residuals.cfl_ac_price(1) == full);
  assert(residuals.cfl_ac_price(84) == full / 2);
  assert(residuals.cfl_ac_price(112) == 0);

  // At a tie, all four slope bits are at risk. A stronger fit or
  // coarser quantization reduces the return on an exact DC trial.
  const double tie = dc_trial_saving(4 * 256, 32, 32, full);
  assert(tie > 3.999 && tie < 4.001);
  assert(dc_trial_saving(4 * 256, 96, 32, full) == tie / 2);
  assert(dc_trial_saving(4 * 256, 32, 32, residuals.cfl_ac_price(84)) == tie / 2);
  assert(dc_trial_saving(4 * 256, 32, 32, residuals.cfl_ac_price(112)) == 0);
  const double work8 = dc_trial_work(8, 64);
  assert(dc_trial_work(8, 128) > work8);
  PhotoTrialBudget dc;
  dc.next_superblock(work8 * 4, 1, .75 * tie / work8);
  assert(dc.offer(work8, tie));
  assert(!dc.offer(work8, tie / 2));
  assert(!dc.offer(dc_trial_work(16, 64), tie));
  dc.spend(work8 * 3.25);
  assert(!dc.offer(work8, tie));

  assert(residuals.cfl_ac_price(255) == 0);
  for (int q = 56; q < 112; ++q)
    assert(residuals.cfl_ac_price(q) > residuals.cfl_ac_price(q + 1));
  residuals.fine_y = .625f;
  assert(residuals.cfl_ac_price(56) == full / 2);
  residuals.fine_uv = .875f;
  residuals.exact = .125f;
  assert(residuals.cfl_ac_price(56) == 0);

  // Quantization changes the value of an existing parent independently
  // of the price of an additional trial.
  LocalContent cell{};
  cell.fine_uv = cell.uv_floor = cell.fine_y = 1;
  assert(partition_search(cell, 68, 1, 0).stop == 0);
  assert(partition_search(cell, 110, 1, 0).stop == .5);
  const auto fast = partition_search(cell, 182, 1, lossy_search.at(1).price);
  assert(fast.stop == 1 && fast.parent > 0 && fast.parent < 1 && fast.large == 0);
  const auto mid = partition_search(cell, 182, 1, 4);
  assert(mid.stop == fast.stop && mid.stop_eob == fast.stop_eob);
  assert(mid.parent == 1 && mid.large > 0 && mid.large < 1);
  cell.texture = 1;
  assert(partition_search(cell, 182, 1, 4).large < mid.large);
  cell.exact = .125f;
  cell.exact_rate = .0625f;
  cell.gradient_weight = .75f;
  cell.fine_y = .55f;
  assert(cell.merge_share() > .49 && cell.merge_share() < .51);
  for (int q = 0; q <= 255; ++q) {
    PartitionSearch previous{};
    for (int speed = 1; speed <= 100; ++speed) {
      const double effort = (100.0 - speed) / 99;
      const auto policy = partition_search(cell, q, effort, lossy_search.at(effort).price);
      assert(policy.stop >= previous.stop && policy.stop <= 1);
      assert(policy.parent >= previous.parent && policy.parent <= policy.stop);
      assert(policy.large >= previous.large && policy.large <= policy.parent);
      assert(policy.skip_identity >= 0 && policy.skip_identity <= policy.coarse_angle);
      assert(policy.coarse_angle <= policy.stop);
      previous = policy;
    }
  }
  assert(gradient_filters(152, 0).loop == 18);
  for (int q = 0; q <= 255; ++q) {
    FilterTargets f{};
    f.add(edge_filters(q, .5, .5), gradient_filters(q, .5), {.5, .5, 0, .25, 0});
    assert(f.loop >= 0 && f.loop <= 63 && f.chroma_loop >= 0 && f.chroma_loop <= 63);
    assert(f.primary >= 0 && f.primary <= 15 && f.chroma_primary >= 0 && f.chroma_primary <= 15);
    assert(f.secondary >= 0 && f.secondary <= 3 && f.chroma_secondary >= 0 && f.chroma_secondary <= 3);
    assert(f.damping_minus_3 >= 0 && f.damping_minus_3 <= 3);
  }
}
