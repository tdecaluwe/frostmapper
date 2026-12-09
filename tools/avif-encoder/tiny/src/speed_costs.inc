// SPDX-License-Identifier: BSD-2-Clause
// Measured additional operations per 256x256 tile. Cumulative knots are means
// from isolated search-group sweeps on the calibration tiles (see SPEED_CURVE.md).
inline constexpr WorkMix portable_work_mix{1.0, 1.0};
static_assert(portable_work_mix.valid());

constexpr double operation_work(double sample_visits, double coding_operations,
                                WorkMix mix = portable_work_mix) {
  return (mix.samples * sample_visits + mix.coding * coding_operations) /
         (mix.samples + mix.coding);
}

template<size_t N>
struct AxisWork {
  Work<N> samples, coding;

  constexpr Work<N> combined() const {
    return mix_work(portable_work_mix, samples, coding);
  }
};

// The static allocator and feedback controller use different baselines.
// The feedback reference below uses a separate coding-weighted operation mix.
inline constexpr double lossy_ultra_work = operation_work(3'951'000, 539'000);
inline constexpr double lossless_ultra_work = operation_work(1'121'000, 624'000);

// A coding operation typically involves several context and rate operations.
// Charge it more than a sample visit in the shared tile budget.
inline constexpr WorkMix tile_work_mix{1.0, 8.0};
inline constexpr double tile_budget_slow_limit = 0.69;
// Preserve full lossless search on masks and hillshade. A dense alpha plane
// can exhaust this amount of work on palette search alone.
inline constexpr double alpha_budget_slow = 1'050'000;
inline constexpr double alpha_budget_fast = 700'000;
inline constexpr double lossy_tile_budget_reference =
    operation_work(3'635'200, 403'200, tile_work_mix);

inline constexpr AxisWork<3> partition_work{
    {{1'117'000, 1'843'000, 2'987'000}}, {{75'000, 113'000, 168'000}}};
inline constexpr AxisWork<3> chroma_palette_work{
    {{2'202'000, 3'034'000, 3'073'000}}, {{121'000, 124'000, 171'000}}};
inline constexpr AxisWork<3> luma_transform_work{
    {{296'000, 2'064'000, 6'144'000}}, {{10'000, 109'000, 333'000}}};
inline constexpr AxisWork<2> lossless_work{{{7'500, 16'000}}, {{9'600, 19'300}}};
