// SPDX-License-Identifier: BSD-2-Clause
// Hand estimates of additional operations per 256x256 tile. Knots are cumulative
// within a proposal, one per local search level. The original preset counters
// informed the estimates, but did not isolate the individual groups.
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

// Use the previous map estimates as the shared lossy baseline.
inline constexpr double lossy_ultra_work = operation_work(5'680'000, 630'000);
inline constexpr double lossless_ultra_work = operation_work(1'200'000, 1'520'000);

// A coding operation typically involves several context and rate operations.
// Charge it more than a sample visit in the shared tile budget.
inline constexpr WorkMix tile_work_mix{1.0, 8.0};
// Preserve full lossless search on masks and hillshade. A dense alpha plane
// can exhaust this amount of work on palette search alone.
inline constexpr double alpha_budget_entry = 1'050'000;
inline constexpr double alpha_budget_fast = 700'000;
inline constexpr double lossy_tile_budget_reference =
    operation_work(3'635'200, 403'200, tile_work_mix);

inline constexpr AxisWork<3> partition_work{
    {{2'627'000, 6'450'000, 9'994'000}}, {{147'000, 285'000, 534'000}}};
inline constexpr AxisWork<3> chroma_palette_work{
    {{3'856'000, 5'246'000, 7'271'000}}, {{235'000, 285'000, 427'000}}};
inline constexpr AxisWork<3> luma_transform_work{
    {{2'149'000, 3'887'000, 8'444'000}}, {{120'000, 183'000, 503'000}}};
inline constexpr AxisWork<2> lossless_work{{{40'000, 46'000}}, {{89'000, 170'000}}};


// Spend only part of the measured photo CPU saving, with a work
// estimate in the same units as the existing feedback deadline.
inline constexpr double photo_reinvestment = 0.018;
inline constexpr double photo_split_trial_work = operation_work(24 * 256, 4 * 256, tile_work_mix);
constexpr double photo_chroma_refinement_work(unsigned pixels) {
  return operation_work(16 * pixels, 0, tile_work_mix);
}

// Two chroma transforms, including setup and coefficient coding.
// Charge the measured work after the trial, including a losing trial.
constexpr double dc_trial_work(int n, unsigned setup) {
  return operation_work(2 * setup + 12 * n * n, 2 * n * n, tile_work_mix);
}

// Translate the marginal curve's normalized price into estimated bits
// per modeled work unit. Keep a floor when the stock ladders saturate.
constexpr double photo_marginal_price(double price, double speed) {
  // The stock ladders saturate before the slow end of the public
  // range. Additional work can buy smaller returns past s50.
  const double floor = Ramp{1.5, 4, {0, 50.0 / 99}}(speed);
  return (floor + 0.8 * price) / 1000;
}
