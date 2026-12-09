// SPDX-License-Identifier: BSD-2-Clause
// Hand estimates of additional operations per 256x256 tile. Knots are cumulative
// within a proposal, one per local search level. The original preset counters
// informed the estimates, but did not isolate the individual groups.
inline constexpr WorkMix portable_work_mix{1.0, 1.0};
static_assert(portable_work_mix.valid());

constexpr double operation_work(double sample_visits, double coding_operations) {
  return (portable_work_mix.samples * sample_visits + portable_work_mix.coding * coding_operations) /
         (portable_work_mix.samples + portable_work_mix.coding);
}

template<size_t N>
struct AxisWork {
  Work<N> samples, coding;

  constexpr Work<N> combined() const {
    return mix_work(portable_work_mix, samples, coding);
  }
};

inline constexpr double ultra_work[] = {
    operation_work(1'560'000, 4'000), // Flat
    operation_work(5'100'000, 510'000), // Sparse
    operation_work(6'680'000, 1'170'000), // Palette
    operation_work(5'680'000, 630'000), // Map
    operation_work(2'260'000, 330'000), // Relief
    operation_work(3'450'000, 600'000), // Photo
    operation_work(1'200'000, 1'520'000), // Lossless
};

inline constexpr AxisWork<3> partition_work[] = {
    {{{0, 6'000, 278'000}}, {{0, 0, 1'000}}}, // Flat
    {{{131'000, 236'000, 2'533'000}}, {{14'000, 52'000, 310'000}}}, // Sparse
    {{{3'151'000, 5'749'000, 10'708'000}}, {{274'000, 476'000, 970'000}}}, // Palette
    {{{2'627'000, 6'450'000, 9'994'000}}, {{147'000, 285'000, 534'000}}}, // Map
    {{{235'000, 2'640'000, 5'686'000}}, {{16'000, 120'000, 200'000}}}, // Relief
    {{{419'000, 3'396'000, 6'229'000}}, {{15'000, 174'000, 420'000}}}, // Photo
    {}, // Lossless
};

inline constexpr AxisWork<3> chroma_palette_work[] = {
    {{{25'000, 27'000, 299'000}}, {{0, 0, 1'000}}}, // Flat
    {{{707'000, 733'000, 2'046'000}}, {{347'000, 357'000, 504'000}}}, // Sparse
    {{{3'321'000, 4'266'000, 7'100'000}}, {{278'000, 351'000, 633'000}}}, // Palette
    {{{3'856'000, 5'246'000, 7'271'000}}, {{235'000, 285'000, 427'000}}}, // Map
    {{{0, 601'000, 1'617'000}}, {{0, 26'000, 53'000}}}, // Relief
    {{{2'086'000, 3'740'000, 5'764'000}}, {{4'000, 92'000, 268'000}}}, // Photo
    {}, // Lossless
};

inline constexpr AxisWork<3> luma_transform_work[] = {
    {{{0, 2'000, 366'000}}, {{0, 0, 1'000}}}, // Flat
    {{{71'000, 114'000, 3'067'000}}, {{8'000, 23'000, 355'000}}}, // Sparse
    {{{2'578'000, 3'759'000, 10'135'000}}, {{224'000, 316'000, 950'000}}}, // Palette
    {{{2'149'000, 3'887'000, 8'444'000}}, {{120'000, 183'000, 503'000}}}, // Map
    {{{352'000, 1'354'000, 4'062'000}}, {{24'000, 67'000, 138'000}}}, // Relief
    {{{977'000, 2'962'000, 6'199'000}}, {{35'000, 140'000, 422'000}}}, // Photo
    {}, // Lossless
};

inline constexpr AxisWork<2> lossless_work{{{40'000, 46'000}}, {{89'000, 170'000}}};
